// Network fallback through the background task.
//
// On Android, Layla's WebView can refuse connections from a mini-app loaded from a local
// file (hermes.html): fetch() fails with "Failed to fetch" even though the phone is online.
// Layla's background task (task.js) fetches through the phone's native networking, which
// is never blocked. So when the screen cannot reach the network, the work is queued in the
// database and the background task does it on its next run: syncing prompts from the
// official Hermes Agent repository, downloading the newest Hermes build, installing skills.
import { exec, getSetting, logActivity, setSetting, sql, type Api } from './db.ts'
import { REPO } from './repo.ts'
import { timeoutSignal } from './timeout.ts'

export type NetJobKind = 'upstream_sync' | 'skills_install' | 'app_update'

export interface NetJob {
  id: number
  kind: NetJobKind
  payload: string
  created_at: number
  done_at: number | null
  result: string | null
}

/** True when fetch failed before reaching the server (blocked or offline), not an HTTP error. */
export function isFetchBlocked(error: unknown): boolean {
  if (!(error instanceof Error)) return false
  return error.name === 'TypeError' && /fetch|network|load failed|cors/i.test(error.message)
}

export async function noteFetchBlocked(api: Api) {
  await setSetting(api, 'net.ui_blocked_at', String(Date.now()))
}

export async function fetchBlockedRecently(api: Api): Promise<boolean> {
  return Date.now() - (Number(await getSetting(api, 'net.ui_blocked_at')) || 0) < 7 * 86_400_000
}

async function ensureTable(api: Api) {
  await exec(
    api,
    `CREATE TABLE IF NOT EXISTS net_jobs (
       id INTEGER PRIMARY KEY AUTOINCREMENT, kind TEXT NOT NULL, payload TEXT NOT NULL DEFAULT '{}',
       created_at INTEGER NOT NULL, done_at INTEGER, result TEXT
     )`,
  )
}

/** Queues work for the background task; the same pending kind+payload is not queued twice. */
export async function queueNetJob(api: Api, kind: NetJobKind, payload: Record<string, unknown> = {}) {
  await ensureTable(api)
  const text = JSON.stringify(payload)
  const existing = await sql(api, 'SELECT id FROM net_jobs WHERE kind = ? AND payload = ? AND done_at IS NULL', [kind, text])
  if (existing.length) return Number(existing[0].id)
  const result = await exec(api, 'INSERT INTO net_jobs (kind, payload, created_at) VALUES (?, ?, ?)', [kind, text, Date.now()])
  await logActivity(api, 'net_queued', `${kind} queued for the background task`)
  return result.insertId
}

export async function pendingNetJobs(api: Api): Promise<NetJob[]> {
  await ensureTable(api)
  return (await sql(api, 'SELECT * FROM net_jobs WHERE done_at IS NULL ORDER BY id')) as unknown as NetJob[]
}

/** The screen did it itself after all: close the queued jobs of that kind. */
export async function completePendingJobs(api: Api, kind: NetJobKind, result: string) {
  await ensureTable(api)
  await exec(api, 'UPDATE net_jobs SET done_at = ?, result = ? WHERE kind = ? AND done_at IS NULL', [Date.now(), result, kind])
}

export async function finishNetJob(api: Api, id: number, result: string) {
  await exec(api, 'UPDATE net_jobs SET done_at = ?, result = ? WHERE id = ?', [Date.now(), result.slice(0, 2000), id])
}

// --- connection diagnostics (Status tab) ---

export interface NetCheck {
  name: string
  url: string
  ok: boolean
  detail: string
}

const CHECKS = [
  { name: 'GitHub API', url: 'https://api.github.com/repos/NousResearch/hermes-agent' },
  { name: 'GitHub raw', url: 'https://raw.githubusercontent.com/NousResearch/hermes-agent/main/README.md' },
  ...(REPO.site ? [{ name: 'GitHub Pages', url: `${REPO.site}version.json` }] : []),
  { name: 'Hugging Face', url: 'https://huggingface.co/api/models?author=NousResearch&limit=1' },
]

export async function diagnoseNetwork(): Promise<NetCheck[]> {
  return Promise.all(
    CHECKS.map(async ({ name, url }) => {
      try {
        const response = await fetch(`${url}${url.includes('?') ? '&' : '?'}t=${Date.now()}`, { signal: timeoutSignal(15000) })
        return { name, url, ok: response.ok, detail: `HTTP ${response.status}` }
      } catch (error) {
        return { name, url, ok: false, detail: error instanceof Error ? `${error.name}: ${error.message}` : String(error) }
      }
    }),
  )
}

/** Where this copy of Hermes was loaded from: a local file or a web address. */
export function pageOrigin(): string {
  try {
    return location.protocol === 'file:' ? 'file://' : location.origin || location.protocol
  } catch {
    return 'unknown'
  }
}
