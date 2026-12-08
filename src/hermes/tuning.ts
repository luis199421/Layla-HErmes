// Inference tuning for the phone.
//
// A mini-app cannot change Layla's sampling, context size or threads: the SDK documents that
// "sampling and the inference endpoint always come from the user's own inference settings".
// What Hermes can do is (1) tune its own side to the speed it measures — prompt size, how
// much history it sends, how many tool rounds and how long it waits — and (2) tell the
// user the values worth setting in Layla for the model they run, from the model cards.
import { getSetting, logActivity, setSetting, type Api } from './db.ts'

export interface SpeedProfile {
  id: 'fast' | 'medium' | 'slow'
  lite: boolean
  historyChars: number
  maxIterations: number
  firstTokenTimeoutMs: number
}

/** Hermes' own settings for how long the model takes to start answering. */
export function profileFor(firstTokenMs: number): SpeedProfile {
  if (firstTokenMs < 20_000) return { id: 'fast', lite: false, historyChars: 12_000, maxIterations: 12, firstTokenTimeoutMs: 600_000 }
  if (firstTokenMs < 90_000) return { id: 'medium', lite: false, historyChars: 8_000, maxIterations: 10, firstTokenTimeoutMs: 600_000 }
  // Streaming MoE and other slow setups: small prompt, short history, generous wait.
  return {
    id: 'slow',
    lite: true,
    historyChars: 6_000,
    maxIterations: 8,
    firstTokenTimeoutMs: Math.min(3_600_000, Math.max(600_000, Math.round((firstTokenMs * 3) / 60_000) * 60_000)),
  }
}

export async function autoTuneEnabled(api: Api) {
  return (await getSetting(api, 'agent.auto_tune')) !== 'false'
}

/**
 * Applies the profile for a measured first-token time. Only moves towards lighter settings
 * on a single slow turn, and back to fuller ones after three fast turns in a row, so one
 * unusual turn (a long tool result, the model loading) does not flip the settings.
 */
export async function autoTune(api: Api, firstTokenMs: number): Promise<SpeedProfile | null> {
  if (!(await autoTuneEnabled(api))) return null
  const next = profileFor(firstTokenMs)
  const current = ((await getSetting(api, 'agent.profile')) || 'fast') as SpeedProfile['id']
  const order = { fast: 0, medium: 1, slow: 2 }
  if (order[next.id] < order[current]) {
    const streak = (Number(await getSetting(api, 'agent.fast_streak')) || 0) + 1
    await setSetting(api, 'agent.fast_streak', String(streak))
    if (streak < 3) return null
  }
  await setSetting(api, 'agent.fast_streak', '0')
  if (next.id === current && (await getSetting(api, 'agent.profile'))) return null
  await setSetting(api, 'agent.profile', next.id)
  await setSetting(api, 'agent.lite', String(next.lite))
  await setSetting(api, 'agent.history_chars', String(next.historyChars))
  await setSetting(api, 'agent.max_iterations', String(next.maxIterations))
  await setSetting(api, 'agent.first_token_timeout_ms', String(next.firstTokenTimeoutMs))
  await logActivity(api, 'model', `Speed profile: ${next.id} (first token ${Math.round(firstTokenMs / 1000)} s).`)
  return next
}

export type ModelFamily = 'qwen-moe' | 'hermes4' | 'hermes3' | 'other'

export function guessFamily(...names: (string | null | undefined)[]): ModelFamily {
  const text = names.filter(Boolean).join(' ').toLowerCase()
  if (/qwen.*(a3b|moe)|moe.*qwen|bigmoe|moeonedge|streaming moe/.test(text)) return 'qwen-moe'
  if (/hermes[-_ ]?4/.test(text)) return 'hermes4'
  if (/hermes[-_ ]?3/.test(text)) return 'hermes3'
  return 'other'
}

export interface Recommendation {
  /** Settings to enter in Layla's inference settings, as label → value. */
  values: [string, string][]
  /** Where the numbers come from. */
  source: string
  sourceUrl: string
}

/**
 * Values from each model's card. Context: Hermes' prompt is about 1,700 tokens in light mode
 * and 4,700 in full mode, plus history and tool results, so 8K / 16K leave room without
 * spending RAM on a context Hermes never fills.
 */
export function recommendedSettings(family: ModelFamily, lite: boolean): Recommendation {
  const context = lite ? '8192' : '16384'
  switch (family) {
    case 'qwen-moe':
      return {
        values: [
          ['Engine', 'Streaming MoE'],
          ['Context', context],
          ['Temperature', '0.7'],
          ['Top P', '0.8'],
          ['Top K', '20'],
          ['Min P', '0'],
          ['Presence penalty', '1.5'],
          ['Repetition penalty', '1.0'],
        ],
        source: 'Qwen4 / Qwen3.6 model card, non-thinking mode (thinking: temperature 1.0, top P 0.95, presence penalty 0)',
        sourceUrl: 'https://huggingface.co/Qwen/Qwen4-35B-A3B',
      }
    case 'hermes4':
      return {
        values: [
          ['Context', context],
          ['Temperature', '0.6'],
          ['Top P', '0.95'],
          ['Top K', '20'],
        ],
        source: 'Hermes 4 model card ("sampling defaults that work well")',
        sourceUrl: 'https://huggingface.co/NousResearch/Hermes-4-14B',
      }
    case 'hermes3':
      return {
        values: [
          ['Context', context],
          ['Temperature', '0.8'],
          ['Repetition penalty', '1.1'],
        ],
        source: 'Hermes 3 model card example',
        sourceUrl: 'https://huggingface.co/NousResearch/Hermes-3-Llama-3.1-8B',
      }
    default:
      return {
        values: [['Context', context]],
        source: "Your model's card on Hugging Face lists its recommended sampling",
        sourceUrl: 'https://huggingface.co/models',
      }
  }
}
