// Port of tools/cronjob_tools.py (cronjob_manage) from Hermes Agent
// (MIT, Copyright (c) 2025 Nous Research).
// Jobs are stored in the mini-app database and run by the Layla background task
// (task.js) when they are due; the result is saved as a session and shown as a phone
// notification. Layla decides how often the background task wakes, so a job can run
// some minutes after its time; a notification is also scheduled for the exact time.
import { exec, logActivity, sql, type Api } from './db.ts'

export interface CronJob {
  id: string
  name: string | null
  prompt: string
  skills: string[]
  schedule: string
  next_run_at: number | null
  repeat_left: number | null
  paused: number
  last_run_at: number | null
  last_status: string | null
  last_output: string | null
  created_at: number
}

const MIN = 60_000
const UNITS: Record<string, number> = { m: MIN, min: MIN, minute: MIN, minutes: MIN, h: 60 * MIN, hour: 60 * MIN, hours: 60 * MIN, d: 1440 * MIN, day: 1440 * MIN, days: 1440 * MIN }
const DAYS = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday']

export interface ParsedSchedule {
  kind: 'interval' | 'once' | 'weekly' | 'daily'
  everyMs?: number
  at?: number
  weekday?: number
  hour?: number
  minute?: number
}

function parseClock(text: string): { hour: number; minute: number } | null {
  const m = /(\d{1,2})(?::(\d{2}))?\s*(am|pm)?/i.exec(text)
  if (!m) return null
  let hour = Number(m[1])
  const minute = Number(m[2] ?? 0)
  const ampm = m[3]?.toLowerCase()
  if (ampm === 'pm' && hour < 12) hour += 12
  if (ampm === 'am' && hour === 12) hour = 0
  if (hour > 23 || minute > 59) return null
  return { hour, minute }
}

/** '30m', 'every 2h', 'every hour', 'in 30m', 'every day 9am', 'every monday 9am', ISO time. */
export function parseSchedule(input: string, now = Date.now()): ParsedSchedule | null {
  const s = input.trim().toLowerCase()
  let m = /^in\s+(\d+(?:\.\d+)?)\s*([a-z]+)$/.exec(s)
  if (m && UNITS[m[2]]) return { kind: 'once', at: now + Number(m[1]) * UNITS[m[2]] }
  m = /^(?:every\s+)?(\d+(?:\.\d+)?)\s*([a-z]+)$/.exec(s)
  if (m && UNITS[m[2]]) return { kind: 'interval', everyMs: Math.max(MIN, Number(m[1]) * UNITS[m[2]]) }
  m = /^every\s+(minute|hour|day)$/.exec(s)
  if (m) return { kind: 'interval', everyMs: UNITS[m[1]] }
  m = /^(?:every\s+day|daily)(?:\s+at)?\s+(.+)$/.exec(s)
  if (m) {
    const clock = parseClock(m[1])
    if (clock) return { kind: 'daily', ...clock }
  }
  m = /^every\s+([a-z]+?)s?(?:\s+at)?\s+(.+)$/.exec(s)
  if (m && DAYS.includes(m[1])) {
    const clock = parseClock(m[2])
    if (clock) return { kind: 'weekly', weekday: DAYS.indexOf(m[1]), ...clock }
  }
  const at = Date.parse(input.trim())
  if (!Number.isNaN(at)) return { kind: 'once', at }
  return null
}

export function nextRun(parsed: ParsedSchedule, after = Date.now()): number | null {
  switch (parsed.kind) {
    case 'once':
      return parsed.at! > after - MIN ? parsed.at! : null
    case 'interval':
      return after + parsed.everyMs!
    case 'daily':
    case 'weekly': {
      const d = new Date(after)
      d.setSeconds(0, 0)
      d.setHours(parsed.hour!, parsed.minute!)
      while (d.getTime() <= after || (parsed.kind === 'weekly' && d.getDay() !== parsed.weekday)) {
        d.setDate(d.getDate() + 1)
      }
      return d.getTime()
    }
  }
}

