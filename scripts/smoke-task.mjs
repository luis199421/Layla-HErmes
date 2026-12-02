// Runs the packaged task.js the way Layla does: a classic script in a fresh context with
// `layla` injected, no DOM, the completion value awaited as the run's output. Checks that
// a due cron job runs and is delivered, online (downloaded task code) and offline
// (bundled code), and that the same database is safe across runs.
// Usage: node scripts/smoke-task.mjs   (after npm run package)
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import vm from 'node:vm'
import initSqlJs from 'sql.js'

const taskJs = execFileSync('unzip', ['-p', 'dist/site/hermes-auto-update.zip', 'task.js']).toString()
const taskCore = readFileSync('dist/site/task-core.js', 'utf8')
const SQL = await initSqlJs()

function makeLayla(db) {
  const notifications = []
  const prompts = []
  const completion = (params) => {
    prompts.push(params.messages.at(-1)?.content ?? '')
    return { choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: '¡Hora de beber agua! 💧' } }] }
  }
  const layla = {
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
    chat: {
      completions: {
        create: async (params) => completion(params),
        stream: () => {
          throw new Error('the background task must not stream')
        },
      },
    },
    utils: {
      scheduleNotification: async (n) => (notifications.push(n), { id: String(notifications.length), ...n }),
      cancelScheduledNotification: async (id) => ({ id }),
    },
  }
  return { layla, notifications, prompts }
}

async function runTask(db, fetchImpl) {
  const { layla, notifications, prompts } = makeLayla(db)
  const logs = []
  const context = vm.createContext({
    layla,
    fetch: fetchImpl,
    AbortSignal,
    setTimeout,
    TextEncoder,
    TextDecoder,
    console: { log: (...a) => logs.push(a.join(' ')), warn: (...a) => logs.push('WARN ' + a.join(' ')), error: (...a) => logs.push('ERR ' + a.join(' ')) },
  })
  context.globalThis = context
  const output = await vm.runInContext(taskJs, context, { filename: 'task.js' })
  return { output, logs, notifications, prompts }
}

const one = (db, q) => db.exec(q)[0]?.values?.[0] ?? []
const assert = (cond, message) => {
  if (!cond) throw new Error('SMOKE FAILED: ' + message)
}

async function scenario(label, fetchImpl, expectSource) {
  const db = new SQL.Database()
  // First run creates the schema (fresh install).
  const first = await runTask(db, fetchImpl)
  assert(typeof first.output === 'string', `${label}: first run produced no output`)
  // A reminder that came due while the phone was idle.
  db.run(
    `INSERT INTO cron_jobs (id, name, prompt, skills, schedule, next_run_at, repeat_left, paused, created_at, fail_count)
     VALUES ('agua', 'Agua', 'Recuérdale beber agua', '[]', 'in 30m', ?, NULL, 0, ?, 0)`,
    [Date.now() - 60_000, Date.now() - 3_600_000],
  )
  const second = await runTask(db, fetchImpl)
  const [status, next, sessionId] = one(db, "SELECT last_status, next_run_at, last_session_id FROM cron_jobs WHERE id = 'agua'")
  const [source] = one(db, `SELECT source FROM sessions WHERE id = ${Number(sessionId)}`)
  const lastRun = JSON.parse(one(db, "SELECT value FROM settings WHERE key = 'task.last_run'")[0])
  console.log(`--- ${label}\n${second.output}\n${second.logs.join('\n')}`)
  assert(status === 'ok', `${label}: cron status ${status}`)
  assert(next === null, `${label}: one-shot job should be finished`)
  assert(source === 'cron', `${label}: no cron session saved`)
  assert(second.notifications.some((n) => n.message === 'Agua: ¡Hora de beber agua! 💧'), `${label}: reply not delivered`)
  assert(second.prompts.some((p) => String(p).includes('Recuérdale beber agua')), `${label}: job prompt not sent`)
  assert(lastRun.source === expectSource, `${label}: expected ${expectSource} code, got ${lastRun.source}`)
  // Third run: nothing left to do, nothing runs twice.
  const third = await runTask(db, fetchImpl)
  assert(!third.notifications.some((n) => n.message.startsWith('Agua:')), `${label}: job ran twice`)
}

const ok = (body) => ({ ok: true, status: 200, text: async () => body, json: async () => JSON.parse(body) })
await scenario(
  'online (downloads task-core.js)',
  async (url) => {
    if (url.includes('task-core.js')) return ok(taskCore)
    if (url.includes('version.json')) return ok('{"version":"0.0.1"}')
    if (url.includes('huggingface.co')) return ok('[{"id":"NousResearch/Hermes-5-14B"}]')
    throw new TypeError('network down')
  },
  'remote',
)
await scenario(
  'offline (bundled code)',
  async () => {
    throw new TypeError('network down')
  },
  'bundled',
)
console.log('smoke test passed')
