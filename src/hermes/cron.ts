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
  running_until: number | null
  fail_count: number
  last_session_id: number | null
  notification_id: string | null
}

const MIN = 60_000
const UNITS: Record<string, number> = {
  m: MIN, min: MIN, mins: MIN, minute: MIN, minutes: MIN, minuto: MIN, minutos: MIN,
  h: 60 * MIN, hr: 60 * MIN, hrs: 60 * MIN, hour: 60 * MIN, hours: 60 * MIN, hora: 60 * MIN, horas: 60 * MIN,
  d: 1440 * MIN, day: 1440 * MIN, days: 1440 * MIN, dia: 1440 * MIN, dias: 1440 * MIN,
  w: 10080 * MIN, week: 10080 * MIN, weeks: 10080 * MIN, semana: 10080 * MIN, semanas: 10080 * MIN,
}
const DAYS = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday']
const DIAS = ['domingo', 'lunes', 'martes', 'miercoles', 'jueves', 'viernes', 'sabado']
/** Leave a failed one-shot job due again after this long, up to MAX_RETRIES times. */
const RETRY_AFTER = 15 * MIN
const MAX_RETRIES = 3
/** How long a run may hold its lease before another runner may take the job over. */
export const LEASE_MS = 10 * MIN

export interface ParsedSchedule {
  kind: 'interval' | 'once' | 'weekly' | 'daily' | 'weekdays'
  everyMs?: number
  at?: number
  weekday?: number
  hour?: number
  minute?: number
}

function parseClock(text: string): { hour: number; minute: number } | null {
  const t = text.replace(/^(at|a\s+las|a\s+la|las)\s+/, '').trim()
  const m = /^(\d{1,2})(?:[:h.](\d{2}))?\s*(am|pm|a\.?\s?m\.?|p\.?\s?m\.?)?$/.exec(t)
  if (m) {
    let hour = Number(m[1])
    const minute = Number(m[2] ?? 0)
    const ampm = m[3]?.replace(/[.\s]/g, '')
    if (ampm === 'pm' && hour < 12) hour += 12
    if (ampm === 'am' && hour === 12) hour = 0
    if (hour > 23 || minute > 59) return null
    return { hour, minute }
  }
  if (/^(morning|mañana|manana)$/.test(t)) return { hour: 8, minute: 0 }
  if (/^(noon|mediodia|mediodía)$/.test(t)) return { hour: 12, minute: 0 }
  if (/^(evening|tarde)$/.test(t)) return { hour: 18, minute: 0 }
  if (/^(night|noche)$/.test(t)) return { hour: 21, minute: 0 }
  return null
}

const unaccent = (s: string) => s.normalize('NFKD').replace(/[̀-ͯ]/g, '')

/**
 * Schedule forms (English as Hermes documents them, plus the Spanish a model may echo):
 * '30m', 'every 2h', 'every hour', 'in 30m', 'every day 9am', 'daily at 21:30',
 * 'every weekday 8am', 'every monday 9am', 'every morning', an ISO time;
 * 'cada 2 horas', 'en 30 minutos', 'todos los dias a las 9', 'cada lunes 9:00'.
 */
