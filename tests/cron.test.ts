import { afterEach, describe, expect, it, vi } from 'vitest'
import { migrate } from '../src/hermes/db.ts'
import { cronjobTool, dueJobs, getJob, listJobs, nextRun, parseSchedule } from '../src/hermes/cron.ts'
import { CRON_TOOLS, runCronJob, runDueCronJobs } from '../src/hermes/cronRunner.ts'
import { getSession } from '../src/hermes/sessions.ts'
import { skillManage } from '../src/hermes/skills.ts'
import { makeFakeApi, type Responder } from './fakeApi.ts'

const MIN = 60_000

async function setup(responder?: Responder) {
  const fake = await makeFakeApi(responder)
  await migrate(fake.api)
  return fake
}

async function create(api: Awaited<ReturnType<typeof setup>>['api'], args: Record<string, unknown>) {
  const r = (await cronjobTool(api, { action: 'create', ...args })) as { success: boolean; job: { job_id: string }; error?: string }
  expect(r.success, r.error).toBe(true)
  return r.job.job_id
}

async function makeDue(api: Awaited<ReturnType<typeof setup>>['api'], id: string) {
  await api.db.executeSql('UPDATE cron_jobs SET next_run_at = ? WHERE id = ?', [Date.now() - 1000, id])
}

afterEach(() => vi.useRealTimers())

describe('schedule parsing', () => {
  const now = new Date('2026-12-02T10:00:00').getTime() // a Wednesday

  it.each([
    ['in 30m', 'once'],
    ['in 2 hours', 'once'],
    ['en 30 minutos', 'once'],
    ['dentro de 1 hora', 'once'],
    ['30m', 'interval'],
    ['every 2h', 'interval'],
    ['every hour', 'interval'],
    ['cada 2 horas', 'interval'],
    ['cada hora', 'interval'],
    ['every day 9am', 'daily'],
    ['daily at 21:30', 'daily'],
    ['todos los días a las 9', 'daily'],
    ['cada día a las 7:15 pm', 'daily'],
    ['every morning', 'daily'],
    ['every weekday 8am', 'weekdays'],
    ['de lunes a viernes a las 8', 'weekdays'],
    ['every monday 9am', 'weekly'],
    ['cada lunes 9:00', 'weekly'],
    ['todos los viernes a las 18:00', 'weekly'],
    ['2026-12-24T09:00', 'once'],
    ['2026-12-24 09:00', 'once'],
  ])('%s → %s', (input, kind) => {
    expect(parseSchedule(input, now)?.kind).toBe(kind)
  })

  it('rejects nonsense', () => {
    expect(parseSchedule('whenever you like', now)).toBeNull()
    expect(parseSchedule('every 25:99', now)).toBeNull()
  })

  it('computes the right next run times', () => {
    expect(nextRun(parseSchedule('in 30m', now)!, now)).toBe(now + 30 * MIN)
    expect(nextRun(parseSchedule('every 2h', now)!, now)).toBe(now + 120 * MIN)
    const daily = new Date(nextRun(parseSchedule('every day 9am', now)!, now)!)
    expect([daily.getDate(), daily.getHours()]).toEqual([3, 9]) // 9am already passed today
    const later = new Date(nextRun(parseSchedule('daily at 21:30', now)!, now)!)
    expect([later.getDate(), later.getHours(), later.getMinutes()]).toEqual([2, 21, 30])
    const monday = new Date(nextRun(parseSchedule('cada lunes 9:00', now)!, now)!)
    expect([monday.getDay(), monday.getDate()]).toEqual([1, 7])
    const friday = new Date('2026-12-04T10:00:00').getTime()
    const weekday = new Date(nextRun(parseSchedule('every weekday 8am', friday)!, friday)!)
    expect([weekday.getDay(), weekday.getDate()]).toEqual([1, 7]) // skips the weekend
    expect(nextRun(parseSchedule('2020-01-01T09:00', now)!, now)).toBeNull()
  })
})

