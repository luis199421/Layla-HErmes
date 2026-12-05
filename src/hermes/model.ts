// The model Hermes runs on.
//
// A Layla mini-app cannot download or load model files: that happens in Layla itself. What
// the SDK does allow is listing the inference engines Layla has set up and choosing one.
// So when no model answers, Hermes picks an engine by itself (preferring one named Hermes,
// then a local one), and if none works it tells the user exactly which Hermes model to
// download and how to load it in Layla.
import { getSetting, logActivity, setSetting, type Api } from './db.ts'
import { timeoutSignal } from './timeout.ts'

export interface ModelChoice {
  name: string
  repo: string
  file: string
  sizeGb: number
  url: string
  page: string
  /** Download links of every part, for a GGUF split in several files. */
  parts?: string[]
}

const hf = (repo: string, file: string) => ({
  repo,
  file,
  url: `https://huggingface.co/${repo}/resolve/main/${file}`,
  page: `https://huggingface.co/${repo}`,
})

/** Best Hermes for phones with ≥ 12 GB RAM, and a lighter one for the rest. */
export const RECOMMENDED: { large: ModelChoice; small: ModelChoice } = {
  large: { name: 'Hermes 4 14B (Q4_K_M)', sizeGb: 9.0, ...hf('bartowski/NousResearch_Hermes-4-14B-GGUF', 'NousResearch_Hermes-4-14B-Q4_K_M.gguf') },
  small: { name: 'Hermes 3 8B (Q4_K_M)', sizeGb: 4.9, ...hf('NousResearch/Hermes-3-Llama-3.1-8B-GGUF', 'Hermes-3-Llama-3.1-8B.Q4_K_M.gguf') },
}

/**
 * For Layla's Streaming MoE (BigMoeOnEdge), which streams the experts from storage so the
 * file can be larger than RAM. Qwen4 35B-A3B (Dec 2026) has 3B active parameters like
 * Qwen3.6. Unsloth's UD-Q3_K_XL keeps quality close to Q4 while reading fewer bytes per
 * token from flash, which is what limits Streaming MoE. It comes in two parts; llama.cpp
 * loads both when given the first one and the second sits in the same folder.
 */
const UD_Q3 = 'UD-Q3_K_XL/Qwen4-35B-A3B-UD-Q3_K_XL'
export const RECOMMENDED_MOE: ModelChoice = {
  name: 'Qwen4 35B-A3B (UD-Q3_K_XL)',
  sizeGb: 30.9,
  ...hf('unsloth/Qwen4-35B-A3B-GGUF', `${UD_Q3}-00001-of-00002.gguf`),
  parts: [1, 2].map((n) => `https://huggingface.co/unsloth/Qwen4-35B-A3B-GGUF/resolve/main/${UD_Q3}-0000${n}-of-00002.gguf`),
}

/** One file, for when Layla cannot load a split model. */
export const MOE_SINGLE: ModelChoice = {
  name: 'Qwen4 35B-A3B (Q4_K_M)',
  sizeGb: 36.1,
  ...hf('lmstudio-community/Qwen4-35B-A3B-GGUF', 'Qwen4-35B-A3B-Q4_K_M.gguf'),
}

/** If Layla's engine does not know the Qwen4 architecture yet, or storage is short. */
export const MOE_FALLBACK: ModelChoice = {
  name: 'Qwen3.6 35B-A3B (UD-Q4_K_M)',
  sizeGb: 22.1,
  ...hf('unsloth/Qwen3.6-35B-A3B-GGUF', 'Qwen3.6-35B-A3B-UD-Q4_K_M.gguf'),
}

/** navigator.deviceMemory is capped at 8, so "8" means 8 GB or more. */
export function recommendedModel(deviceMemoryGb?: number): ModelChoice {
  return deviceMemoryGb !== undefined && deviceMemoryGb < 8 ? RECOMMENDED.small : RECOMMENDED.large
}

export async function listEngines(api: Api): Promise<string[]> {
  try {
    return (await api.chat.getInferenceEngines()).filter((e) => typeof e === 'string' && e.trim())
  } catch (error) {
    console.warn('Could not list inference engines:', error)
    return []
  }
}

/** Engine order when choosing automatically: Hermes first, then on-device, then anything. */
export function rankEngines(engines: string[]): string[] {
  const score = (e: string) => (/hermes/i.test(e) ? 0 : /local|device|llama|gguf|offline|layla(?!.*cloud)/i.test(e) ? 1 : 2)
  return [...engines].sort((a, b) => score(a) - score(b))
}

/** Applies the user's engine choice (or the one picked automatically last time). Call at startup. */
export async function applyEngineChoice(api: Api): Promise<string | null> {
  const choice = (await getSetting(api, 'engine.choice')) || 'auto'
  const engine = choice === 'auto' ? await getSetting(api, 'engine.auto') : choice
  if (!engine) return null
  try {
    const result = await api.chat.setInferenceEngine(engine)
    return result.success ? result.engineName : null
  } catch {
    return null
  }
}

export async function chooseEngine(api: Api, choice: string | null) {
  await setSetting(api, 'engine.choice', choice ?? 'auto')
  const result = await api.chat.setInferenceEngine(choice)
  return result.success
}

/** A tiny completion to see whether a model answers at all. */
export async function testModel(api: Api, timeoutMs = 120_000): Promise<{ ok: boolean; error?: string }> {
  try {
    const completion = await api.chat.completions.create({
      messages: [{ role: 'user', content: 'Reply with the single word: OK' }],
      max_tokens: 8,
      signal: timeoutSignal(timeoutMs),
    })
    const text = completion.choices[0]?.message?.content ?? ''
    return text.trim() || completion.choices[0]?.message?.reasoning ? { ok: true } : { ok: false, error: 'The model returned nothing.' }
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) }
  }
}

export interface RecoveryResult {
  recovered: boolean
  engine: string | null
  tried: string[]
  error?: string
}

/**
 * Called when a completion fails: tries the available engines in order until one answers.
 * The working engine is remembered and reapplied on every launch.
 */
export async function recoverModel(api: Api): Promise<RecoveryResult> {
  const engines = rankEngines(await listEngines(api))
  const tried: string[] = []
  let lastError: string | undefined
  for (const engine of engines.slice(0, 4)) {
    tried.push(engine)
    try {
      const set = await api.chat.setInferenceEngine(engine)
      if (!set.success) continue
    } catch {
      continue
    }
    const test = await testModel(api, 90_000)
    if (test.ok) {
      await setSetting(api, 'engine.auto', engine)
      await logActivity(api, 'model', `No model answered; switched to the "${engine}" engine.`)
      return { recovered: true, engine, tried }
    }
    lastError = test.error
  }
  // Back to Layla's default engine so the user's own choice in Layla still applies.
  try {
    await api.chat.setInferenceEngine(null)
  } catch {
    // ignore
  }
  return { recovered: false, engine: null, tried, error: lastError }
}
