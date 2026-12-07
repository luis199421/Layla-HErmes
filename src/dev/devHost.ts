// Development-only fake Layla host: real SQLite via sql.js and a tiny scripted "model"
// that exercises the tool loop and the background review. Never shipped (main.tsx only
// imports it under import.meta.env.DEV).
import { installLaylaMock, mockToolCall } from '@layla-network/sdk'
import initSqlJs from 'sql.js'
import wasmUrl from 'sql.js/dist/sql-wasm.wasm?url'

/** The SDK mock's run_agent: a fake shell; ?noagents simulates a Layla without run_agent. */
const runAgent = async (request: { agent?: unknown; agent_id?: string; params?: Record<string, unknown> }) => {
  if (/[?&]noagents\b/.test(location.search)) throw new Error('Unknown command in received message: run_agent')
  const agent = (request.agent ?? { id: request.agent_id, name: request.agent_id }) as { id: string; name: string }
  const command = String(request.params?.command ?? request.params?.query ?? '')
  const output = /python3/.test(command)
    ? 'Shell OK\nPython 4'
    : agent.id === 'hermes-web-search'
      ? `1. ${command} — https://example.com\nSimulated result.`
      : `(simulated shell) $ ${command}`
  await new Promise((r) => setTimeout(r, 150))
  return { run_id: `run-${Date.now()}`, agent_id: agent.id, agent_name: agent.name, output, error: null, img_path: null }
}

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
    runAgent: runAgent as never,
    tokenDelayMs: 15,
    executeSql: (query, params) => {
      // ?nomodel: give up on the silent model after 3 s instead of 3 minutes.
      if (/[?&]nomodel\b/.test(location.search) && /CREATE TABLE IF NOT EXISTS settings/.test(query)) {
        db.run(query)
        db.run("INSERT OR REPLACE INTO settings (key, value) VALUES ('agent.first_token_timeout_ms', '3000')")
      }
      const stmt = db.prepare(query)
      stmt.bind(params as never[])
      const rows: Record<string, unknown>[] = []
      while (stmt.step()) rows.push(stmt.getAsObject())
      stmt.free()
      const insertId = Number(db.exec('SELECT last_insert_rowid()')[0]?.values[0][0] ?? 0)
      return { rows, rowsAffected: db.getRowsModified(), insertId } as never
    },
    // ?nomodel simulates a Layla with no model loaded and no engines.
    inferenceEngines: /[?&]nomodel\b/.test(location.search) ? [] : undefined,
    respond: (_native, request) => {
      // Like a Layla with no model: nothing ever comes back.
      if (/[?&]nomodel\b/.test(location.search)) return new Promise<string>(() => {})
      const messages = (request?.body.messages ?? []) as { role: string; content?: unknown }[]
      const tools = request?.tools.map((t) => t.name) ?? []
      const last = messages.at(-1)
      const text = String(last?.content ?? '')
      if (last?.role === 'tool' && String(last.content).includes('This is Python')) {
        return [
          'Aquí tienes el juego. Guárdalo como `snake.py`, instala pygame (`pip install pygame`) y ejecútalo con `python snake.py`.',
          '',
          '```python',
          '# snake.py',
          'import random',
          'import pygame',
          '',
          'def main():',
          '    pygame.init()',
          '    screen = pygame.display.set_mode((400, 400))',
          '    snake = [(200, 200)]',
          '    clock = pygame.time.Clock()',
          '    while True:',
          '        for event in pygame.event.get():',
          '            if event.type == pygame.QUIT:',
          '                return',
          '        clock.tick(10)',
          '',
          'if __name__ == "__main__":',
          '    main()',
          '```',
        ].join('\n')
      }
      if (last?.role === 'tool') return 'Hecho. ¿Algo más?'
      if (/snake/i.test(text) && tools.includes('execute_code')) {
        return mockToolCall('execute_code', { code: 'import pygame\n\ndef main():\n    pygame.init()\n\nmain()' })
      }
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
