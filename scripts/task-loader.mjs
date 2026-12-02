// Builds task.js: the bundled background-task code plus a loader that first tries the newest
// published copy (GitHub Pages, then the repository's downloads/ folder) and falls back to
// the bundled one. Shared by scripts/package.mjs (zips) and the app, which installs task.js
// into its own folder when it was imported as a single HTML file.

export const TASK_SOURCES = [
  'https://luis199421.github.io/Layla-HErmes/task-core.js',
  'https://raw.githubusercontent.com/luis199421/Layla-HErmes/main/downloads/task-core.js',
  'https://raw.githubusercontent.com/luis199421/Layla-HErmes/claude/lucid-sagan-gbo0l3/downloads/task-core.js',
]

const LOADER = `
// Self-updating loader: run the newest published task code, else the bundled copy above.
;(async () => {
  const bundled = globalThis.__hermesTaskCore
  const bundledVersion = String(globalThis.__hermesTaskVersion || '0')
  const newer = (a, b) => {
    const pa = String(a).split('.').map(Number), pb = String(b).split('.').map(Number)
    for (let i = 0; i < 3; i++) if ((pa[i] || 0) !== (pb[i] || 0)) return (pa[i] || 0) > (pb[i] || 0)
    return false
  }
  let run = bundled
  let source = 'bundled'
  for (const url of __SOURCES__) {
    try {
      const response = await fetch(url + '?t=' + Date.now(), { signal: AbortSignal.timeout(20000) })
      if (!response.ok) continue
      ;(0, eval)(await response.text())
      const remote = globalThis.__hermesTaskCore
      if (typeof remote === 'function' && remote !== bundled && !newer(bundledVersion, globalThis.__hermesTaskVersion)) {
        run = remote
        source = 'remote'
        break
      }
    } catch (error) {
      console.warn('Update source failed (' + url + '): ' + (error && error.message ? error.message : error))
    }
    globalThis.__hermesTaskCore = bundled
    globalThis.__hermesTaskVersion = bundledVersion
  }
  try {
    return await run(layla, source)
  } catch (error) {
    if (run === bundled) throw error
    console.warn('Downloaded task code failed (' + (error && error.message) + '); retrying with bundled code.')
    return await bundled(layla, 'bundled')
  }
})();
`

/** The first line carries the version so the app can tell whether an installed task.js is current. */
export function buildTaskJs(core, version) {
  return (
    `// Hermes Agent for Layla ${version} — background task.\n` +
    `// Ported from NousResearch/hermes-agent (MIT). Source: https://github.com/luis199421/Layla-HErmes\n` +
    core.trim() +
    '\n' +
    LOADER.replace('__SOURCES__', JSON.stringify(TASK_SOURCES))
  )
}

export function taskJsVersion(text) {
  const m = /^\/\/ Hermes Agent for Layla (\S+) — background task\./.exec(text || '')
  return m ? m[1] : null
}
