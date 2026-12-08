// Installs the background task for the single-file install.
//
// Imported as hermes.html, Hermes has no task.js, so Layla's Task Manager would never run
// its cron jobs, pending reviews or update checks. Layla's file API writes into the
// mini-app's own folder (paths are "confined to the app folder"), which is where Layla
// looks for task.js, so the app writes it there itself and keeps it current. If this
// Layla version keeps files elsewhere, the file is harmless and scheduled jobs still run
// while Hermes is open.
import taskCore from '../../dist/task/task-core.js?raw'
import { buildTaskJs, taskJsVersion } from '../../scripts/task-loader.mjs'
import { REPO, TASK_SOURCES } from '../hermes/repo.ts'
import { getSetting, setSetting, type Api } from '../hermes/db.ts'
import { APP_VERSION, compareVersions } from '../hermes/updates.ts'

export type TaskInstallState = 'installed' | 'unavailable' | 'installing'

function decodeDataUri(dataUri: string | null): string | null {
  if (!dataUri) return null
  const base64 = dataUri.slice(dataUri.indexOf(',') + 1)
  try {
    const bytes = Uint8Array.from(atob(base64), (c) => c.charCodeAt(0))
    return new TextDecoder().decode(bytes)
  } catch {
    return null
  }
}

export async function ensureBackgroundTask(api: Api): Promise<TaskInstallState> {
  try {
    if ((await getSetting(api, 'task.installed')) === APP_VERSION) return 'installed'
    const existing = decodeDataUri((await api.utils.readFile('task.js').catch(() => null))?.content_base64 ?? null)
    const installed = taskJsVersion(existing)
    if (!installed || compareVersions(APP_VERSION, installed) > 0) {
      const text = buildTaskJs(taskCore, APP_VERSION, TASK_SOURCES, REPO.source)
      const result = await api.utils.saveFile('task.js', new TextEncoder().encode(text), false)
      if (!result.success) throw new Error(result.message ?? 'saveFile failed')
    }
    await setSetting(api, 'task.installed', APP_VERSION)
    return 'installed'
  } catch (error) {
    console.warn('Could not install the background task:', error)
    await setSetting(api, 'task.installed', '')
    return 'unavailable'
  }
}

export async function backgroundTaskState(api: Api): Promise<TaskInstallState> {
  const installed = await getSetting(api, 'task.installed')
  return installed === null ? 'installing' : installed ? 'installed' : 'unavailable'
}
