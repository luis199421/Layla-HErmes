// The agent loop, ported from Hermes Agent's run_agent.py / agent/conversation_loop.py /
// agent/system_prompt.py (MIT, Copyright (c) 2025 Nous Research), on top of Layla's
// OpenAI-shaped chat API instead of a provider client.
//
// Kept from Hermes: system prompt order (identity, help, tool guidance, skills index,
// memory snapshot, timestamp), the tool-calling loop with an iteration budget, the
// "/skill-name" shortcut, and the self-learning cadence: a memory review every
// memory.nudge_interval user turns and a skill review every
// skills.creation_nudge_interval tool-calling iterations, each counter reset when the
// agent uses that tool itself.
import type { ChatCompletionMessageParam, ChatCompletionMessageToolCall } from '@layla-network/sdk'
import { getNumberSetting, getSetting, readFile, type Api } from './db.ts'
import { MemoryStore } from './memory.ts'
import {
  HERMES_AGENT_HELP_GUIDANCE,
  LAYLA_PLATFORM_HINT,
  LAYLA_PLATFORM_HINT_SHELL,
  MEMORY_GUIDANCE,
  prompt,
  skillsIndexBlock,
} from './prompts.ts'
import { toApiMessages, type ChatMsg, type SessionState } from './sessions.ts'
import { getMeta, skillIndexLines, bumpView, type SkillContext } from './skills.ts'
import { ALL_TOOLS, runTool, toolDefinitions } from './tools.ts'
import { AGENT_TOOLS, agentSupport } from './laylaAgent.ts'
import { LITE_GUIDANCE, LITE_PLATFORM_HINT, LITE_PLATFORM_HINT_SHELL, liteSkillsBlock } from './lite.ts'

// Hermes Agent defaults to 10 and 10. Chats on a phone are short, so this port reviews twice
// as often (and also at the end of every real conversation, see ui/useHermes.ts).
export const DEFAULTS = {
  memoryNudgeInterval: 5,
  skillNudgeInterval: 5,
  maxIterations: 12,
  historyChars: 12000,
  /** Light mode (see lite.ts): shorter instructions for slow models such as Streaming MoE. */
  lite: false,
  /** With nothing streamed for this long, the model is treated as not loaded (port addition). */
  firstTokenTimeoutMs: 600_000,
}

/** Thrown when the model produced nothing at all within firstTokenTimeoutMs. */
export class ModelTimeoutError extends Error {
  constructor(seconds: number) {
    super(`The model did not answer within ${seconds} s (is a model loaded in Layla?).`)
    this.name = 'ModelTimeoutError'
  }
}

/** Tool calling needs Layla 7.5.0 or newer (7.5.0-alpha counts). */
export function supportsTools(appVersion: string | null | undefined): boolean {
  const match = /^(\d+)\.(\d+)\.(\d+)/.exec(appVersion ?? '')
  if (!match) return false
  const [major, minor] = [Number(match[1]), Number(match[2])]
  return major > 7 || (major === 7 && minor >= 5)
}

export async function loadSettings(api: Api) {
  return {
    memoryNudgeInterval: await getNumberSetting(api, 'memory.nudge_interval', DEFAULTS.memoryNudgeInterval),
    skillNudgeInterval: await getNumberSetting(api, 'skills.creation_nudge_interval', DEFAULTS.skillNudgeInterval),
    maxIterations: await getNumberSetting(api, 'agent.max_iterations', DEFAULTS.maxIterations),
    historyChars: await getNumberSetting(api, 'agent.history_chars', DEFAULTS.historyChars),
    firstTokenTimeoutMs: await getNumberSetting(api, 'agent.first_token_timeout_ms', DEFAULTS.firstTokenTimeoutMs),
    lite: (await getSetting(api, 'agent.lite')) === 'true',
  }
}

const LANGUAGE_NAMES: Record<string, string> = {
  en: 'English', es: 'Spanish', pt: 'Portuguese', fr: 'French', de: 'German', it: 'Italian', zh: 'Chinese',
  ja: 'Japanese', ko: 'Korean', ru: 'Russian', ar: 'Arabic', hi: 'Hindi', nl: 'Dutch', pl: 'Polish', tr: 'Turkish',
}

