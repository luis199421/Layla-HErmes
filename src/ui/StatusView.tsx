import { useCallback, useEffect, useState } from 'react'
import { exec, getSetting, recentActivity, setSetting, type Activity, type Api } from '../hermes/db.ts'
import { DEFAULTS } from '../hermes/agent.ts'
import { listJobs, type CronJob } from '../hermes/cron.ts'
import { prompt, UPSTREAM_COMMIT } from '../hermes/prompts.ts'
import { APP_VERSION, SITE_URL, checkAppUpdate, checkModelReleases } from '../hermes/updates.ts'

const ACTIVITY_ICON: Record<string, string> = {
  review: '💾',
  skill_created: '✨',
  skill_improved: '⬆️',
  skill_archived: '🗄️',
  skill_deleted: '🗑',
  curator: '🧹',
  cron_created: '⏰',
  update: '🔄',
  model: '🤖',
  task: '🌙',
}

export function StatusView({ api, appVersion, toolsOk }: { api: Api; appVersion: string | null; toolsOk: boolean }) {
  const [activity, setActivity] = useState<Activity[]>([])
  const [jobs, setJobs] = useState<CronJob[]>([])
  const [latest, setLatest] = useState<string | null>(null)
  const [taskRun, setTaskRun] = useState<{ at: number; source: string; version: string } | null>(null)
  const [checking, setChecking] = useState(false)
  const [message, setMessage] = useState<string | null>(null)
  const [soul, setSoul] = useState('')
  const [memInterval, setMemInterval] = useState(String(DEFAULTS.memoryNudgeInterval))
  const [skillInterval, setSkillInterval] = useState(String(DEFAULTS.skillNudgeInterval))
  const isAutoUpdate = typeof location !== 'undefined' && location.href.startsWith(SITE_URL)

  const load = useCallback(async () => {
    setActivity(await recentActivity(api))
    setJobs(await listJobs(api))
    const l = await getSetting(api, 'update.latest')
    setLatest(l ? JSON.parse(l).version : null)
    const t = await getSetting(api, 'task.last_run')
    setTaskRun(t ? JSON.parse(t) : null)
    setSoul((await getSetting(api, 'soul')) ?? '')
    setMemInterval((await getSetting(api, 'memory.nudge_interval')) ?? String(DEFAULTS.memoryNudgeInterval))
    setSkillInterval((await getSetting(api, 'skills.creation_nudge_interval')) ?? String(DEFAULTS.skillNudgeInterval))
  }, [api])
  useEffect(() => {
    // load() is async: its setState calls happen after awaits, not synchronously in the effect.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    void load()
  }, [load])

  const checkNow = async () => {
    setChecking(true)
    setMessage(null)
    try {
      const app = await checkAppUpdate(api, { notifyUser: false })
      const models = await checkModelReleases(api, { notifyUser: false })
      setMessage(
        (app.newer ? `Hay una versión nueva: ${app.latest}.` : `Estás al día (${app.current}).`) +
          (models.newModels.length ? ` Modelos nuevos: ${models.newModels.join(', ')}.` : ` Último modelo Hermes: ${models.latest[0] ?? '—'}.`),
      )
      void load()
    } catch (error) {
      setMessage(`No se pudo comprobar: ${error instanceof Error ? error.message : String(error)}`)
    } finally {
      setChecking(false)
    }
  }

  return (
    <div className="panel">
      <section className="card">
        <b>Versión</b>
        <div className="kv">
          <span>Hermes (este port)</span>
          <span>{APP_VERSION}{latest && latest !== APP_VERSION ? ` → ${latest} disponible` : ''}</span>
          <span>Prompts de Hermes Agent</span>
          <span>{UPSTREAM_COMMIT ? <code>{UPSTREAM_COMMIT.slice(0, 7)}</code> : 'copia integrada'}</span>
          <span>Layla</span>
          <span>{appVersion ?? '—'} {toolsOk ? '✓ herramientas' : '✗ sin herramientas'}</span>
          <span>Actualización</span>
          <span>{isAutoUpdate ? 'automática (se carga de GitHub)' : 'manual (copia sin conexión)'}</span>
          <span>Tarea en 2º plano</span>
          <span>
            {taskRun ? `${new Date(taskRun.at).toLocaleString()} (${taskRun.source === 'remote' ? 'código actualizado' : 'código incluido'})` : 'aún no se ha ejecutado'}
          </span>
        </div>
        <button className="primary" onClick={checkNow} disabled={checking}>
          {checking ? 'Comprobando…' : 'Buscar actualizaciones'}
        </button>
        {message && <p className="muted">{message}</p>}
      </section>

      <section className="card">
        <b>Tareas programadas (cron)</b>
        {jobs.length === 0 && <p className="muted">Pídele a Hermes “recuérdame…” o “cada mañana…” para crear una.</p>}
        {jobs.map((j) => (
          <div key={j.id} className="history-row">
            <div>
              <b>{j.name ?? j.prompt.slice(0, 40)}</b> <small className="muted">{j.schedule}</small>
              <br />
              <small className="muted">
                {j.paused ? 'pausada' : j.next_run_at ? `próxima: ${new Date(j.next_run_at).toLocaleString()}` : 'terminada'}
                {j.last_status ? ` · última: ${j.last_status}` : ''}
              </small>
            </div>
            <button
              className="ghost small"
              aria-label="Borrar tarea"
              onClick={async () => {
                await exec(api, 'DELETE FROM cron_jobs WHERE id = ?', [j.id])
                void load()
              }}
            >
              🗑
            </button>
          </div>
        ))}
      </section>

      <section className="card">
        <b>Personalidad (SOUL.md)</b>
        <small className="muted">Vacío = la de Hermes Agent original.</small>
        <textarea className="editor short" value={soul} placeholder={prompt('DEFAULT_AGENT_IDENTITY')} onChange={(e) => setSoul(e.target.value)} />
        <div className="kv">
          <span>Revisar memoria cada</span>
          <span>
            <input className="num" value={memInterval} onChange={(e) => setMemInterval(e.target.value)} inputMode="numeric" /> turnos
          </span>
          <span>Revisar skills cada</span>
          <span>
            <input className="num" value={skillInterval} onChange={(e) => setSkillInterval(e.target.value)} inputMode="numeric" /> iteraciones
          </span>
        </div>
        <button
          className="primary"
          onClick={async () => {
            await setSetting(api, 'soul', soul)
            await setSetting(api, 'memory.nudge_interval', String(Math.max(0, Number(memInterval) || 0)))
            await setSetting(api, 'skills.creation_nudge_interval', String(Math.max(0, Number(skillInterval) || 0)))
            setMessage('Ajustes guardados.')
          }}
        >
          Guardar ajustes
        </button>
      </section>

      <section className="card">
        <b>Lo que Hermes ha hecho solo</b>
        {activity.length === 0 && <p className="muted">Nada todavía.</p>}
        {activity.map((a) => (
          <div key={a.id} className="activity">
            <span>{ACTIVITY_ICON[a.kind] ?? '•'}</span>
            <div>
              <div>{a.detail}</div>
              <small className="muted">{new Date(a.created_at).toLocaleString()}</small>
            </div>
          </div>
        ))}
      </section>
    </div>
  )
}
