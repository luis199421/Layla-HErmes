// Sessions (Hermes keeps these in its state.db) plus the session_search and todo_list tools.
// Ports tools/session_search_tool.py (discovery / read / browse shapes, no FTS5: a keyword
// scan over this phone's sessions) and tools/todo_tool.py from Hermes Agent
// (MIT, Copyright (c) 2025 Nous Research).
import type { ChatCompletionMessageParam, ChatCompletionMessageToolCall } from '@layla-network/sdk'
import { exec, sql, type Api } from './db.ts'

/** One stored message. `summary` is a short label for tool results in the chat UI. */
export interface ChatMsg {
  role: 'user' | 'assistant' | 'tool'
  content: string
  reasoning?: string
  tool_calls?: ChatCompletionMessageToolCall[]
  tool_call_id?: string
  toolName?: string
  summary?: string
  /** UI-only rows (e.g. the "Hermes reviewed this chat" notice); never sent to the model. */
  hidden?: boolean
}

export interface TodoItem {
  id: string
  content: string
  status: 'pending' | 'in_progress' | 'completed' | 'cancelled'
  parent?: string
}

/** Per-session agent state that Hermes keeps on the AIAgent object. */
export interface SessionState {
  turnsSinceMemory: number
  itersSinceSkill: number
  todos: TodoItem[]
  loadedSkills: string[]
  /** A review came due but has not run yet (app closed or user interrupted); task.js finishes it. */
  pendingReview?: { memory: boolean; skills: boolean }
  /** User turns since the last review; drives the end-of-conversation review (port addition). */
  turnsSinceReview?: number
}

export interface Session {
  id: number
  title: string | null
  source: string
  messages: ChatMsg[]
  state: SessionState
  created_at: number
  updated_at: number
}

const freshState = (): SessionState => ({ turnsSinceMemory: 0, itersSinceSkill: 0, todos: [], loadedSkills: [] })

function parseJson<T>(text: unknown, fallback: T): T {
  try {
    return typeof text === 'string' ? { ...fallback, ...(JSON.parse(text) as T) } : fallback
  } catch {
    return fallback
  }
}

function parse(row: Record<string, unknown>): Session {
  const messages = (() => {
    try {
      return JSON.parse(String(row.messages ?? '[]')) as ChatMsg[]
    } catch {
      return [] as ChatMsg[]
    }
  })()
  return {
    id: Number(row.id),
    title: (row.title as string) ?? null,
    source: String(row.source ?? 'chat'),
    messages,
    state: parseJson<SessionState>(row.state, freshState()),
    created_at: Number(row.created_at),
    updated_at: Number(row.updated_at),
  }
}

export async function createSession(api: Api, source = 'chat', title: string | null = null): Promise<Session> {
  const now = Date.now()
  const state = freshState()
  const result = await exec(
    api,
    'INSERT INTO sessions (title, source, messages, state, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)',
    [title, source, '[]', JSON.stringify(state), now, now],
  )
  return { id: result.insertId, title, source, messages: [], state, created_at: now, updated_at: now }
}

export async function saveSession(api: Api, session: Session) {
  if (!session.title) {
    const first = session.messages.find((m) => m.role === 'user')?.content
    if (first) session.title = first.replace(/\s+/g, ' ').slice(0, 60)
  }
  session.updated_at = Date.now()
  await exec(api, 'UPDATE sessions SET title = ?, messages = ?, state = ?, updated_at = ? WHERE id = ?', [
    session.title,
    JSON.stringify(session.messages),
    JSON.stringify(session.state),
    session.updated_at,
    session.id,
  ])
}

export async function getSession(api: Api, id: number): Promise<Session | null> {
  const rows = await sql(api, 'SELECT * FROM sessions WHERE id = ?', [id])
  return rows[0] ? parse(rows[0]) : null
}

export async function latestSession(api: Api, source = 'chat'): Promise<Session | null> {
  const rows = await sql(api, 'SELECT * FROM sessions WHERE source = ? ORDER BY updated_at DESC LIMIT 1', [source])
  return rows[0] ? parse(rows[0]) : null
}

export async function listSessions(api: Api, limit = 50): Promise<Session[]> {
  const rows = await sql(api, 'SELECT * FROM sessions ORDER BY updated_at DESC LIMIT ?', [limit])
  return rows.map(parse)
}

export async function deleteSession(api: Api, id: number) {
  await exec(api, 'DELETE FROM sessions WHERE id = ?', [id])
}

/**
 * Converts stored messages to the OpenAI shape, keeping only the most recent ones that
 * fit in `maxChars` (on-device models run small context windows) and never starting on
 * an orphaned tool result.
 */
export function toApiMessages(history: ChatMsg[], maxChars = 12000): ChatCompletionMessageParam[] {
  const out: ChatCompletionMessageParam[] = []
  let used = 0
  for (let i = history.length - 1; i >= 0; i--) {
    const m = history[i]
    if (m.hidden) continue
    let param: ChatCompletionMessageParam | null = null
    if (m.role === 'user') param = { role: 'user', content: m.content }
    else if (m.role === 'assistant') {
      if (m.tool_calls?.length) param = { role: 'assistant', content: m.content, tool_calls: m.tool_calls }
      else if (m.content.trim()) param = { role: 'assistant', content: m.content }
    } else if (m.role === 'tool' && m.tool_call_id) {
      param = { role: 'tool', tool_call_id: m.tool_call_id, content: m.content }
    }
    if (!param) continue
    const size = m.content.length + (m.tool_calls ? JSON.stringify(m.tool_calls).length : 0)
    if (used + size > maxChars && out.length > 0) break
    used += size
    out.unshift(param)
  }
  while (out.length && out[0].role !== 'user') out.shift()
  return out
}

