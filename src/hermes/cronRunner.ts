// Runs due cron jobs. Used by the app while it is open (src/ui/useHermes.ts) and by the
// background task (src/task/core.ts); a lease in the database stops both from running the
// same job. Like Hermes' cron runner, each job gets a fresh session with no chat context,
// its skills preloaded, and its final reply is delivered (phone notification + a saved
// conversation the user can open).
import { readFile, logActivity, type Api } from './db.ts'
import { loadSettings, runConversation } from './agent.ts'
import { claimJob, dueJobs, markRun, releaseJob, type CronJob } from './cron.ts'
import { MemoryStore } from './memory.ts'
import { createSession, saveSession, type ChatMsg } from './sessions.ts'
import { ALL_TOOLS } from './tools.ts'
import { AGENT_TOOLS } from './laylaAgent.ts'

/**
 * A cron run must not schedule more cron jobs or install skills from the internet unattended,
 * and it cannot use Layla agents (terminal, web_search): Layla asks the user to confirm each run.
 */
export const CRON_TOOLS = ALL_TOOLS.filter((t) => !['cronjob_manage', 'skills_install', ...AGENT_TOOLS].includes(t))

export interface CronRunResult {
  job: CronJob
  status: 'ok' | 'error' | 'interrupted' | 'skipped'
  output: string
  sessionId: number | null
}

export async function runCronJob(api: Api, job: CronJob, opts: { signal?: AbortSignal; notify?: boolean } = {}): Promise<CronRunResult> {
  if (!(await claimJob(api, job))) return { job, status: 'skipped', output: '', sessionId: null }
  const settings = await loadSettings(api)
  let sessionId: number | null = null
  try {
    const title = `⏰ ${job.name ?? job.prompt.slice(0, 50)}`
    const session = await createSession(api, 'cron', title)
    sessionId = session.id
    const skillText: string[] = []
    for (const name of job.skills) {
      const content = await readFile(api, `skills/${name}/SKILL.md`)
      if (content) skillText.push(`[Skill '${name}' loaded for this job]\n${content}`)
    }
    const user: ChatMsg = {
      role: 'user',
      summary: `⏰ ${job.prompt}`,
      content:
        `[Scheduled job "${job.name ?? job.id}" (${job.schedule}) — you are running unattended; nobody can answer ` +
        `questions. Do the task now; your final reply is delivered to the user as a notification, so make it the ` +
        `message they should read.]\n\n` +
        [...skillText, job.prompt].join('\n\n'),
    }
    session.messages.push(user)
    const result = await runConversation({
      api,
      memory: await new MemoryStore(api).load(),
      history: session.messages,
      state: session.state,
      sessionId: session.id,
      startedAt: session.created_at,
      toolNames: CRON_TOOLS,
      maxIterations: Math.min(settings.maxIterations, 8),
      countNudges: false,
      lite: settings.lite,
      signal: opts.signal,
    })
    if (opts.signal?.aborted) throw new DOMExceptionLike('aborted')
    session.messages.push(...result.added.filter((m) => m.content || m.tool_calls?.length || m.role === 'tool'))
    await saveSession(api, session)
    const output = result.finalText.trim() || '(no output)'
    await markRun(api, job, 'ok', output, session.id)
    await logActivity(api, 'cron_run', `${job.name ?? job.id}: ${output.slice(0, 140)}`)
    if (opts.notify !== false) {
      await api.utils.scheduleNotification({
        message: `${job.name ?? 'Hermes'}: ${output.slice(0, 180)}`,
        timestamp: Date.now() + 3000,
      })
    }
    return { job, status: 'ok', output, sessionId }
  } catch (error) {
    if (opts.signal?.aborted) {
      // Interrupted by the user: give the job back so it runs again soon.
      await releaseJob(api, job)
      return { job, status: 'interrupted', output: '', sessionId }
    }
    const message = error instanceof Error ? error.message : String(error)
    await markRun(api, job, 'error', message, sessionId)
    await logActivity(api, 'cron_run', `${job.name ?? job.id} failed: ${message.slice(0, 140)}`)
    return { job, status: 'error', output: message, sessionId }
  }
}

class DOMExceptionLike extends Error {}

/** Runs up to `max` due jobs one after another. */
export async function runDueCronJobs(api: Api, opts: { max?: number; signal?: AbortSignal; notify?: boolean } = {}) {
  const results: CronRunResult[] = []
  for (const job of (await dueJobs(api)).slice(0, opts.max ?? 3)) {
    if (opts.signal?.aborted) break
    results.push(await runCronJob(api, job, opts))
  }
  return results
}