describe('cronjob_manage', () => {
  it('create schedules an exact-time notification and stores its id', async () => {
    const { api, notifications } = await setup()
    const id = await create(api, { prompt: 'Recuérdale beber agua', schedule: 'in 30m', name: 'Agua' })
    expect(notifications).toHaveLength(1)
    expect(notifications[0].message).toBe('⏰ Agua')
    expect((await getJob(api, id))?.notification_id).toBe('1')
  })

  it('rejects bad schedules and past times with a useful error', async () => {
    const { api } = await setup()
    expect(String((await cronjobTool(api, { action: 'create', prompt: 'x', schedule: 'whenever' })).error)).toContain('Could not understand')
    expect(String((await cronjobTool(api, { action: 'create', prompt: 'x', schedule: '2020-01-01T09:00' })).error)).toContain('in the past')
    expect(String((await cronjobTool(api, { action: 'create', schedule: 'in 5m' })).error)).toContain("needs 'prompt'")
  })

  it('update, pause, resume and remove keep the notification in sync', async () => {
    const { api, notifications, cancelled } = await setup()
    const id = await create(api, { prompt: 'x', schedule: 'in 30m' })
    const firstTime = (await getJob(api, id))!.next_run_at
    await cronjobTool(api, { action: 'update', job_id: id, schedule: 'every day 9am' })
    expect(cancelled).toEqual(['1'])
    expect(notifications).toHaveLength(2)
    await cronjobTool(api, { action: 'pause', job_id: id })
    expect(cancelled).toEqual(['1', '2'])
    expect((await getJob(api, id))?.paused).toBe(1)
    expect(await dueJobs(api, Date.now() + 7 * 24 * 60 * MIN)).toHaveLength(0) // paused jobs never run
    await cronjobTool(api, { action: 'resume', job_id: id })
    expect((await getJob(api, id))?.paused).toBe(0)
    expect(notifications).toHaveLength(3)
    await cronjobTool(api, { action: 'remove', job_id: id })
    expect(cancelled).toEqual(['1', '2', '3'])
    expect(await listJobs(api)).toHaveLength(0)
    expect(firstTime).toBeGreaterThan(Date.now())
  })

  it('resuming a one-shot keeps its original time', async () => {
    const { api } = await setup()
    const id = await create(api, { prompt: 'x', schedule: 'in 30m' })
    const at = (await getJob(api, id))!.next_run_at
    await cronjobTool(api, { action: 'pause', job_id: id })
    await cronjobTool(api, { action: 'resume', job_id: id })
    expect((await getJob(api, id))!.next_run_at).toBe(at)
  })

  it('run makes a job due now, list shows it, unknown ids are reported', async () => {
    const { api } = await setup()
    const id = await create(api, { prompt: 'x', schedule: 'every day 9am', name: 'Resumen' })
    await cronjobTool(api, { action: 'run', job_id: id })
    expect((await dueJobs(api)).map((j) => j.id)).toEqual([id])
    const list = (await cronjobTool(api, { action: 'list' })) as { jobs: { name: string }[] }
    expect(list.jobs[0].name).toBe('Resumen')
    expect((await cronjobTool(api, { action: 'pause', job_id: 'nope' })).success).toBe(false)
  })
})

