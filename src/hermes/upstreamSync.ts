// Updates Hermes from the official repository, from inside the app.
//
// Checks NousResearch/hermes-agent on GitHub for a new commit (one API call), downloads
// the Python files this port takes its prompts from, reads the constants with pyconst.ts
// (the same result as scripts/sync_upstream.py), and stores them in the database. From
// then on prompt() uses them, in the app and in the background task. Runs once a day,
// and from the Status tab on demand.
import { getSetting, logActivity, setSetting, type Api } from './db.ts'
import { moduleConstants } from './pyconst.ts'
import { completePendingJobs } from './net.ts'
import { prompt, setUpstreamOverride, UPSTREAM_COMMIT, type UpstreamKey } from './prompts.ts'
import { fetchRetry, timeoutSignal } from './timeout.ts'

const REPO = 'NousResearch/hermes-agent'
const WANTED: [file: string, constant: string, key: UpstreamKey, field?: string][] = [
  ['agent/prompt_builder.py', 'DEFAULT_AGENT_IDENTITY', 'DEFAULT_AGENT_IDENTITY'],
  ['agent/prompt_builder.py', 'SESSION_SEARCH_GUIDANCE', 'SESSION_SEARCH_GUIDANCE'],
  ['agent/prompt_builder.py', 'SKILLS_GUIDANCE', 'SKILLS_GUIDANCE'],
  ['agent/background_review.py', '_MEMORY_REVIEW_PROMPT', 'MEMORY_REVIEW_PROMPT'],
  ['agent/background_review.py', '_SKILL_REVIEW_PROMPT', 'SKILL_REVIEW_PROMPT'],
  ['agent/background_review.py', '_COMBINED_REVIEW_PROMPT', 'COMBINED_REVIEW_PROMPT'],
  ['tools/memory_tool.py', 'MEMORY_SCHEMA', 'MEMORY_TOOL_DESCRIPTION', 'description'],
  ['tools/todo_tool.py', 'TODO_SCHEMA', 'TODO_TOOL_DESCRIPTION', 'description'],
]
/** Sanity checks so a broken upstream refactor cannot empty Hermes' instructions. */
const MUST_CONTAIN: Partial<Record<UpstreamKey, string>> = {
  DEFAULT_AGENT_IDENTITY: 'Hermes',
  SKILL_REVIEW_PROMPT: 'skill',
  COMBINED_REVIEW_PROMPT: 'Memory',
  MEMORY_REVIEW_PROMPT: 'memory',
  MEMORY_TOOL_DESCRIPTION: 'memory',
}
const DAY = 86_400_000

/** "2a99d9c" for a commit, "main · 1a2b3c4" for a content-identified version. */
export function shortCommit(commit: string | null | undefined): string {
  if (!commit) return ''
  return commit.startsWith('main@') ? `main · ${commit.slice(5, 12)}` : commit.slice(0, 7)
}

/** A short, stable fingerprint of text (FNV-1a, 2 × 32 bits), to tell versions apart without the API. */
export function contentHash(text: string): string {
  let a = 0x811c9dc5
  let b = 0x01000193 ^ text.length
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i)
    a = Math.imul(a ^ c, 0x01000193) >>> 0
    b = Math.imul(b ^ c, 0x5bd1e995) >>> 0
  }
  return a.toString(16).padStart(8, '0') + b.toString(16).padStart(8, '0').slice(0, 4)
}

export interface UpstreamState {
  commit: string | null
  syncedAt: number | null
  checkedAt: number | null
  source: 'synced' | 'bundled'
}

export async function loadUpstreamOverride(api: Api): Promise<void> {
  try {
    const stored = await getSetting(api, 'upstream.prompts')
    if (stored) setUpstreamOverride(JSON.parse(stored), await getSetting(api, 'upstream.commit'))
  } catch (error) {
    console.warn('Ignoring stored upstream prompts:', error)
  }
}

export async function upstreamState(api: Api): Promise<UpstreamState> {
  const commit = await getSetting(api, 'upstream.commit')
  return {
    commit: commit ?? UPSTREAM_COMMIT,
    syncedAt: Number(await getSetting(api, 'upstream.synced_at')) || null,
    checkedAt: Number(await getSetting(api, 'upstream.checked_at')) || null,
    source: commit ? 'synced' : 'bundled',
  }
}

