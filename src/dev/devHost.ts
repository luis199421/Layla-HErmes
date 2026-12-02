// Development-only fake Layla host: real SQLite via sql.js and a tiny scripted "model"
// that exercises the tool loop and the background review. Never shipped (main.tsx only
// imports it under import.meta.env.DEV).
import { installLaylaMock, mockToolCall } from '@layla-network/sdk'
import initSqlJs from 'sql.js'
import wasmUrl from 'sql.js/dist/sql-wasm.wasm?url'

const SKILL = `---
name: plan-meals
description: Use when planning weekly meals. Short plan.
---

# Plan meals

1. Ask about diet and budget if unknown.
2. Give a 7-day plan as a short list.
3. End with a grocery list grouped by aisle.
`

export async function installDevHost() {
  const SQL = await initSqlJs({ locateFile: () => wasmUrl })
  const db = new SQL.Database()

  installLaylaMock({
    executionContext: { app_version: '8.0.0', character: null, session_id: null },
    latencyMs: 20,
    tokenDelayMs: 15,
    executeSql: (query, params) => {
      const stmt = db.prepare(query)
      stmt.bind(params as never[])
      const rows: Record<string, unknown>[] = []
      while (stmt.step()) rows.push(stmt.getAsObject())
      stmt.free()
      const insertId = Number(db.exec('SELECT last_insert_rowid()')[0]?.values[0][0] ?? 0)
      return { rows, rowsAffected: db.getRowsModified(), insertId } as never
    },
    respond: (_native, request) => {
      const messages = (request?.body.messages ?? []) as { role: string; content?: unknown }[]
      const tools = request?.tools.map((t) => t.name) ?? []
      const last = messages.at(-1)
      const text = String(last?.content ?? '')
      if (last?.role === 'tool') return 'Hecho. ¿Algo más?'
      if (text.startsWith('[Scheduled job')) return '¡Hora de beber agua! 💧'
      if (/recu[eé]rdame|remind me/i.test(text) && tools.includes('cronjob_manage')) {
        return mockToolCall('cronjob_manage', { action: 'create', name: 'Agua', prompt: 'Recuérdale al usuario beber agua', schedule: 'cada 2 horas' })
      }
      if (text.startsWith('Review the conversation above') && tools.includes('skill_manage')) {
        return mockToolCall('skill_manage', { operations: [{ action: 'create', name: 'plan-meals', content: SKILL }] })
      }
      if (text.startsWith('Review the conversation above')) return 'Nothing to save.'
      if (/recuerda|remember|me llamo/i.test(text) && tools.includes('memory')) {
        return mockToolCall('memory', { target: 'user', operations: [{ action: 'add', content: text.replace(/^.*?(recuerda que|me llamo)\s*/i, 'User: ') }] })
      }
      return `(modelo de prueba) Recibí: “${text.slice(0, 80)}”. En Layla aquí responde tu modelo Hermes.`
    },
  })
}