/** [Layla port] Answer in the phone's language unless the user writes in another one. */
async function languageLine(api: Api): Promise<string> {
  const choice = await getSetting(api, 'ui.language')
  const locale = (choice && choice !== 'auto' ? choice : await getSetting(api, 'ui.locale')) || 'en'
  const code = locale.toLowerCase().split(/[-_]/)[0]
  const name = LANGUAGE_NAMES[code] ?? locale
  return (
    `The user's phone is set to ${name} (${locale}). Reply in the language the user writes in; when that is ` +
    `unclear (very short messages, scheduled jobs, notifications), use ${name}.`
  )
}

function timestampLine(startedAt: number): string {
  // The background task runs in QuickJS, which may have no Intl: fall back to toDateString().
  const fmt = (t: number) => {
    try {
      return new Date(t).toLocaleDateString('en-US', { weekday: 'long', year: 'numeric', month: 'long', day: 'numeric' })
    } catch {
      return new Date(t).toDateString()
    }
  }
  const zone = (() => {
    try {
      return Intl.DateTimeFormat().resolvedOptions().timeZone ?? ''
    } catch {
      return ''
    }
  })()
  let line = `Conversation started: ${fmt(startedAt)}${zone ? ` (${zone})` : ''}`
  if (new Date(startedAt).toDateString() !== new Date().toDateString()) {
    line += `\nToday's date (as of the last context rebuild): ${fmt(Date.now())} — trust this over the start date for what day it is now.`
  }
  // No clock time here: the prompt stays byte-identical all day, so Layla can reuse the work
  // it already did on it (prefix cache) instead of re-reading thousands of tokens every turn.
  return line + '\nPlatform: layla (Android)'
}

/** agent/system_prompt.build_system_prompt_parts, reduced to what exists here. */
export async function buildSystemPrompt(api: Api, memory: MemoryStore, toolNames: string[], startedAt: number, { lite = false } = {}) {
  const soul = (await getSetting(api, 'soul'))?.trim()
  if (lite) {
    return [
      soul || prompt('DEFAULT_AGENT_IDENTITY'),
      LITE_GUIDANCE,
      toolNames.includes('terminal') ? LITE_PLATFORM_HINT_SHELL : LITE_PLATFORM_HINT,
      toolNames.includes('skill_view') ? liteSkillsBlock(await skillIndexLines(api)) : '',
      memory.formatForSystemPrompt('memory') ?? '',
      memory.formatForSystemPrompt('user') ?? '',
      await languageLine(api),
      timestampLine(startedAt),
    ]
      .filter((p) => p && p.trim())
      .join('\n\n')
  }
  const toolGuidance = [
    toolNames.includes('memory') ? MEMORY_GUIDANCE : null,
    toolNames.includes('session_search') ? prompt('SESSION_SEARCH_GUIDANCE') : null,
    toolNames.includes('skill_manage') ? prompt('SKILLS_GUIDANCE') : null,
  ]
    .filter(Boolean)
    .join(' ')
  const stable = [soul || prompt('DEFAULT_AGENT_IDENTITY'), HERMES_AGENT_HELP_GUIDANCE, toolGuidance, toolNames.includes('terminal') ? LAYLA_PLATFORM_HINT_SHELL : LAYLA_PLATFORM_HINT]
  const volatile = [
    toolNames.includes('skill_view') ? skillsIndexBlock(await skillIndexLines(api)) : '',
    memory.formatForSystemPrompt('memory') ?? '',
    memory.formatForSystemPrompt('user') ?? '',
    await languageLine(api),
    timestampLine(startedAt),
  ]
  return [...stable, ...volatile].filter((p) => p && p.trim()).join('\n\n')
}

