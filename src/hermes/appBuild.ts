// Newer builds of the Hermes app itself, kept in the database.
//
// Whoever can reach the network (the app screen, or the background task when Layla blocks
// the screen) downloads the newest hermes.html and stores it here; on launch the
// single-file install loads the newest stored build (see src/selfUpdate.ts). This also
// makes the update available offline once downloaded.
import { getSetting, setSetting, type Api } from './db.ts'
import { timeoutSignal } from './timeout.ts'
import { APP_VERSION, SITE_URL, compareVersions } from './updates.ts'

/** Where builds are published: GitHub Pages first, then the repository's downloads/ folder. */
export const BUILD_SOURCES = [
  { version: `${SITE_URL}version.json`, html: `${SITE_URL}hermes.html` },
  {
    version: 'https://raw.githubusercontent.com/luis199421/Layla-HErmes/main/downloads/version.json',
    html: 'https://raw.githubusercontent.com/luis199421/Layla-HErmes/main/downloads/hermes.html',
  },
  {
    version: 'https://raw.githubusercontent.com/luis199421/Layla-HErmes/claude/lucid-sagan-gbo0l3/downloads/version.json',
    html: 'https://raw.githubusercontent.com/luis199421/Layla-HErmes/claude/lucid-sagan-gbo0l3/downloads/hermes.html',
  },
]

export interface StoredBuild {
  version: string
  html: string
  fetched_at: number
}

export const isBuild = (html: string, version: string) =>
  html.includes('<div id="root">') && html.includes(`name="hermes-version" content="${version}"`)

export async function storedBuild(api: Api): Promise<StoredBuild | null> {
  try {
    const raw = await getSetting(api, 'app.build')
    const build = raw ? (JSON.parse(raw) as StoredBuild) : null
    return build && isBuild(build.html, build.version) ? build : null
  } catch {
    return null
  }
}

export async function storeBuild(api: Api, version: string, html: string) {
  if (!isBuild(html, version)) return false
  await setSetting(api, 'app.build', JSON.stringify({ version, html, fetched_at: Date.now() }))
  return true
}

/** Downloads the newest published build if it is newer than this one and than the stored one. */
export async function downloadLatestBuild(api: Api, timeoutMs = 20_000): Promise<string | null> {
  const found: { version: string; html: string }[] = []
  for (const source of BUILD_SOURCES) {
    try {
      const response = await fetch(`${source.version}?t=${Date.now()}`, { signal: timeoutSignal(timeoutMs) })
      if (!response.ok) continue
      const info = (await response.json()) as { version?: string }
      if (info.version) found.push({ version: String(info.version), html: source.html })
    } catch {
      // try the next source
    }
  }
  found.sort((a, b) => compareVersions(b.version, a.version))
  const best = found[0]
  if (!best || compareVersions(best.version, APP_VERSION) <= 0) return null
  const stored = await storedBuild(api)
  if (stored && compareVersions(stored.version, best.version) >= 0) return null
  for (const candidate of found.filter((f) => f.version === best.version)) {
    try {
      const response = await fetch(`${candidate.html}?t=${Date.now()}`, { signal: timeoutSignal(60_000) })
      if (response.ok && (await storeBuild(api, best.version, await response.text()))) return best.version
    } catch {
      // try the next copy
    }
  }
  return null
}

export async function installKind(api: Api): Promise<string | null> {
  return getSetting(api, 'app.install')
}