describe('running cron jobs', () => {
  const reply: Responder = (messages) => {
    const last = messages.at(-1)
    return { content: last?.role === 'user' ? '¡Hora de beber agua! 💧' : 'ok' }
  }

  it('runs a due one-shot job: fresh session, notification with the reply, then done', async () => {
    const { api, notifications, requests } = await setup(reply)
    const id = await create(api, { prompt: 'Recuérdale beber agua', schedule: 'in 30m', name: 'Agua' })
    await makeDue(api, id)
    const [result] = await runDueCronJobs(api)
    expect(result.status).toBe('ok')
    expect(result.output).toBe('¡Hora de beber agua! 💧')
    const session = await getSession(api, result.sessionId!)
    expect(session?.source).toBe('cron')
    expect(session?.title).toBe('⏰ Agua')
    expect(String(session?.messages[0].content)).toContain('Recuérdale beber agua')
    expect(notifications.at(-1)?.message).toBe('Agua: ¡Hora de beber agua! 💧')
    const job = (await getJob(api, id))!
    expect([job.last_status, job.next_run_at, job.running_until, job.last_session_id]).toEqual(['ok', null, null, result.sessionId])
    // cron runs cannot create more cron jobs or install skills
    expect(requests[0].tools).not.toContain('cronjob_manage')
    expect(requests[0].tools).not.toContain('skills_install')
    expect(CRON_TOOLS).toContain('execute_code')
  })

  it('recurring jobs reschedule; repeat counts finish the job', async () => {
    const { api } = await setup(reply)
    const id = await create(api, { prompt: 'x', schedule: 'every 2h', repeat: 2 })
    await makeDue(api, id)
    await runDueCronJobs(api)
    let job = (await getJob(api, id))!
    expect(job.repeat_left).toBe(1)
    expect(job.next_run_at! - Date.now()).toBeGreaterThan(119 * MIN)
    await makeDue(api, id)
    await runDueCronJobs(api)
    job = (await getJob(api, id))!
    expect([job.repeat_left, job.next_run_at]).toEqual([0, null])
  })

  it('preloads the job skills into the prompt', async () => {
    const { api, requests } = await setup(reply)
    await skillManage(api, { operations: [{ action: 'create', name: 'agua', content: '---\nname: agua\ndescription: Use when reminding to drink water.\n---\n\nSay it with an emoji.\n' }] }, { origin: 'foreground' })
    const id = await create(api, { prompt: 'Recordatorio', schedule: 'in 5m', skills: ['agua'] })
    await makeDue(api, id)
    await runDueCronJobs(api)
    expect(String(requests[0].messages.at(-1)?.content)).toContain('Say it with an emoji.')
  })

  it('the lease stops the app and the background task from running a job twice', async () => {
    const { api } = await setup(reply)
    const id = await create(api, { prompt: 'x', schedule: 'in 5m' })
    await makeDue(api, id)
    const job = (await getJob(api, id))!
    const [a, b] = await Promise.all([runCronJob(api, job), runCronJob(api, job)])
    expect([a.status, b.status].sort()).toEqual(['ok', 'skipped'])
  })

  it('an interrupted run gives the job back, still due', async () => {
    const { api } = await setup(reply)
    const id = await create(api, { prompt: 'x', schedule: 'in 5m' })
    await makeDue(api, id)
    const controller = new AbortController()
    controller.abort()
    const result = await runCronJob(api, (await getJob(api, id))!, { signal: controller.signal })
    expect(result.status).toBe('interrupted')
    expect((await dueJobs(api)).map((j) => j.id)).toEqual([id])
  })

  it('a failing one-shot is retried 3 times, 15 minutes apart, then dropped', async () => {
    const { api } = await setup(() => {
      throw new Error('model not loaded')
    })
    const id = await create(api, { prompt: 'x', schedule: 'in 5m' })
    for (let attempt = 1; attempt <= 3; attempt++) {
      await makeDue(api, id)
      const [r] = await runDueCronJobs(api)
      expect(r.status).toBe('error')
      const job = (await getJob(api, id))!
      expect(job.fail_count).toBe(attempt)
      expect(job.next_run_at! - Date.now()).toBeGreaterThan(14 * MIN)
    }
    await makeDue(api, id)
    await runDueCronJobs(api)
    expect((await getJob(api, id))!.next_run_at).toBeNull()
  })

  it('migrations are safe to run on every launch', async () => {
    const { api } = await setup()
    await migrate(api)
    await migrate(api)
    expect(await listJobs(api)).toEqual([])
  })
})
