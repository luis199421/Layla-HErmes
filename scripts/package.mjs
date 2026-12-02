// Packages the built app into Layla mini-app zips and the GitHub Pages site.
//
//   dist/site/                     -> published to https://luis199421.github.io/Layla-HErmes/
//     index.html                   the app (the auto-update install loads this URL)
//     task-core.js                 newest background-task code (task.js downloads it each run)
//     version.json                 what update checks compare against
//     hermes-auto-update.zip       mini-app: app.json + index.url + task.js + icon.png
//     hermes-offline.zip           mini-app: app.json + index.html + task.js + icon.png
//
// Mini-app zips keep their files at the zip root, as Layla's importer requires.
import { execFileSync } from 'node:child_process'
import { copyFileSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'

const root = resolve(import.meta.dirname, '..')
const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
const upstream = JSON.parse(readFileSync(join(root, 'src/hermes/upstream.json'), 'utf8'))
const SITE_URL = 'https://luis199421.github.io/Layla-HErmes/'

const appHtml = readFileSync(join(root, 'dist/app/index.html'), 'utf8')
const taskCore = readFileSync(join(root, 'dist/task/task-core.js'), 'utf8')

const loader = `
// Self-updating loader: run the newest published task code, else the bundled copy above.
;(async () => {
  const bundled = globalThis.__hermesTaskCore
  let run = bundled
  let source = 'bundled'
  try {
    const response = await fetch(${JSON.stringify(SITE_URL)} + 'task-core.js?t=' + Date.now(), {
      signal: AbortSignal.timeout(20000),
    })
    if (response.ok) {
      ;(0, eval)(await response.text())
      if (typeof globalThis.__hermesTaskCore === 'function' && globalThis.__hermesTaskCore !== bundled) {
        run = globalThis.__hermesTaskCore
        source = 'remote'
      }
    } else {
      console.warn('Update server answered ' + response.status + '; using bundled task code.')
    }
  } catch (error) {
    console.warn('Using bundled task code: ' + (error && error.message ? error.message : error))
    globalThis.__hermesTaskCore = bundled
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

const taskJs =
  `// Hermes Agent for Layla ${pkg.version} — background task.\n` +
  `// Ported from NousResearch/hermes-agent (MIT). Source: https://github.com/luis199421/Layla-HErmes\n` +
  taskCore.trim() +
  '\n' +
  loader

const appJson = {
  title: 'Hermes Agent',
  tagline: 'El agente de Nous Research que aprende solo, dentro de Layla.',
  description:
    'Port de Hermes Agent (Nous Research, MIT) para Layla. Recuerda quién eres entre conversaciones (USER.md / MEMORY.md), ' +
    'escribe y mejora sus propias skills, busca en conversaciones pasadas, lleva listas de tareas y programa tareas (cron). ' +
    'Una tarea en segundo plano revisa lo aprendido, archiva skills sin uso y se actualiza sola desde GitHub. ' +
    'Funciona con el modelo que tengas cargado en Layla (recomendado: Hermes 4 14B GGUF). Requiere Layla 7.5 o superior.',
  iconUri: 'icon.png',
}

const site = join(root, 'dist/site')
rmSync(site, { recursive: true, force: true })
mkdirSync(site, { recursive: true })

function makeZip(name, files) {
  const dir = join(root, 'dist/zip', name)
  rmSync(dir, { recursive: true, force: true })
  mkdirSync(dir, { recursive: true })
  for (const [file, content] of Object.entries(files)) {
    if (content === null) copyFileSync(join(root, 'miniapp', file), join(dir, file))
    else writeFileSync(join(dir, file), content)
  }
  const out = join(site, `${name}.zip`)
  execFileSync('zip', ['-q', '-X', '-j', out, ...Object.keys(files).map((f) => join(dir, f))])
  return out
}

const common = { 'app.json': JSON.stringify(appJson, null, 2) + '\n', 'task.js': taskJs, 'icon.png': null }
makeZip('hermes-auto-update', { ...common, 'index.url': SITE_URL + '\n' })
makeZip('hermes-offline', { ...common, 'index.html': appHtml })

writeFileSync(join(site, 'index.html'), appHtml)
writeFileSync(join(site, 'task-core.js'), taskCore)
copyFileSync(join(root, 'miniapp/icon.png'), join(site, 'icon.png'))
writeFileSync(
  join(site, 'version.json'),
  JSON.stringify(
    { version: pkg.version, built_at: new Date().toISOString(), upstream_commit: upstream.commit ?? null },
    null,
    2,
  ) + '\n',
)
writeFileSync(join(site, '.nojekyll'), '')

// downloads/ is committed to the repository: the single-file install (hermes.html) checks
// downloads/version.json on GitHub at every launch and loads downloads/hermes.html when newer.
const downloads = join(root, 'downloads')
mkdirSync(downloads, { recursive: true })
writeFileSync(join(downloads, 'hermes.html'), appHtml)
copyFileSync(join(site, 'hermes-offline.zip'), join(downloads, 'hermes-offline.zip'))
copyFileSync(join(site, 'hermes-auto-update.zip'), join(downloads, 'hermes-auto-update.zip'))
copyFileSync(join(site, 'version.json'), join(downloads, 'version.json'))
console.log(`Packaged Hermes ${pkg.version} into ${site}`)
