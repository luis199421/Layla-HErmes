// The background task (Layla's Task Manager runs it periodically). Built as a plain
// script: task.js = this bundle + a small loader that first tries the newest copy of this
// code from GitHub Pages (see scripts/package.mjs).
//
// Each run: fire due cron jobs, finish reviews the app could not run, run the curator when
// due, and check for updates.
import { migrate, getSetting, logActivity, readFile, setSetting, type Api } from '../hermes/db.ts'
import { loadSettings, runConversation } from '../hermes/agent.ts'
import { dueJobs, markRun } from '../hermes/cron.ts'
import { applyAutomaticTransitions, shouldRunCurator } from '../hermes/curator.ts'
import { MemoryStore } from '../hermes/memory.ts'
import { runBackgroundReview } from '../hermes/review.ts'
import { createSession, listSessions, saveSession, type ChatMsg } from '../hermes/sessions.ts'
import { APP_VERSION, checkAppUpdate, checkModelReleases } from '../hermes/updates.ts'
import { updateInstalledSkills } from '../hermes/hub.ts'

const HOUR = 3_600_000

async function runCronJobs(api: Api, log: string[]) {
  const jobs = await dueJobs(api)
  const settings = await loadSettings(api)
  for (const job of jobs.slice(0, 3)) {
    try {
      const session = await createSession(api, 'cron', `⏰ ${job.name ?? job.prompt.slice(0, 50)}`)
      const memory = await new MemoryStore(api).load()
      const skillText: string[] = []
      for (const name of job.skills) {
        const content = await readFile(api, `skills/${name}/SKILL.md`)
        if (content) skillText.push(`[Skill '${name}' loaded for this job]\n${content}`)
      }
      const user: ChatMsg = {
        role: 'user',
        content:
          `[Scheduled job "${job.name ?? job.id}" — you are running unattended; nobody can answer questions. ` +
          `Your final reply is delivered to the user as-is.]\n\n` +
          [...skillText, job.prompt].join('\n\n'),
      }
      session.messages.push(user)
      const result = await runConversation({
        api,
        memory,
        history: session.messages,
        state: session.state,
        sessionId: session.id,
        startedAt: session.created_at,
        maxIterations: Math.min(settings.maxIterations, 8),
        countNudges: false,
      })
      session.messages.push(...result.added)
      await saveSession(api, session)
      const output = result.finalText.trim() || '(no output)'
      await markRun(api, job, 'ok', output)
      await api.utils.scheduleNotification({
        message: `${job.name ?? 'Hermes'}: ${output.slice(0, 180)}`,
        timestamp: Date.now() + 3000,
      })
      log.push(`cron ${job.id}: ok`)
    } catch (error) {
      await markRun(api, job, 'error', String(error))
      log.push(`cron ${job.id}: ${String(error)}`)
    }
  }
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
  const step = async (name: string, fn: () => Promise<unknown>) => {
    try {
      await fn()
    } catch (error) {
      console.warn(`${name} failed:`, error)
      log.push(`${name} failed: ${error instanceof Error ? error.message : String(error)}`)
    }
  }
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