function parseRow(row: Record<string, unknown>): CronJob {
  const skills = (() => {
    try {
      return JSON.parse(String(row.skills ?? '[]')) as string[]
    } catch {
      return []
    }
  })()
  return { ...(row as unknown as CronJob), skills }
}

export async function listJobs(api: Api): Promise<CronJob[]> {
  return (await sql(api, 'SELECT * FROM cron_jobs ORDER BY created_at')).map(parseRow)
}

export async function dueJobs(api: Api, now = Date.now()): Promise<CronJob[]> {
  const rows = await sql(
    api,
    'SELECT * FROM cron_jobs WHERE paused = 0 AND next_run_at IS NOT NULL AND next_run_at <= ? ORDER BY next_run_at',
    [now],
  )
  return rows.map(parseRow)
}

async function notifyAt(api: Api, job: CronJob) {
  if (!job.next_run_at || job.next_run_at <= Date.now() + 5000) return
  try {
    await api.utils.scheduleNotification({
      message: `⏰ ${job.name || job.prompt.slice(0, 80)}`,
      timestamp: job.next_run_at,
    })
  } catch (error) {
    console.warn('Could not schedule the cron notification:', error)
  }
}

/** Records a finished run and schedules the next one. */
export async function markRun(api: Api, job: CronJob, status: 'ok' | 'error', output: string) {
  const parsed = parseSchedule(job.schedule)
  const now = Date.now()
  let repeatLeft = job.repeat_left
  if (repeatLeft !== null) repeatLeft -= 1
  const next =
    parsed && parsed.kind !== 'once' && (repeatLeft === null || repeatLeft > 0) ? nextRun(parsed, now) : null
  await exec(
    api,
    'UPDATE cron_jobs SET last_run_at = ?, last_status = ?, last_output = ?, next_run_at = ?, repeat_left = ? WHERE id = ?',
    [now, status, output.slice(0, 4000), next, repeatLeft, job.id],
  )
  await notifyAt(api, { ...job, next_run_at: next })
}

export const CRONJOB_SCHEMA = {
  name: 'cronjob_manage',
  description:
    "Schedule recurring or one-off agent tasks (cron jobs): create, list, update, pause, resume, remove, run. action='create' schedules a job from a prompt and/or skills; 'list' inspects jobs; 'update'/'pause'/'resume'/'remove'/'run' manage one by job_id (always list first — never guess job IDs); 'run' makes a job due now.\n\n" +
    'Jobs run in a fresh session with no current-chat context, so prompts must be self-contained, and the agent\'s FINAL RESPONSE is what gets delivered (as a phone notification and a saved session) — cron runs are autonomous and cannot ask questions. Prefer updating an existing job over creating near-duplicates.',
  parameters: {
    type: 'object',
    properties: {
      action: { type: 'string', description: 'One of: create, list, update, pause, resume, remove, run.' },
      job_id: { type: 'string', description: 'Required for update/pause/resume/remove/run.' },
      prompt: { type: 'string', description: 'For create/update: the full self-contained prompt.' },
      schedule: {
        type: 'string',
        description:
          "REQUIRED for create. Forms: recurring interval — '30m', 'every 2h', 'every hour'; one-shot — 'in 30m', 'in 2h' (use this for 'remind me in N minutes'; do NOT hand-compute a timestamp); day/time — 'every day 9am', 'every monday 9am'; or an ISO timestamp.",
      },
      name: { type: 'string', description: 'Optional human-friendly name' },
      repeat: { type: 'integer', description: 'Optional repeat count. Omit for defaults (once for one-shot, forever for recurring).' },
      skills: { type: 'array', items: { type: 'string' }, description: 'Optional skill names loaded before the prompt.' },
    },
    required: ['action'],
  },
}