export function parseSchedule(input: string, now = Date.now()): ParsedSchedule | null {
  const raw = input.trim()
  const s = unaccent(raw.toLowerCase()).replace(/\s+/g, ' ')
  let m = /^(?:in|en|dentro de) (\d+(?:[.,]\d+)?) ?([a-z]+)$/.exec(s)
  if (m && UNITS[m[2]]) return { kind: 'once', at: now + Number(m[1].replace(',', '.')) * UNITS[m[2]] }
  m = /^(?:every |cada )?(\d+(?:[.,]\d+)?) ?([a-z]+)$/.exec(s)
  if (m && UNITS[m[2]]) return { kind: 'interval', everyMs: Math.max(MIN, Number(m[1].replace(',', '.')) * UNITS[m[2]]) }
  m = /^(?:every|cada) (minute|minuto|hour|hora|day|dia|week|semana)$/.exec(s)
  if (m) return { kind: 'interval', everyMs: UNITS[m[1]] }
  m = /^(?:every day|daily|everyday|cada dia|todos los dias|diario|diariamente)(?: at| a las| a la)? (.+)$/.exec(s)
  if (m) {
    const clock = parseClock(m[1])
    if (clock) return { kind: 'daily', ...clock }
  }
  m = /^(?:every|cada) (morning|evening|night|manana|tarde|noche)$/.exec(s)
  if (m) return { kind: 'daily', ...parseClock(m[1])! }
  m = /^(?:every weekday|weekdays|on weekdays|cada dia laborable|dias laborables|entre semana|de lunes a viernes)(?: at| a las| a la)? (.+)$/.exec(s)
  if (m) {
    const clock = parseClock(m[1])
    if (clock) return { kind: 'weekdays', ...clock }
  }
  m = /^(?:every|cada|todos los|todas los) ([a-z]+?)s?(?: at| a las| a la)? (.+)$/.exec(s)
  if (m) {
    // The lazy match drops a final "s" (mondays → monday), which also cuts "lunes" to "lune".
    const candidates = [m[1], `${m[1]}s`]
    const day = candidates.map((c) => (DAYS.includes(c) ? DAYS.indexOf(c) : DIAS.indexOf(c))).find((d) => d >= 0) ?? -1
    const clock = parseClock(m[2])
    if (day >= 0 && clock) return { kind: 'weekly', weekday: day, ...clock }
  }
  const at = Date.parse(raw.replace(/^(\d{4}-\d{2}-\d{2}) (\d)/, '$1T$2'))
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
    case 'weekly':
    case 'weekdays': {
      const d = new Date(after)
      d.setSeconds(0, 0)
      d.setHours(parsed.hour!, parsed.minute!)
      const ok = () =>
        parsed.kind === 'daily' ||
        (parsed.kind === 'weekly' ? d.getDay() === parsed.weekday : d.getDay() >= 1 && d.getDay() <= 5)
      while (d.getTime() <= after || !ok()) d.setDate(d.getDate() + 1)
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
  return { ...(row as unknown as CronJob), skills, fail_count: Number(row.fail_count ?? 0) }
}

export async function listJobs(api: Api): Promise<CronJob[]> {
  return (await sql(api, 'SELECT * FROM cron_jobs ORDER BY created_at')).map(parseRow)
}

export async function getJob(api: Api, id: string): Promise<CronJob | null> {
  const rows = await sql(api, 'SELECT * FROM cron_jobs WHERE id = ?', [id])
  return rows[0] ? parseRow(rows[0]) : null
}

/** Due, not paused, and not being run by someone else right now. */
export async function dueJobs(api: Api, now = Date.now()): Promise<CronJob[]> {
  const rows = await sql(
    api,
    `SELECT * FROM cron_jobs WHERE paused = 0 AND next_run_at IS NOT NULL AND next_run_at <= ?
     AND (running_until IS NULL OR running_until < ?) ORDER BY next_run_at`,
    [now, now],
  )
  return rows.map(parseRow)
}

/** Takes a lease on a due job so the app and the background task never run it twice. */
export async function claimJob(api: Api, job: CronJob, now = Date.now()): Promise<boolean> {
  const result = await exec(
    api,
    `UPDATE cron_jobs SET running_until = ? WHERE id = ? AND paused = 0 AND next_run_at IS NOT NULL
     AND next_run_at <= ? AND (running_until IS NULL OR running_until < ?)`,
    [now + LEASE_MS, job.id, now, now],
  )
  return result.rowsAffected === 1
}

/** Gives a job back untouched (the run was interrupted, e.g. the user started typing). */
export async function releaseJob(api: Api, job: CronJob) {
  await exec(api, 'UPDATE cron_jobs SET running_until = NULL WHERE id = ?', [job.id])
}

async function cancelNotification(api: Api, job: Pick<CronJob, 'id' | 'notification_id'>) {
  if (!job.notification_id) return
  try {
    await api.utils.cancelScheduledNotification(job.notification_id)
  } catch {
    // Already delivered or gone.
  }
  await exec(api, 'UPDATE cron_jobs SET notification_id = NULL WHERE id = ?', [job.id])
}

/** A phone notification at the job's exact time, so it is on time even while Layla is closed. */
async function notifyAt(api: Api, job: CronJob) {
  await cancelNotification(api, job)
  if (job.paused || !job.next_run_at || job.next_run_at <= Date.now() + 5000) return
  try {
    const scheduled = await api.utils.scheduleNotification({
      message: `⏰ ${job.name || job.prompt.slice(0, 80)}`,
      timestamp: job.next_run_at,
    })
    await exec(api, 'UPDATE cron_jobs SET notification_id = ? WHERE id = ?', [scheduled.id, job.id])
  } catch (error) {
    console.warn('Could not schedule the cron notification:', error)
  }
}

/** Records a finished run, releases the lease and schedules the next run. */
export async function markRun(api: Api, job: CronJob, status: 'ok' | 'error', output: string, sessionId: number | null = null) {
  const parsed = parseSchedule(job.schedule)
  const now = Date.now()
  let repeatLeft = job.repeat_left
  let failCount = job.fail_count ?? 0
  let next: number | null
  if (status === 'error' && parsed?.kind === 'once' && failCount < MAX_RETRIES) {
    // A one-shot job that failed is not lost: try again a little later.
    failCount += 1
    next = now + RETRY_AFTER
  } else {
    if (status === 'ok') failCount = 0
    if (repeatLeft !== null) repeatLeft -= 1
    next = parsed && parsed.kind !== 'once' && (repeatLeft === null || repeatLeft > 0) ? nextRun(parsed, now) : null
  }
  await exec(
    api,
    `UPDATE cron_jobs SET last_run_at = ?, last_status = ?, last_output = ?, next_run_at = ?, repeat_left = ?,
     fail_count = ?, running_until = NULL, last_session_id = COALESCE(?, last_session_id) WHERE id = ?`,
    [now, status, output.slice(0, 4000), next, repeatLeft, failCount, sessionId, job.id],
  )
  await notifyAt(api, { ...job, next_run_at: next, paused: 0 })
}

export async function removeJob(api: Api, id: string) {
  const job = await getJob(api, id)
  if (job) await cancelNotification(api, job)
  await exec(api, 'DELETE FROM cron_jobs WHERE id = ?', [id])
}

export const CRONJOB_SCHEMA = {
  name: 'cronjob_manage',
  description:
    "Schedule recurring or one-off agent tasks (cron jobs): create, list, update, pause, resume, remove, run. action='create' schedules a job from a prompt and/or skills; 'list' inspects jobs; 'update'/'pause'/'resume'/'remove'/'run' manage one by job_id (always list first — never guess job IDs); 'run' makes a job due now.\n\n" +
    "Jobs run in a fresh session with no current-chat context, so prompts must be self-contained, and the agent's FINAL RESPONSE is what gets delivered (as a phone notification and a saved conversation) — cron runs are autonomous and cannot ask questions. A notification also fires at the exact time. For a plain reminder, make the prompt say what to tell the user. Prefer updating an existing job over creating near-duplicates.",
  parameters: {
    type: 'object',
    properties: {
      action: { type: 'string', description: 'One of: create, list, update, pause, resume, remove, run.' },
      job_id: { type: 'string', description: 'Required for update/pause/resume/remove/run.' },
      prompt: { type: 'string', description: 'For create/update: the full self-contained prompt.' },
      schedule: {
        type: 'string',
        description:
          "REQUIRED for create. Forms: recurring interval — '30m', 'every 2h', 'every hour'; one-shot — 'in 30m', 'in 2h' (use this for 'remind me in N minutes'; do NOT hand-compute a timestamp); day/time — 'every day 9am', 'daily at 21:30', 'every weekday 8am', 'every monday 9am'; or an ISO local time '2026-12-24T09:00'.",
      },
      name: { type: 'string', description: 'Optional human-friendly name' },
      repeat: { type: 'integer', description: 'Optional repeat count. Omit for defaults (once for one-shot, forever for recurring).' },
      skills: { type: 'array', items: { type: 'string' }, description: 'Optional skill names loaded before the prompt.' },
    },
    required: ['action'],
  },
}

function localTime(ms: number | null) {
  if (!ms) return null
  const d = new Date(ms)
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`
}

export async function cronjobTool(api: Api, args: Record<string, unknown>) {
  const action = String(args.action ?? '').toLowerCase()
  const jobId = args.job_id ? String(args.job_id) : null
  const describe = (j: CronJob) => ({
    job_id: j.id,
    name: j.name,
    schedule: j.schedule,
    prompt: j.prompt.slice(0, 200),
    paused: !!j.paused,
    next_run: localTime(j.next_run_at),
    last_run: localTime(j.last_run_at),
    last_status: j.last_status,
    ...(j.repeat_left !== null ? { runs_left: j.repeat_left } : {}),
  })

  switch (action) {
    case 'list':
      return { success: true, now: localTime(Date.now()), jobs: (await listJobs(api)).map(describe) }
    case 'create': {
      const prompt = String(args.prompt ?? '').trim()
      const schedule = String(args.schedule ?? '').trim()
      if (!prompt || !schedule) return { success: false, error: "action=create needs 'prompt' and 'schedule'." }
      const parsed = parseSchedule(schedule)
      if (!parsed)
        return { success: false, error: `Could not understand schedule '${schedule}'. Use one of the forms in the schedule description, e.g. 'in 30m', 'every day 9am'.` }
      const next = nextRun(parsed)
      if (!next) return { success: false, error: `That time (${schedule}) is in the past. Now is ${localTime(Date.now())}.` }
      const id = Math.random().toString(36).slice(2, 10)
      const repeat = args.repeat !== undefined && args.repeat !== null ? Math.max(1, Number(args.repeat) || 1) : null
      const skills = Array.isArray(args.skills) ? args.skills.map(String) : []
      const name = args.name ? String(args.name) : null
      await exec(
        api,
        `INSERT INTO cron_jobs (id, name, prompt, skills, schedule, next_run_at, repeat_left, paused, created_at, fail_count)
         VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?, 0)`,
        [id, name, prompt, JSON.stringify(skills), schedule, next, repeat, Date.now()],
      )
      const job = (await getJob(api, id))!
      await notifyAt(api, job)
      await logActivity(api, 'cron_created', `${name ?? id}: ${schedule}`)
      return { success: true, message: 'Job scheduled.', job: describe(job) }
    }
    case 'update': {
      const job = jobId ? await getJob(api, jobId) : null
      if (!job) return { success: false, error: `No job '${jobId}'. Use action='list' first.` }
      const schedule = args.schedule ? String(args.schedule) : job.schedule
      const parsed = parseSchedule(schedule)
      if (!parsed) return { success: false, error: `Could not understand schedule '${schedule}'.` }
      const next = args.schedule ? nextRun(parsed) : job.next_run_at
      if (args.schedule && !next) return { success: false, error: `That time (${schedule}) is in the past.` }
      await exec(api, 'UPDATE cron_jobs SET name = ?, prompt = ?, schedule = ?, skills = ?, next_run_at = ?, repeat_left = ? WHERE id = ?', [
        args.name !== undefined ? String(args.name) : job.name,
        args.prompt !== undefined ? String(args.prompt) : job.prompt,
        schedule,
        JSON.stringify(Array.isArray(args.skills) ? args.skills.map(String) : job.skills),
        next,
        args.repeat !== undefined && args.repeat !== null ? Math.max(1, Number(args.repeat) || 1) : job.repeat_left,
        job.id,
      ])
      const updated = (await getJob(api, job.id))!
      await notifyAt(api, updated)
      return { success: true, message: 'Job updated.', job: describe(updated) }
    }
    case 'pause':
    case 'resume':
    case 'remove':
    case 'run': {
      const job = jobId ? await getJob(api, jobId) : null
      if (!job) return { success: false, error: `No job '${jobId}'. Use action='list' first.` }
      if (action === 'remove') {
        await removeJob(api, job.id)
        return { success: true, message: 'Job removed.' }
      }
      if (action === 'run') {
        await exec(api, 'UPDATE cron_jobs SET next_run_at = ?, paused = 0, fail_count = 0 WHERE id = ?', [Date.now(), job.id])
        return { success: true, message: 'Job is due now; Hermes runs it as soon as it is free (or the background task does).' }
      }
      if (action === 'pause') {
        await exec(api, 'UPDATE cron_jobs SET paused = 1 WHERE id = ?', [job.id])
        await cancelNotification(api, job)
        return { success: true, message: 'Job paused.' }
      }
      // resume: a one-shot keeps its time (or runs now if that passed); recurring jobs restart from now.
      const parsed = parseSchedule(job.schedule)
      const next =
        parsed?.kind === 'once' ? Math.max(job.next_run_at ?? Date.now(), Date.now()) : parsed ? nextRun(parsed) : job.next_run_at
      await exec(api, 'UPDATE cron_jobs SET paused = 0, next_run_at = ? WHERE id = ?', [next, job.id])
      const resumed = (await getJob(api, job.id))!
      await notifyAt(api, resumed)
      return { success: true, message: 'Job resumed.', job: describe(resumed) }
    }
    default:
      return { success: false, error: `Unknown action '${action}'. Use: create, list, update, pause, resume, remove, run.` }
  }
}
