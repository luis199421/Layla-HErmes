// Self-update for the single-file install (hermes.html imported into Layla).
//
// Layla keeps the HTML file you imported, so on every launch this checks GitHub for a newer
// build. If there is one, it downloads it, caches it, and replaces the running page with it
// (document.write keeps the same window, so Layla's bridge keeps working). Offline, the
// newest cached build is used. The index.url install (GitHub Pages) is always current and
// skips all of this.
import { APP_VERSION, SITE_URL, compareVersions } from './hermes/updates.ts'
import { timeoutSignal } from './hermes/timeout.ts'
import { LaylaSDK } from '@layla-network/sdk'
import { storeBuild, storedBuild } from './hermes/appBuild.ts'

const SOURCES = [
  'https://raw.githubusercontent.com/luis199421/Layla-HErmes/main/downloads/',
  'https://raw.githubusercontent.com/luis199421/Layla-HErmes/claude/lucid-sagan-gbo0l3/downloads/',
]
const CACHE_KEY = 'hermes.build'

interface Build {
  version: string
  base: string
}

declare global {
  interface Window {
    __hermesSelfUpdated?: string
  }
}

function storage(): Storage | null {
  try {
    return window.localStorage
  } catch {
    return null
  }
}

async function fetchWithTimeout(url: string, ms: number) {
  const response = await fetch(url, { signal: timeoutSignal(ms), cache: 'no-store' })
  if (!response.ok) throw new Error(`HTTP ${response.status}`)
  return response
}

/** The newest published build across the sources, if newer than this one. */
export async function findNewerBuild(timeoutMs = 4000): Promise<Build | null> {
  const results = await Promise.allSettled(
    SOURCES.map(async (base) => {
      const info = (await (await fetchWithTimeout(`${base}version.json?t=${Date.now()}`, timeoutMs)).json()) as { version: string }
      return { version: String(info.version), base }
    }),
  )
  const builds = results.flatMap((r) => (r.status === 'fulfilled' ? [r.value] : []))
  builds.sort((a, b) => compareVersions(b.version, a.version))
  const best = builds[0]
  return best && compareVersions(best.version, APP_VERSION) > 0 ? best : null
}

const isBuild = (html: string, version: string) =>
  html.includes('<div id="root">') && html.includes(`name="hermes-version" content="${version}"`)

function replacePage(html: string, version: string) {
  window.__hermesSelfUpdated = version
  document.open()
  document.write(html)
  document.close()
}

export async function applyBuild(build: Build): Promise<boolean> {
  const html = await (await fetchWithTimeout(`${build.base}hermes.html?t=${Date.now()}`, 20000)).text()
  if (!isBuild(html, build.version)) return false
  try {
    storage()?.setItem(CACHE_KEY, JSON.stringify({ version: build.version, html }))
  } catch {
    // Storage full or unavailable: the update still applies for this launch.
  }
  try {
    await storeBuild(new LaylaSDK(), build.version, html)
  } catch {
    // Database not ready yet (first launch): localStorage still has it.
  }
  replacePage(html, build.version)
  return true
}

/** Runs before the app mounts. Returns true when the page was replaced by a newer build. */
export async function bootSelfUpdate(): Promise<boolean> {
  if (window.__hermesSelfUpdated || location.href.startsWith(SITE_URL) || /[?&]noupdate\b/.test(location.search)) return false
  try {
    const build = await findNewerBuild()
    if (build && (await applyBuild(build))) return true
  } catch {
    // Offline or GitHub unreachable: fall back to the cache below.
  }
  // Builds downloaded earlier: by this screen (localStorage), or by the background task into
  // the database when Layla blocks this screen's connections. The newest one wins.
  const candidates: { version: string; html: string }[] = []
  try {
    const cached = JSON.parse(storage()?.getItem(CACHE_KEY) ?? 'null') as { version: string; html: string } | null
    if (cached && isBuild(cached.html, cached.version)) candidates.push(cached)
  } catch {
    // Corrupt cache: ignore.
  }
  try {
    const stored = await Promise.race([
      storedBuild(new LaylaSDK()),
      new Promise<null>((resolve) => setTimeout(() => resolve(null), 3000)),
    ])
    if (stored) candidates.push(stored)
  } catch {
    // No database yet.
  }
  candidates.sort((a, b) => compareVersions(b.version, a.version))
  const best = candidates[0]
  if (best && compareVersions(best.version, APP_VERSION) > 0) {
    replacePage(best.html, best.version)
    return true
  }
  return false
}
