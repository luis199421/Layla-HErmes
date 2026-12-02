// Runs the packaged task.js the way Layla does: a classic script in a fresh context with
// `layla` injected, no DOM, the completion value awaited as the run's output.
// Usage: node scripts/smoke-task.mjs   (after npm run package)
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import vm from 'node:vm'
import initSqlJs from 'sql.js'

const taskJs = execFileSync('unzip', ['-p', 'dist/site/hermes-auto-update.zip', 'task.js']).toString()
const taskCore = readFileSync('dist/site/task-core.js', 'utf8')

async function makeLayla() {
  const SQL = await initSqlJs()
  const db = new SQL.Database()
  const notifications = []
  return {
    notifications,
    db,
    layla: {
      db: {
        executeSql: async (q, p = []) => {
          const st = db.prepare(q)
          st.bind(p)
          const rows = []
          while (st.step()) rows.push(st.getAsObject())
          st.free()
          return { rows, rowsAffected: db.getRowsModified(), insertId: Number(db.exec('SELECT last_insert_rowid()')[0]?.values[0][0] ?? 0) }
        },
      },
      chat: { completions: { stream: () => { throw new Error('no model in smoke test') } } },
      utils: { scheduleNotification: async (n) => (notifications.push(n), { id: '1', ...n }) },
    },
  }
}

async function run(label, fetchImpl) {
  const { layla, db } = await makeLayla()
  const logs = []
  const context = vm.createContext({
    layla,
    fetch: fetchImpl,
    AbortSignal,
    setTimeout,
    console: { log: (...a) => logs.push(a.join(' ')), warn: (...a) => logs.push('WARN ' + a.join(' ')), error: (...a) => logs.push('ERR ' + a.join(' ')) },
  })
  context.globalThis = context
  const output = await vm.runInContext(taskJs, context, { filename: 'task.js' })
  const lastRun = db.exec("SELECT value FROM settings WHERE key = 'task.last_run'")[0]?.values[0][0]
  console.log(`--- ${label}\n${output}\nlast_run=${lastRun}\n${logs.join('\n')}`)
  if (typeof output !== 'string' || !lastRun) throw new Error(`${label}: task did not complete`)
}

const okResponse = (body) => ({ ok: true, status: 200, text: async () => body, json: async () => JSON.parse(body) })
await run('online (downloads task-core.js)', async (url) => {
  if (url.includes('task-core.js')) return okResponse(taskCore)
  if (url.includes('version.json')) return okResponse('{"version":"9.9.9"}')
  if (url.includes('huggingface.co')) return okResponse('[{"id":"NousResearch/Hermes-5-14B"}]')
  throw new TypeError('network down')
})
await run('offline (bundled code)', async () => {
  throw new TypeError('network down')
})
console.log('smoke test passed')