async function getJson(url: string) {
  const response = await fetch(url, { headers: { Accept: 'application/vnd.github+json' }, signal: timeoutSignal(20000) })
  if (!response.ok) throw new Error(`GitHub answered HTTP ${response.status}`)
  return response.json()
}

async function getText(url: string) {
  const response = await fetchRetry(url, {}, 3, 30000)
  if (!response.ok) throw new Error(`Download failed (HTTP ${response.status}): ${url}`)
  return response.text()
}

export interface SyncResult {
  status: 'updated' | 'up_to_date' | 'skipped'
  commit: string | null
  changed: string[]
  missing: string[]
}

/** Checks the official repository and applies new prompts. `force` ignores the once-a-day limit. */
export async function syncUpstream(api: Api, { force = false } = {}): Promise<SyncResult> {
  const checkedAt = Number(await getSetting(api, 'upstream.checked_at')) || 0
  const current = (await getSetting(api, 'upstream.commit')) ?? UPSTREAM_COMMIT
  if (!force && Date.now() - checkedAt < DAY) return { status: 'skipped', commit: current, changed: [], missing: [] }
  await setSetting(api, 'upstream.checked_at', String(Date.now()))
  const done = async (r: SyncResult) => {
    // Whoever succeeds (screen or background task) closes any queued sync.
    await completePendingJobs(api, 'upstream_sync', `${r.status} ${r.commit ?? ''}`)
    return r
  }

  // The commit id comes from the GitHub API when it is reachable. Some phones cannot reach
  // api.github.com from Layla's WebView while raw.githubusercontent.com works, so without it
  // the files are read from the main branch and identified by a hash of their content.
  let ref = 'main'
  let latest: string | null = null
  try {
    const sha = String((await getJson(`https://api.github.com/repos/${REPO}/commits/main`)).sha ?? '')
    if (/^[0-9a-f]{40}$/.test(sha)) {
      if (sha === current) return done({ status: 'up_to_date', commit: sha, changed: [], missing: [] })
      ref = sha
      latest = sha
    }
  } catch {
    // fall back to raw files from main
  }

  const files = new Map<string, Record<string, unknown>>()
  const sources: string[] = []
  for (const [file] of WANTED) {
    if (files.has(file)) continue
    const text = await getText(`https://raw.githubusercontent.com/${REPO}/${ref}/${file}`)
    sources.push(text)
    files.set(file, moduleConstants(text))
  }
  if (!latest) {
    latest = `main@${contentHash(sources.join('\u0000'))}`
    if (latest === current) return done({ status: 'up_to_date', commit: latest, changed: [], missing: [] })
  }
  const prompts: Record<string, string> = {}
  const missing: string[] = []
  for (const [file, constant, key, field] of WANTED) {
    let value = files.get(file)?.[constant] as unknown
    if (field && value && typeof value === 'object') value = (value as Record<string, unknown>)[field]
    const must = MUST_CONTAIN[key]
    if (typeof value === 'string' && value.trim() && (!must || value.includes(must))) prompts[key] = value
    else missing.push(key)
  }
  if (Object.keys(prompts).length === 0) throw new Error('Could not read any prompt from the official repository.')

  // Compared with the text in use right now (synced earlier or built in), not with the DB.
  const changed = Object.keys(prompts).filter((k) => prompt(k as UpstreamKey) !== prompts[k])
  await setSetting(api, 'upstream.prompts', JSON.stringify(prompts))
  await setSetting(api, 'upstream.commit', latest)
  await setSetting(api, 'upstream.synced_at', String(Date.now()))
  setUpstreamOverride(prompts, latest)
  await logActivity(
    api,
    'upstream',
    `Hermes Agent ${shortCommit(latest)}: ${changed.length ? `${changed.length} prompt(s) updated` : 'no prompt changes'}${missing.length ? `; kept built-in: ${missing.join(', ')}` : ''}`,
  )
  return done({ status: 'updated', commit: latest, changed, missing })
}