// --- session_search ---

export const SESSION_SEARCH_SCHEMA = {
  name: 'session_search',
  description:
    'Search or read past Hermes conversations on this phone. Shapes, picked by args: `query` = discovery ' +
    '(top-N matching sessions with the matching messages); `session_id` alone = read a whole session; ' +
    'no args = browse recent sessions. Results are actual stored messages, no LLM. ' +
    "Use for questions about past conversations: 'what did we do about X', 'where did we leave Y'.",
  parameters: {
    type: 'object',
    properties: {
      query: { type: 'string', description: 'Keywords to find in past sessions. Omit to browse recent sessions.' },
      session_id: { type: 'integer', description: 'Read this whole session.' },
      limit: { type: 'integer', description: 'Max sessions to return (discovery default 3, browse default 10).', maximum: 10 },
    },
    required: [],
  },
}

const words = (text: string) =>
  text
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .match(/[\p{L}\p{N}]{2,}/gu) ?? []

export async function sessionSearch(api: Api, args: Record<string, unknown>, currentId: number | null) {
  const visible = (s: Session) => s.messages.filter((m) => !m.hidden && m.role !== 'tool' && m.content.trim())
  if (args.session_id !== undefined && args.session_id !== null && args.session_id !== '') {
    const session = await getSession(api, Number(args.session_id))
    if (!session) return { success: false, error: `No session ${args.session_id}.` }
    return {
      success: true,
      session_id: session.id,
      title: session.title,
      when: new Date(session.created_at).toISOString(),
      messages: visible(session).map((m) => ({ role: m.role, content: m.content.slice(0, 1500) })),
    }
  }
  const all = (await listSessions(api, 200)).filter((s) => s.id !== currentId && visible(s).length)
  const query = String(args.query ?? '').trim()
  if (!query) {
    const limit = Math.min(10, Number(args.limit) || 10)
    return {
      success: true,
      sessions: all.slice(0, limit).map((s) => ({
        session_id: s.id,
        title: s.title,
        when: new Date(s.updated_at).toISOString(),
        messages: visible(s).length,
      })),
    }
  }
  const terms = [...new Set(words(query))]
  const limit = Math.min(10, Number(args.limit) || 3)
  const scored = all
    .map((s) => {
      const hits = visible(s)
        .map((m) => {
          const w = new Set(words(m.content))
          return { m, score: terms.filter((t) => w.has(t) || [...w].some((x) => x.startsWith(t))).length }
        })
        .filter((h) => h.score > 0)
      return { s, hits, score: hits.reduce((a, h) => a + h.score, 0) }
    })
    .filter((x) => x.score > 0)
    .sort((a, b) => b.score - a.score || b.s.updated_at - a.s.updated_at)
    .slice(0, limit)
  return {
    success: true,
    query,
    results: scored.map(({ s, hits }) => ({
      session_id: s.id,
      title: s.title,
      when: new Date(s.updated_at).toISOString(),
      matches: hits
        .sort((a, b) => b.score - a.score)
        .slice(0, 4)
        .map((h) => ({ role: h.m.role, content: h.m.content.slice(0, 400) })),
    })),
    ...(scored.length ? {} : { note: 'No past session matched. Do not conclude it never happened; ask the user.' }),
  }
}

// --- todo_list ---

export const TODO_SCHEMA = {
  name: 'todo_list',
  description:
    'Track a task list for multi-step work (3+ steps). Use for complex tasks ' +
    'with 3+ steps or when the user provides multiple tasks. ' +
    "For 'all N items' tasks, enumerate every instance as its own checklist " +
    'item so none are silently dropped. ' +
    'Call with no parameters to read the current list.\n' +
    'List order is priority. Only ONE item in_progress at a time. ' +
    'Break large phases into subtasks via parent. ' +
    'Mark an item completed only after the work is verified done, never ' +
    'based on intent. If something fails, cancel it and add a revised ' +
    'item. Always returns the full current list.',
  parameters: {
    type: 'object',
    properties: {
      todos: {
        type: 'array',
        description: 'Task items to write.',
        items: {
          type: 'object',
          properties: {
            id: { type: 'string' },
            content: { type: 'string', description: 'Task description' },
            status: { type: 'string', enum: ['pending', 'in_progress', 'completed', 'cancelled'] },
            parent: { type: 'string', description: 'Optional id of another item, making this a nested subtask.' },
          },
          required: ['id', 'content', 'status'],
        },
      },
      merge: {
        type: 'boolean',
        description: 'true: update existing items by id, add new ones. false: replace the entire list with a fresh plan.',
        default: false,
      },
    },
    required: [],
  },
}

const STATUSES = new Set(['pending', 'in_progress', 'completed', 'cancelled'])

export function todoTool(state: SessionState, args: Record<string, unknown>) {
  const incoming = Array.isArray(args.todos) ? (args.todos as TodoItem[]) : null
  if (incoming) {
    const valid = incoming
      .filter((t) => t && typeof t.id === 'string' && typeof t.content === 'string')
      .map((t) => ({ ...t, status: STATUSES.has(t.status) ? t.status : 'pending' }) as TodoItem)
    if (args.merge) {
      const byId = new Map(state.todos.map((t) => [t.id, t]))
      for (const t of valid) byId.set(t.id, { ...byId.get(t.id), ...t })
      state.todos = [...byId.values()]
    } else {
      state.todos = valid
    }
  }
  const counts = { pending: 0, in_progress: 0, completed: 0, cancelled: 0 }
  for (const t of state.todos) counts[t.status]++
  return { success: true, todos: state.todos, summary: counts }
}