export async function cronjobTool(api: Api, args: Record<string, unknown>) {
  const action = String(args.action ?? '')
  const jobId = args.job_id ? String(args.job_id) : null
  const find = async () => (jobId ? (await listJobs(api)).find((j) => j.id === jobId) ?? null : null)
  const describe = (j: CronJob) => ({
    job_id: j.id,
    name: j.name,
    schedule: j.schedule,
    prompt: j.prompt.slice(0, 200),
    paused: !!j.paused,
    next_run: j.next_run_at ? new Date(j.next_run_at).toString() : null,
    last_status: j.last_status,
  })

  switch (action) {
    case 'list':
      return { success: true, jobs: (await listJobs(api)).map(describe) }
    case 'create': {
      const prompt = String(args.prompt ?? '').trim()
      const schedule = String(args.schedule ?? '').trim()
      if (!prompt || !schedule) return { success: false, error: "action=create needs 'prompt' and 'schedule'." }
      const parsed = parseSchedule(schedule)
      if (!parsed) return { success: false, error: `Could not understand schedule '${schedule}'. See the schedule forms in the tool description.` }
      const next = nextRun(parsed)
      if (!next) return { success: false, error: 'That time is in the past.' }
      const id = Math.random().toString(36).slice(2, 10)
      const repeat = args.repeat !== undefined ? Math.max(1, Number(args.repeat)) : null
      const skills = Array.isArray(args.skills) ? args.skills.map(String) : []
      const name = args.name ? String(args.name) : null
      await exec(
        api,
        `INSERT INTO cron_jobs (id, name, prompt, skills, schedule, next_run_at, repeat_left, paused, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?)`,
        [id, name, prompt, JSON.stringify(skills), schedule, next, repeat, Date.now()],
      )
      const job = (await listJobs(api)).find((j) => j.id === id)!
      await notifyAt(api, job)
      await logActivity(api, 'cron_created', `${name ?? id}: ${schedule}`)
      return { success: true, message: 'Job scheduled.', job: describe(job) }
    }
    case 'update': {
      const job = await find()
      if (!job) return { success: false, error: `No job '${jobId}'. Use action='list' first.` }
      const schedule = args.schedule ? String(args.schedule) : job.schedule
      const parsed = parseSchedule(schedule)
      if (!parsed) return { success: false, error: `Could not understand schedule '${schedule}'.` }
      await exec(api, 'UPDATE cron_jobs SET name = ?, prompt = ?, schedule = ?, skills = ?, next_run_at = ? WHERE id = ?', [
        args.name !== undefined ? String(args.name) : job.name,
        args.prompt !== undefined ? String(args.prompt) : job.prompt,
        schedule,
        JSON.stringify(Array.isArray(args.skills) ? args.skills.map(String) : job.skills),
        args.schedule ? nextRun(parsed) : job.next_run_at,
        job.id,
      ])
      return { success: true, message: 'Job updated.' }
    }
    case 'pause':
    case 'resume':
    case 'remove':
    case 'run': {
      const job = await find()
      if (!job) return { success: false, error: `No job '${jobId}'. Use action='list' first.` }
      if (action === 'remove') await exec(api, 'DELETE FROM cron_jobs WHERE id = ?', [job.id])
      else if (action === 'run') await exec(api, 'UPDATE cron_jobs SET next_run_at = ? WHERE id = ?', [Date.now(), job.id])
      else {
        const parsed = parseSchedule(job.schedule)
        await exec(api, 'UPDATE cron_jobs SET paused = ?, next_run_at = ? WHERE id = ?', [
          action === 'pause' ? 1 : 0,
          action === 'resume' && parsed ? nextRun(parsed) : job.next_run_at,
          job.id,
        ])
      }
      return {
        success: true,
        message:
          action === 'run'
            ? 'Job marked due; the background task runs it on its next wake-up.'
            : `Job ${action === 'remove' ? 'removed' : action + 'd'}.`,
      }
    }
    default:
      return { success: false, error: `Unknown action '${action}'. Use: create, list, update, pause, resume, remove, run.` }
  }
}
