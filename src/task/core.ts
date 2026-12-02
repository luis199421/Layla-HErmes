// The background task (Layla's Task Manager runs it periodically). Built as a plain
// script: task.js = this bundle + a small loader that first tries the newest copy of this
// code from GitHub Pages (see scripts/package.mjs).
//
// Each run: fire due cron jobs, finish reviews the app could not run, run the curator when
// due, and check for updates.
import { migrate, getSetting, logActivity, setSetting, type Api } from '../hermes/db.ts'
import { runDueCronJobs } from '../hermes/cronRunner.ts'
import { applyAutomaticTransitions, shouldRunCurator } from '../hermes/curator.ts'
import { runBackgroundReview } from '../hermes/review.ts'
import { listSessions, saveSession } from '../hermes/sessions.ts'
import { APP_VERSION, checkAppUpdate, checkModelReleases } from '../hermes/updates.ts'
import { updateInstalledSkills } from '../hermes/hub.ts'
import { applyEngineChoice } from '../hermes/model.ts'
import { loadUpstreamOverride, shortCommit, syncUpstream } from '../hermes/upstreamSync.ts'
import { finishNetJob, pendingNetJobs } from '../hermes/net.ts'
import { skillsInstallTool } from '../hermes/hub.ts'
import { downloadLatestBuild, installKind } from '../hermes/appBuild.ts'

const HOUR = 3_600_000

async function runCronJobs(api: Api, log: string[]) {
  for (const r of await runDueCronJobs(api, { max: 3 })) log.push(`cron ${r.job.id}: ${r.status}`)
}

/** Reviews the app flagged as due but could not finish (Layla closed, user interrupted). */
async function runPendingReviews(api: Api, log: string[]) {
  const sessions = (await listSessions(api, 30)).filter(
    (s) => s.state.pendingReview && Date.now() - s.updated_at > 10 * 60_000,
  )
  for (const session of sessions.slice(0, 2)) {
    const pending = session.state.pendingReview!
    const review = await runBackgroundReview({
      api,
      history: session.messages,
      state: session.state,
      sessionId: session.id,
      startedAt: session.created_at,
      memoryDue: pending.memory,
      skillDue: pending.skills,
    })
    session.state.pendingReview = undefined
    await saveSession(api, session)
    log.push(`review session ${session.id}: ${review?.actions.length ?? 0} changes`)
  }
}

export async function runTask(api: Api, codeSource: string) {
  const log: string[] = [`Hermes task ${APP_VERSION} (${codeSource} code)`]
  await migrate(api)
  await loadUpstreamOverride(api)
  await applyEngineChoice(api)
  const step = async (name: string, fn: () => Promise<unknown>) => {
    try {
      await fn()
    } catch (error) {
      console.warn(`${name} failed:`, error)
      log.push(`${name} failed: ${error instanceof Error ? error.message : String(error)}`)
    }
  }
  // Work the app screen could not do because Layla blocked its connections.
  await step('network jobs', async () => {
    for (const job of await pendingNetJobs(api)) {
      let result: string
      try {
        if (job.kind === 'upstream_sync') {
          const r = await syncUpstream(api, { force: true })
          result = `${r.status} ${shortCommit(r.commit)} (${r.changed.length} changed)`
        } else if (job.kind === 'skills_install') {
          const r = (await skillsInstallTool(api, JSON.parse(job.payload))) as { success: boolean; installed?: string[]; error?: string }
          result = r.success ? `installed: ${(r.installed ?? []).join(', ')}` : `failed: ${r.error}`
          await api.utils.scheduleNotification({ message: `Hermes · skills ${result}`.slice(0, 200), timestamp: Date.now() + 3000 })
        } else {
          const v = await downloadLatestBuild(api)
          result = v ? `downloaded ${v}` : 'no newer build'
        }
      } catch (error) {
        result = `error: ${error instanceof Error ? error.message : String(error)}`
      }
      await finishNetJob(api, job.id, result)
      log.push(`net job ${job.kind}: ${result}`)
    }
  })
  await step('hermes-agent', async () => {
    const result = await syncUpstream(api)
    if (result.status === 'updated') log.push(`Hermes Agent prompts updated to ${shortCommit(result.commit)}`)
  })
  await step('cron', () => runCronJobs(api, log))
  await step('reviews', () => runPendingReviews(api, log))
  await step('curator', async () => {
    if (await shouldRunCurator(api)) {
      const counts = await applyAutomaticTransitions(api)
      log.push(`curator: ${JSON.stringify(counts)}`)
    }
  })
  await step('updates', async () => {
    const last = Number(await getSetting(api, 'task.update_check_at')) || 0
    if (Date.now() - last < 12 * HOUR) return
    await setSetting(api, 'task.update_check_at', String(Date.now()))
    const app = await checkAppUpdate(api)
    log.push(`app: running ${app.current}, published ${app.latest}`)
    const models = await checkModelReleases(api)
    if (models.newModels.length) log.push(`new models: ${models.newModels.join(', ')}`)
    // Single-file install: fetch the newest Hermes build so the app can load it on launch.
    // (Unknown counts as a file install: versions before 1.6.0 did not record it.)
    if ((await installKind(api)) !== 'web') {
      const v = await downloadLatestBuild(api)
      if (v) {
        log.push(`Hermes ${v} downloaded`)
        await api.utils.scheduleNotification({ message: `Hermes ${v} ✓ — open Hermes to use it.`, timestamp: Date.now() + 3000 })
      }
    }
    const skills = await updateInstalledSkills(api)
    if (skills.updated.length) log.push(`skills updated from GitHub: ${skills.updated.join(', ')}`)
  })
  await setSetting(api, 'task.last_run', JSON.stringify({ at: Date.now(), source: codeSource, version: APP_VERSION }))
  await logActivity(api, 'task', log.join(' · ').slice(0, 500))
  return log.join('\n')
}

// Exposed for the loader in task.js.
;(globalThis as Record<string, unknown>).__hermesTaskCore = runTask
;(globalThis as Record<string, unknown>).__hermesTaskVersion = APP_VERSION