/** "/skill-name rest of message" loads that skill into the turn, like Hermes' slash skills. */
export async function expandSlashSkill(api: Api, text: string, state: SessionState): Promise<string> {
  const m = /^\/([a-z0-9][a-z0-9._-]*)(?:\s+([\s\S]*))?$/.exec(text.trim())
  if (!m) return text
  const meta = await getMeta(api, m[1])
  const content = meta && meta.state !== 'archived' ? await readFile(api, `skills/${m[1]}/SKILL.md`) : null
  if (!content) return text
  await bumpView(api, m[1])
  if (!state.loadedSkills.includes(m[1])) state.loadedSkills.push(m[1])
  return `[The user loaded the skill '${m[1]}'. Follow it.]\n\n${content}\n\n${m[2]?.trim() || `Use the ${m[1]} skill.`}`
}

export interface TurnOptions {
  api: Api
  memory: MemoryStore
  /** Full history; the new user message must already be appended. */
  history: ChatMsg[]
  state: SessionState
  sessionId: number | null
  startedAt: number
  toolNames?: string[]
  skillContext?: SkillContext
  /** An extra system prompt (used by the review fork and cron runs). */
  systemOverride?: string
  signal?: AbortSignal
  onProgress?: (added: ChatMsg[]) => void
  maxIterations?: number
  historyChars?: number
  /** Count this turn for the memory/skill nudges (false for the review fork itself). */
  countNudges?: boolean
  /** Streaming only: give up when nothing at all arrives for this long. */
  firstTokenTimeoutMs?: number
  /** Light mode: compact prompt and tool descriptions. */
  lite?: boolean
  /** Called once per turn with how long the model took to produce anything. */
  onFirstToken?: (ms: number) => void
  memoryNudgeInterval?: number
  skillNudgeInterval?: number
}

export interface TurnResult {
  added: ChatMsg[]
  finalText: string
  memoryReviewDue: boolean
  skillReviewDue: boolean
  toolCalls: number
}

/** Shell and web search need a Layla that can run agents for mini-apps. */
export async function usableTools(api: Api, requested: string[] = ALL_TOOLS): Promise<string[]> {
  return (await agentSupport(api)) === 'unsupported' ? requested.filter((n) => !AGENT_TOOLS.includes(n)) : requested
}

