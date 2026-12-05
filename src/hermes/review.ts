// Port of agent/background_review.py from Hermes Agent (MIT, Copyright (c) 2025 Nous Research).
//
// After a turn where a nudge came due, Hermes forks itself: the fork replays the
// conversation, gets the review prompt as a new user message, and may only use the
// learning tools. Its writes go straight to memory and the skill library; the main
// conversation is never touched. On a phone there is one model, so the review runs
// right after the reply and is cancelled the moment the user sends a new message
// (cancel_background_review_for_live_turn).
import { getSetting, logActivity, setSetting, type Api } from './db.ts'
import { loadSettings, runConversation } from './agent.ts'
import { LITE_REVIEW } from './lite.ts'
import { MemoryStore } from './memory.ts'
import { prompt } from './prompts.ts'
import type { ChatMsg, SessionState } from './sessions.ts'

const msgText = (m: ChatMsg) => (m.content ?? '').trim()

/** _digest_history: keep the recent `tail` messages, collapse older turns into one digest. */
export function digestHistory(messages: ChatMsg[], tail = 16): ChatMsg[] {
  const msgs = messages.filter((m) => !m.hidden)
  if (msgs.length <= tail) return msgs
  let keepFrom = msgs.length - tail
  while (keepFrom > 0 && msgs[keepFrom].role === 'tool') keepFrom--
  const lines: string[] = []
  for (const m of msgs.slice(0, keepFrom)) {
    const text = msgText(m).replace(/\n/g, ' ')
    if (m.role === 'user' && text) lines.push(`USER: ${text.slice(0, 300)}`)
    else if (m.role === 'assistant') {
      if (m.tool_calls?.length) lines.push(`ASSISTANT[tools: ${m.tool_calls.map((t) => t.function?.name ?? '?').join(', ')}]`)
      if (text) lines.push(`ASSISTANT: ${text.slice(0, 200)}`)
    }
  }
  const digest =
    '[Earlier conversation digest — older turns summarised to bound the ' +
    "review's cost on the on-device model. Recent turns follow verbatim below.]\n" +
    lines.join('\n')
  return [{ role: 'user', content: digest }, { role: 'assistant', content: 'Noted.' }, ...msgs.slice(keepFrom)]
}

export interface ReviewResult {
  kind: 'memory' | 'skills' | 'combined'
  actions: string[]
  reply: string
}

export async function runBackgroundReview(opts: {
  api: Api
  history: ChatMsg[]
  state: SessionState
  sessionId: number | null
  startedAt: number
  memoryDue: boolean
  skillDue: boolean
  signal?: AbortSignal
  onProgress?: (added: ChatMsg[]) => void
}): Promise<ReviewResult | null> {
  const { api, memoryDue, skillDue } = opts
  if (!memoryDue && !skillDue) return null
  const kind: ReviewResult['kind'] = memoryDue && skillDue ? 'combined' : memoryDue ? 'memory' : 'skills'
  const lite = (await getSetting(api, 'agent.lite')) === 'true'
  const reviewPrompt = lite
    ? LITE_REVIEW[kind]
    : kind === 'combined'
      ? prompt('COMBINED_REVIEW_PROMPT')
      : kind === 'memory'
        ? prompt('MEMORY_REVIEW_PROMPT')
        : prompt('SKILL_REVIEW_PROMPT')
  // _review_tool_whitelist: a skill-only review never gets the memory tool.
  const toolNames =
    kind === 'memory'
      ? ['memory']
      : kind === 'skills'
        ? ['skills_list', 'skill_view', 'skill_manage']
        : ['memory', 'skills_list', 'skill_view', 'skill_manage']

  const memory = await new MemoryStore(api).load()
  const history: ChatMsg[] = [...digestHistory(opts.history), { role: 'user', content: reviewPrompt }]
  // The fork works on a copy of the session state so it never moves the main counters.
  const forkState: SessionState = { ...opts.state, todos: [...opts.state.todos], loadedSkills: [...opts.state.loadedSkills] }

  const result = await runConversation({
    api,
    memory,
    history,
    state: forkState,
    sessionId: opts.sessionId,
    startedAt: opts.startedAt,
    toolNames,
    skillContext: { origin: 'background_review', viewed: new Set() },
    signal: opts.signal,
    onProgress: opts.onProgress,
    maxIterations: 8,
    countNudges: false,
    lite,
    firstTokenTimeoutMs: (await loadSettings(api)).firstTokenTimeoutMs,
  })

  const actions = result.added
    .filter((m) => m.role === 'tool' && !!m.summary)
    .filter((m) => {
      try {
        return JSON.parse(m.content).success && ['memory', 'skill_manage'].includes(m.toolName ?? '')
      } catch {
        return false
      }
    })
    .map((m) => m.summary!)
  await setSetting(api, 'stats.reviews', String((Number(await getSetting(api, 'stats.reviews')) || 0) + 1))
  await logActivity(
    api,
    'review',
    `${kind} review: ${actions.length ? actions.join(' · ') : (result.finalText || 'Nothing to save.').slice(0, 160)}`,
  )
  return { kind, actions, reply: result.finalText }
}
