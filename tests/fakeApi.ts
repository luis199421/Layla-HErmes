// A stand-in for the Layla SDK client: a real SQLite database (sql.js) for layla.db, and a
// scripted model for layla.chat so the agent loop can be tested without a phone.
import initSqlJs from 'sql.js'
import type { Api } from '../src/hermes/db.ts'

export interface ScriptedReply {
  content?: string
  tool_calls?: { name: string; arguments: unknown }[]
}

export type Responder = (messages: { role: string; content?: unknown }[], tools: string[]) => ScriptedReply

export async function makeFakeApi(responder: Responder = () => ({ content: 'ok' }), opts: { engines?: string[] } = {}) {
  const engine = { current: null as string | null }
  const SQL = await initSqlJs()
  const db = new SQL.Database()
  const notifications: { message: string; timestamp: number }[] = []
  const requests: { messages: { role: string; content?: unknown }[]; tools: string[] }[] = []

  const executeSql = async (query: string, params: unknown[] = []) => {
    const stmt = db.prepare(query)
    stmt.bind(params as never[])
    const rows: Record<string, unknown>[] = []
    while (stmt.step()) rows.push(stmt.getAsObject())
    stmt.free()
    const insertId = Number(db.exec('SELECT last_insert_rowid()')[0]?.values[0][0] ?? 0)
    return { rows, rowsAffected: db.getRowsModified(), insertId }
  }

  const stream = (params: { messages: { role: string; content?: unknown }[]; tools?: { function: { name: string } }[] }) => {
    const tools = (params.tools ?? []).map((t) => t.function.name)
    requests.push({ messages: params.messages, tools })
    const reply = responder(params.messages, tools)
    const listeners: Record<string, ((...a: unknown[]) => void)[]> = {}
    const toolCalls = tools.length
      ? (reply.tool_calls ?? []).map((c, i) => ({
          id: `call_${requests.length}_${i}`,
          type: 'function' as const,
          function: { name: c.name, arguments: JSON.stringify(c.arguments) },
        }))
      : []
    return {
      on(event: string, cb: (...a: unknown[]) => void) {
        ;(listeners[event] ??= []).push(cb)
        return this
      },
      async finalChatCompletion() {
        for (const cb of listeners.content ?? []) cb(reply.content ?? '', reply.content ?? '')
        return {
          choices: [
            {
              finish_reason: toolCalls.length ? 'tool_calls' : 'stop',
              message: { role: 'assistant', content: reply.content ?? '', ...(toolCalls.length ? { tool_calls: toolCalls } : {}) },
            },
          ],
        }
      },
    }
  }

  const cancelled: string[] = []
  const api = {
    db: { executeSql },
    chat: {
      getInferenceEngines: async () => opts.engines ?? [],
      setInferenceEngine: async (name: string | null) => {
        const ok = name === null || (opts.engines ?? []).includes(name)
        engine.current = ok ? name : null
        return { success: ok, engineName: engine.current }
      },
      completions: {
        stream,
        create: async (params: Parameters<typeof stream>[0]) => {
          if ((params as { signal?: AbortSignal }).signal?.aborted) throw new Error('aborted')
          return stream(params).finalChatCompletion()
        },
      },
    },
    utils: {
      scheduleNotification: async (n: { message: string; timestamp: number }) => {
        notifications.push(n)
        return { id: String(notifications.length), ...n, icon: null }
      },
      cancelScheduledNotification: async (id: string) => {
        cancelled.push(id)
        return { id }
      },
    },
  } as unknown as Api

  return { api, db, notifications, requests, cancelled, engine }
}
