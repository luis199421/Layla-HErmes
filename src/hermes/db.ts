// Storage for the Layla port of Hermes Agent.
//
// Hermes Agent keeps its state under ~/.hermes (memories/MEMORY.md, memories/USER.md,
// skills/<name>/SKILL.md, a sessions database, cron jobs). A Layla mini-app has no
// filesystem it controls, so this port keeps the same layout as rows in the mini-app's
// private SQLite database: a `files` table holds the markdown files by their ~/.hermes
// path, and the other tables hold what Hermes keeps in its own databases.
//
// Every function takes the Layla client as an argument so the same code runs in the
// WebView UI and in the background task (task.js), where the host injects `layla`.
import type { LaylaSDK } from '@layla-network/sdk'

export type Api = LaylaSDK
export type Row = Record<string, unknown>

export async function sql(api: Api, query: string, params: unknown[] = []): Promise<Row[]> {
  const result = await api.db.executeSql(query, params)
  return (result?.rows ?? []) as Row[]
}

export async function exec(api: Api, query: string, params: unknown[] = []) {
  return api.db.executeSql(query, params)
}

const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT)`,
  // ~/.hermes files: "memories/MEMORY.md", "skills/<name>/SKILL.md", "skills/<name>/references/x.md"
  `CREATE TABLE IF NOT EXISTS files (
     path TEXT PRIMARY KEY,
     content TEXT NOT NULL,
     updated_at INTEGER NOT NULL
   )`,
  // tools/skill_usage.py + curator state, one row per skill
  `CREATE TABLE IF NOT EXISTS skill_meta (
     name TEXT PRIMARY KEY,
     category TEXT,
     created_by TEXT NOT NULL DEFAULT 'agent',
     state TEXT NOT NULL DEFAULT 'active',
     pinned INTEGER NOT NULL DEFAULT 0,
     use_count INTEGER NOT NULL DEFAULT 0,
     view_count INTEGER NOT NULL DEFAULT 0,
     patch_count INTEGER NOT NULL DEFAULT 0,
     created_at INTEGER NOT NULL,
     last_used_at INTEGER,
     last_viewed_at INTEGER
   )`,
  // Port addition: every SKILL.md version, so a bad self-edit can be undone from the UI.
  `CREATE TABLE IF NOT EXISTS skill_history (
     id INTEGER PRIMARY KEY AUTOINCREMENT,
     name TEXT NOT NULL,
     path TEXT NOT NULL,
     content TEXT,
     action TEXT NOT NULL,
     source TEXT NOT NULL,
     created_at INTEGER NOT NULL
   )`,
  `CREATE TABLE IF NOT EXISTS sessions (
     id INTEGER PRIMARY KEY AUTOINCREMENT,
     title TEXT,
     source TEXT NOT NULL DEFAULT 'chat',
     messages TEXT NOT NULL DEFAULT '[]',
     state TEXT NOT NULL DEFAULT '{}',
     created_at INTEGER NOT NULL,
     updated_at INTEGER NOT NULL
   )`,
  `CREATE TABLE IF NOT EXISTS cron_jobs (
     id TEXT PRIMARY KEY,
     name TEXT,
     prompt TEXT NOT NULL,
     skills TEXT NOT NULL DEFAULT '[]',
     schedule TEXT NOT NULL,
     next_run_at INTEGER,
     repeat_left INTEGER,
     paused INTEGER NOT NULL DEFAULT 0,
     last_run_at INTEGER,
     last_status TEXT,
     last_output TEXT,
     created_at INTEGER NOT NULL
   )`,
  `CREATE TABLE IF NOT EXISTS activity (
     id INTEGER PRIMARY KEY AUTOINCREMENT,
     kind TEXT NOT NULL,
     detail TEXT NOT NULL,
     created_at INTEGER NOT NULL
   )`,
  `CREATE TABLE IF NOT EXISTS model_releases (
     repo_id TEXT PRIMARY KEY,
     created_at TEXT,
     first_seen INTEGER NOT NULL
   )`,
]

// Columns added after the first release. SQLite has no "ADD COLUMN IF NOT EXISTS", so each
// ALTER runs once and the "duplicate column" error on later launches is ignored.
const ADDED_COLUMNS = [
  'ALTER TABLE cron_jobs ADD COLUMN running_until INTEGER',
  'ALTER TABLE cron_jobs ADD COLUMN fail_count INTEGER NOT NULL DEFAULT 0',
  'ALTER TABLE cron_jobs ADD COLUMN last_session_id INTEGER',
  'ALTER TABLE cron_jobs ADD COLUMN notification_id TEXT',
]

export async function migrate(api: Api) {
  for (const statement of SCHEMA) await exec(api, statement)
  for (const statement of ADDED_COLUMNS) {
    try {
      await exec(api, statement)
    } catch {
      // Column already exists.
    }
  }
}

// --- files (the ~/.hermes tree) ---

export async function readFile(api: Api, path: string): Promise<string | null> {
  const rows = await sql(api, 'SELECT content FROM files WHERE path = ?', [path])
  const value = rows[0]?.content
  return typeof value === 'string' ? value : null
}

export async function writeFile(api: Api, path: string, content: string) {
  await exec(api, 'INSERT OR REPLACE INTO files (path, content, updated_at) VALUES (?, ?, ?)', [
    path,
    content,
    Date.now(),
  ])
}

export async function deleteFile(api: Api, path: string) {
  await exec(api, 'DELETE FROM files WHERE path = ?', [path])
}

export async function listFiles(api: Api, prefix: string): Promise<string[]> {
  const rows = await sql(api, 'SELECT path FROM files WHERE path LIKE ? ORDER BY path', [`${prefix}%`])
  return rows.map((r) => String(r.path))
}

// --- settings and activity log ---

export async function getSetting(api: Api, key: string): Promise<string | null> {
  const rows = await sql(api, 'SELECT value FROM settings WHERE key = ?', [key])
  const value = rows[0]?.value
  return typeof value === 'string' ? value : null
}

export async function setSetting(api: Api, key: string, value: string) {
  await exec(api, 'INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)', [key, value])
}

export async function getNumberSetting(api: Api, key: string, fallback: number): Promise<number> {
  const value = Number(await getSetting(api, key))
  return Number.isFinite(value) && (await getSetting(api, key)) !== null ? value : fallback
}

export async function logActivity(api: Api, kind: string, detail: string) {
  await exec(api, 'INSERT INTO activity (kind, detail, created_at) VALUES (?, ?, ?)', [kind, detail, Date.now()])
  await exec(api, 'DELETE FROM activity WHERE id NOT IN (SELECT id FROM activity ORDER BY id DESC LIMIT 300)')
}

export interface Activity {
  id: number
  kind: string
  detail: string
  created_at: number
}

export async function recentActivity(api: Api, limit = 60): Promise<Activity[]> {
  return (await sql(api, 'SELECT * FROM activity ORDER BY id DESC LIMIT ?', [limit])) as unknown as Activity[]
}
