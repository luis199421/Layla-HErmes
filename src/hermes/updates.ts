// Self-update checks (Layla port addition).
//
// How this port keeps itself current:
//  1. The "auto-update" install is an index.url mini-app pointing at GitHub Pages, so Layla
//     loads the newest build every time Hermes is opened.
//  2. task.js downloads the newest background-task code from the same site before each run
//     and falls back to its bundled copy when offline.
//  3. A weekly GitHub Action re-syncs the prompts from NousResearch/hermes-agent and
//     republishes, so upstream changes reach the phone through 1 and 2.
// This module covers what is left: telling the user when an offline install is behind, and
// when Nous Research publishes a new Hermes model that could replace the one in Layla.
import pkg from '../../package.json'
import { getSetting, logActivity, sql, exec, setSetting, type Api } from './db.ts'
import { notifyText } from './notifyText.ts'
import { timeoutSignal } from './timeout.ts'

export const APP_VERSION: string = pkg.version
export const SITE_URL = 'https://luis199421.github.io/Layla-HErmes/'
/** Where published builds announce their version (GitHub Pages, then the repo's downloads/ folder). */
export const VERSION_SOURCES = [
  `${SITE_URL}version.json`,
  'https://raw.githubusercontent.com/luis199421/Layla-HErmes/main/downloads/version.json',
  'https://raw.githubusercontent.com/luis199421/Layla-HErmes/claude/lucid-sagan-gbo0l3/downloads/version.json',
]

export function compareVersions(a: string, b: string): number {
  const pa = a.split(/[.-]/).map((x) => Number(x) || 0)
  const pb = b.split(/[.-]/).map((x) => Number(x) || 0)
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] ?? 0) - (pb[i] ?? 0)
    if (d) return d > 0 ? 1 : -1
  }
  return 0
}

export interface PublishedVersion {
  version: string
  built_at?: string
  upstream_commit?: string | null
  notes?: string
}

async function fetchJson(url: string): Promise<unknown> {
  const response = await fetch(url, { signal: timeoutSignal(15000) })
  if (!response.ok) throw new Error(`${url}: HTTP ${response.status}`)
  return response.json()
}

async function notify(api: Api, message: string) {
  try {
    await api.utils.scheduleNotification({ message, timestamp: Date.now() + 5000 })
  } catch (error) {
    console.warn('Notification failed:', error)
  }
}

/** Compares this build with the one published on GitHub Pages. */
export async function checkAppUpdate(api: Api, { notifyUser = true } = {}) {
  const candidates = await Promise.allSettled(
    VERSION_SOURCES.map(async (url) => (await fetchJson(`${url}?t=${Date.now()}`)) as PublishedVersion),
  )
  const found = candidates.flatMap((c) => (c.status === 'fulfilled' && c.value?.version ? [c.value] : []))
  if (!found.length) throw new Error('No update source reachable.')
  const published = found.sort((a, b) => compareVersions(b.version, a.version))[0]
  await setSetting(api, 'update.latest', JSON.stringify(published))
  await setSetting(api, 'update.checked_at', String(Date.now()))
  const newer = compareVersions(published.version, APP_VERSION) > 0
  if (newer && notifyUser && (await getSetting(api, 'update.notified')) !== published.version) {
    await setSetting(api, 'update.notified', published.version)
    await notify(api, await notifyText(api, 'appUpdate', { version: published.version }))
    await logActivity(api, 'update', `Hermes ${published.version} available (running ${APP_VERSION})`)
  }
  return { current: APP_VERSION, latest: published.version, newer, published }
}

interface HfModel {
  id: string
  createdAt?: string
}

/** Watches NousResearch on Hugging Face for new Hermes releases. The first run only records a baseline. */
export async function checkModelReleases(api: Api, { notifyUser = true } = {}) {
  const models = (await fetchJson(
    'https://huggingface.co/api/models?author=NousResearch&search=Hermes&sort=createdAt&direction=-1&limit=30',
  )) as HfModel[]
  const known = new Set((await sql(api, 'SELECT repo_id FROM model_releases')).map((r) => String(r.repo_id)))
  const baseline = known.size === 0
  const fresh = models.filter((m) => !known.has(m.id))
  for (const m of fresh) {
    await exec(api, 'INSERT OR IGNORE INTO model_releases (repo_id, created_at, first_seen) VALUES (?, ?, ?)', [
      m.id,
      m.createdAt ?? null,
      Date.now(),
    ])
  }
  await setSetting(api, 'models.checked_at', String(Date.now()))
  const announce = baseline ? [] : fresh.filter((m) => /hermes/i.test(m.id))
  if (announce.length) {
    await logActivity(api, 'model', `New Hermes models: ${announce.map((m) => m.id).join(', ')}`)
    if (notifyUser) {
      await notify(api, await notifyText(api, 'newModel', { id: announce[0].id }))
    }
  }
  return { newModels: announce.map((m) => m.id), latest: models.slice(0, 5).map((m) => m.id) }
}