export async function runConversation(opts: TurnOptions): Promise<TurnResult> {
  const {
    api,
    memory,
    history,
    state,
    sessionId,
    startedAt,
    toolNames: requestedTools = ALL_TOOLS,
    skillContext = { origin: 'foreground' },
    signal,
    onProgress,
    maxIterations = DEFAULTS.maxIterations,
    historyChars = DEFAULTS.historyChars,
    countNudges = true,
    memoryNudgeInterval = DEFAULTS.memoryNudgeInterval,
    skillNudgeInterval = DEFAULTS.skillNudgeInterval,
    firstTokenTimeoutMs = DEFAULTS.firstTokenTimeoutMs,
    lite = DEFAULTS.lite,
    onFirstToken,
  } = opts
  const toolNames = await usableTools(api, requestedTools)
  const turnStarted = Date.now()
  let firstTokenSeen = false

  // turn_context._tick_memory_nudge: decided when the turn starts.
  let memoryReviewDue = false
  if (countNudges && memoryNudgeInterval > 0 && toolNames.includes('memory')) {
    state.turnsSinceMemory += 1
    if (state.turnsSinceMemory >= memoryNudgeInterval) {
      state.turnsSinceMemory = 0
      memoryReviewDue = true
    }
  }

  const system = opts.systemOverride ?? (await buildSystemPrompt(api, memory, toolNames, startedAt, { lite }))
  const tools = toolDefinitions(toolNames, { lite })
  const added: ChatMsg[] = []
  let toolCalls = 0
  let finalText = ''

  for (let iteration = 0; iteration < maxIterations; iteration++) {
    if (signal?.aborted) break
    const lastIteration = iteration === maxIterations - 1
    const offerTools = tools.length > 0 && !lastIteration

    // turn_iteration_prep: tool-calling iterations feed the skill nudge.
    if (countNudges && skillNudgeInterval > 0 && toolNames.includes('skill_manage')) state.itersSinceSkill += 1

    const messages: ChatCompletionMessageParam[] = [
      { role: 'system', content: system },
      ...toApiMessages([...history, ...added], historyChars),
    ]
    if (lastIteration && tools.length) {
      messages.push({
        role: 'user',
        content: '[System: tool-iteration budget reached. Reply to the user now with what you have, without calling tools.]',
      })
    }

    const draft: ChatMsg = { role: 'assistant', content: '' }
    added.push(draft)
    const request = { messages, ...(offerTools ? { tools } : {}), signal }
    let completion
    if (onProgress) {
      // A model that never starts (none loaded, engine stuck) would hang the chat forever:
      // abort when nothing at all has arrived after firstTokenTimeoutMs.
      const local = new AbortController()
      const follow = () => local.abort()
      signal?.addEventListener('abort', follow)
      let timedOut = false
      let timer: ReturnType<typeof setTimeout> | null = firstTokenTimeoutMs > 0
        ? setTimeout(() => {
            timedOut = true
            local.abort()
          }, firstTokenTimeoutMs)
        : null
      const alive = () => {
        if (timer) clearTimeout(timer)
        timer = null
        if (!firstTokenSeen) {
          firstTokenSeen = true
          onFirstToken?.(Date.now() - turnStarted)
        }
      }
      const stream = api.chat.completions.stream({ ...request, signal: local.signal })
      stream.on('chunk', alive)
      stream.on('content', (_d: string, snapshot: string) => {
        alive()
        draft.content = snapshot
        onProgress([...added])
      })
      stream.on('reasoning', (_d: string, snapshot: string) => {
        alive()
        draft.reasoning = snapshot
        onProgress([...added])
      })
      try {
        completion = await stream.finalChatCompletion()
      } catch (error) {
        if (timedOut) throw new ModelTimeoutError(Math.round(firstTokenTimeoutMs / 1000))
        throw error
      } finally {
        if (timer) clearTimeout(timer)
        timer = null
        signal?.removeEventListener('abort', follow)
      }
    } else {
      // Nobody is watching (background task, cron, review without UI): the SDK recommends
      // non-streaming completions for headless runs.
      completion = await api.chat.completions.create(request)
    }
    const message = completion.choices[0]?.message
    draft.content = message?.content ?? draft.content
    if (message?.reasoning) draft.reasoning = message.reasoning

    const calls: ChatCompletionMessageToolCall[] = (message?.tool_calls ?? []).filter(
      (c) => c.type === 'function' && !!c.function?.name,
    )
    if (!offerTools || calls.length === 0) {
      finalText = draft.content
      onProgress?.([...added])
      break
    }
    draft.tool_calls = calls.map((c, i) => ({ ...c, id: c.id || `call_${Date.now().toString(36)}_${i}` }))
    onProgress?.([...added])

    for (const call of draft.tool_calls) {
      if (signal?.aborted) break
      if (call.type !== 'function') continue
      toolCalls++
      const outcome = await runTool(call.function.name, call.function.arguments, {
        api,
        memory,
        state,
        sessionId,
        skills: skillContext,
        allowed: toolNames,
        signal,
      })
      // tool_executor: using a learning tool resets its nudge counter.
      if (outcome.success && call.function.name === 'memory') state.turnsSinceMemory = 0
      if (outcome.success && call.function.name === 'skill_manage') state.itersSinceSkill = 0
      added.push({
        role: 'tool',
        tool_call_id: call.id,
        toolName: call.function.name,
        content: outcome.content,
        summary: outcome.summary,
      })
      onProgress?.([...added])
    }
  }

  // review_signals.skill_review_due, evaluated once when the turn ends.
  let skillReviewDue = false
  if (countNudges && skillNudgeInterval > 0 && toolNames.includes('skill_manage') && state.itersSinceSkill >= skillNudgeInterval) {
    state.itersSinceSkill = 0
    skillReviewDue = true
  }

  return { added, finalText, memoryReviewDue, skillReviewDue, toolCalls }
}
