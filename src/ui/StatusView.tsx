import { useCallback, useEffect, useState } from 'react'
import { getSetting, recentActivity, readFile, setSetting, sql, type Activity, type Api } from '../hermes/db.ts'
import { DEFAULTS } from '../hermes/agent.ts'
import { cronjobTool, listJobs, type CronJob } from '../hermes/cron.ts'
import { backgroundTaskState, type TaskInstallState } from './backgroundTask.ts'
import { MemoryStore } from '../hermes/memory.ts'
import { prompt } from '../hermes/prompts.ts'
import { MOE_FALLBACK, MOE_SINGLE, RECOMMENDED_MOE, chooseEngine, listEngines, recommendedModel, testModel } from '../hermes/model.ts'
import { shortCommit, syncUpstream, upstreamState, type UpstreamState } from '../hermes/upstreamSync.ts'
import { openExternal } from './openExternal.ts'
import { diagnoseNetwork, isFetchBlocked, noteFetchBlocked, pageOrigin, queueNetJob, type NetCheck } from '../hermes/net.ts'
import { APP_VERSION, SITE_URL, checkModelReleases, compareVersions } from '../hermes/updates.ts'
import { applyBuild, findNewerBuild } from '../selfUpdate.ts'
import { updateInstalledSkills } from '../hermes/hub.ts'
import { AgentsCard } from './AgentsCard.tsx'
import { TuningCard } from './TuningCard.tsx'
import { LANGUAGES, resolveLang, setLang, t as translate, useT, type Lang } from '../i18n.ts'

const ACTIVITY_ICON: Record<string, string> = {
  review: '💾',
  skill_created: '✨',
  skill_improved: '⬆️',
  skill_installed: '📦',
  skill_archived: '🗄️',
  skill_deleted: '🗑',
  curator: '🧹',
  cron_created: '⏰',
  cron_run: '⏱️',
  update: '🔄',
  model: '🤖',
  task: '🌙',
}

interface Stats {
  skills: number
  improvements: number
  memories: number
  reviews: number
}

async function learningStats(api: Api): Promise<Stats> {
  const count = async (query: string) => Number((await sql(api, query))[0]?.n ?? 0)
  const memories = MemoryStore.parse(await readFile(api, 'memories/MEMORY.md')).length + MemoryStore.parse(await readFile(api, 'memories/USER.md')).length
  return {
    skills: await count("SELECT COUNT(*) AS n FROM skill_meta WHERE state != 'archived'"),
    improvements: await count("SELECT COUNT(*) AS n FROM skill_history WHERE action IN ('patch', 'edit', 'write_file', 'create')"),
    memories,
    reviews: Number(await getSetting(api, 'stats.reviews')) || 0,
  }
}

export function StatusView(props: {
  api: Api
  appVersion: string | null
  toolsOk: boolean
  onRunCron: () => void
  onOpenSession: (id: number) => void
  /** Hermes' current activity; the view reloads whenever it changes (a cron run or review finished). */
  activity: string
}) {
  const { api, appVersion, toolsOk } = props
  const t = useT()
  const [activity, setActivity] = useState<Activity[]>([])
  const [jobs, setJobs] = useState<CronJob[]>([])
  const [stats, setStats] = useState<Stats | null>(null)
  const [latest, setLatest] = useState<string | null>(null)
  const [taskRun, setTaskRun] = useState<{ at: number; source: string; version: string } | null>(null)
  const [checking, setChecking] = useState(false)
  const [newer, setNewer] = useState<{ version: string; base: string } | null>(null)
  const [message, setMessage] = useState<string | null>(null)
  const [savedMessage, setSavedMessage] = useState<string | null>(null)
  const [soul, setSoul] = useState('')
  const [memInterval, setMemInterval] = useState(String(DEFAULTS.memoryNudgeInterval))
  const [skillInterval, setSkillInterval] = useState(String(DEFAULTS.skillNudgeInterval))
  const [endReview, setEndReview] = useState(true)
  const [language, setLanguage] = useState('auto')
  const [taskState, setTaskState] = useState<TaskInstallState | null>(null)
  const [engines, setEngines] = useState<string[] | null>(null)
  const [engineChoice, setEngineChoice] = useState('auto')
  const [modelMessage, setModelMessage] = useState<string | null>(null)
  const [testing, setTesting] = useState(false)
  const [upstream, setUpstream] = useState<UpstreamState | null>(null)
  const [upstreamMessage, setUpstreamMessage] = useState<string | null>(null)
  const [syncing, setSyncing] = useState(false)
  const [netChecks, setNetChecks] = useState<NetCheck[] | null>(null)
  const [netTesting, setNetTesting] = useState(false)
  const [lite, setLite] = useState(false)
  const [waitMin, setWaitMin] = useState(String(DEFAULTS.firstTokenTimeoutMs / 60_000))
  const [firstTokenMs, setFirstTokenMs] = useState<number | null>(null)
  const model = recommendedModel((navigator as Navigator & { deviceMemory?: number }).deviceMemory)
  const isAutoUpdate = typeof location !== 'undefined' && (!!SITE_URL && location.href.startsWith(SITE_URL))

  const load = useCallback(async () => {
    setActivity(await recentActivity(api))
    setJobs(await listJobs(api))
    setStats(await learningStats(api))
    const l = await getSetting(api, 'update.latest')
    setLatest(l ? JSON.parse(l).version : null)
    const run = await getSetting(api, 'task.last_run')
    setTaskRun(run ? JSON.parse(run) : null)
    setSoul((await getSetting(api, 'soul')) ?? '')
    setMemInterval((await getSetting(api, 'memory.nudge_interval')) ?? String(DEFAULTS.memoryNudgeInterval))
    setSkillInterval((await getSetting(api, 'skills.creation_nudge_interval')) ?? String(DEFAULTS.skillNudgeInterval))
    setEndReview((await getSetting(api, 'review.on_session_end')) !== 'false')
    setLanguage((await getSetting(api, 'ui.language')) ?? 'auto')
    setTaskState(isAutoUpdate ? 'installed' : await backgroundTaskState(api))
    setUpstream(await upstreamState(api))
    setEngineChoice((await getSetting(api, 'engine.choice')) || 'auto')
    setEngines(await listEngines(api))
    setLite((await getSetting(api, 'agent.lite')) === 'true')
    const wait = Number(await getSetting(api, 'agent.first_token_timeout_ms')) || DEFAULTS.firstTokenTimeoutMs
    setWaitMin(String(Math.round(wait / 60_000)))
    setFirstTokenMs(Number(await getSetting(api, 'model.first_token_ms')) || null)
  }, [api, isAutoUpdate])
  useEffect(() => {
    // load() is async: its setState calls happen after awaits, not synchronously in the effect.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    void load()
  }, [load, props.activity])

  const checkNow = async () => {
    setChecking(true)
    setMessage(null)
    try {
      const build = isAutoUpdate ? null : await findNewerBuild(15000)
      setNewer(build)
      const skills = await updateInstalledSkills(api)
      const models = await checkModelReleases(api, { notifyUser: false }).catch(() => null)
      setMessage(
        (build ? t('status.newVersion', { version: build.version }) : t('status.upToDate', { version: APP_VERSION })) +
          (skills.updated.length ? t('status.skillsUpdated', { names: skills.updated.join(', ') }) : '') +
          (skills.keptLocal.length ? t('status.keptLocal', { names: skills.keptLocal.join(', ') }) : '') +
          (models?.newModels.length ? t('status.newModels', { names: models.newModels.join(', ') }) : ''),
      )
      void load()
    } catch (error) {
      if (isFetchBlocked(error)) {
        await noteFetchBlocked(api)
        await queueNetJob(api, 'app_update')
        await queueNetJob(api, 'upstream_sync')
        setMessage(t('net.queued'))
      } else {
        setMessage(t('status.checkFailed', { message: error instanceof Error ? error.message : String(error) }))
      }
    } finally {
      setChecking(false)
    }
  }

  return (
    <div className="panel">
      {stats && (
        <section className="card">
          <b>{t('status.learning')}</b>
          <span className="muted">
            {t('status.learnStats', {
              skills: stats.skills,
              improvements: stats.improvements,
              memories: stats.memories,
              reviews: stats.reviews,
            })}
          </span>
        </section>
      )}

      <section className="card">
        <b>{t('status.version')}</b>
        <div className="kv">
          <span>{t('status.thisPort')}</span>
          <span>
            {APP_VERSION}
            {latest && compareVersions(latest, APP_VERSION) > 0 ? ` → ${t('status.available', { version: latest })}` : ''}
          </span>
          <span>Layla</span>
          <span>
            {appVersion ?? '—'} {toolsOk ? t('status.toolsOk') : t('status.toolsNo')}
          </span>
          <span>{t('status.update')}</span>
          <span>{isAutoUpdate ? t('status.updatePages') : t('status.updateOpen')}</span>
          <span>{t('status.task')}</span>
          <span>
            {taskState === 'installed'
              ? t('bg.installed')
              : taskState === 'unavailable'
                ? t('bg.notInstalled')
                : taskState === 'installing'
                  ? t('bg.installing')
                  : '…'}
            <br />
            <small className="muted">
              {taskRun
                ? `${t('bg.lastRun', { when: new Date(taskRun.at).toLocaleString() })} (${taskRun.source === 'remote' ? t('status.taskRemote') : t('status.taskBundled')})`
                : t('status.taskNever')}
            </small>
          </span>
        </div>
        <button className="primary" onClick={checkNow} disabled={checking}>
          {checking ? t('status.checking') : t('status.check')}
        </button>
        {message && <p className="muted">{message}</p>}
        {newer && (
          <button
            className="primary"
            onClick={async () => {
              setMessage(t('status.downloading'))
              if (!(await applyBuild(newer))) setMessage(t('status.badDownload'))
            }}
          >
            {t('status.updateNow', { version: newer.version })}
          </button>
        )}
      </section>

      <section className="card">
        <b>{t('model.title')}</b>
        <div className="kv">
          <span>{t('model.engine')}</span>
          <span>
            <select
              value={engineChoice}
              onChange={async (e) => {
                setEngineChoice(e.target.value)
                await chooseEngine(api, e.target.value === 'auto' ? null : e.target.value)
                setModelMessage(null)
              }}
            >
              <option value="auto">{t('model.engineAuto')}</option>
              {(engines ?? []).map((name) => (
                <option key={name} value={name}>
                  {name}
                </option>
              ))}
            </select>
          </span>
        </div>
        {engines && engines.length === 0 && <small className="muted">{t('model.noEngines')}</small>}
        <div className="row wrap">
          <button
            className="primary"
            disabled={testing}
            onClick={async () => {
              setTesting(true)
              setModelMessage(null)
              const result = await testModel(api)
              setModelMessage(result.ok ? t('model.ok') : t('model.error', { message: result.error ?? '' }))
              setTesting(false)
            }}
          >
            {testing ? t('model.testing') : t('model.test')}
          </button>
          <button className="chip" onClick={() => openExternal(model.url)}>
            {t('model.download', { name: model.name })}
          </button>
        </div>
        {modelMessage && <small className="muted">{modelMessage}</small>}
        <label className="pick">
          <input
            type="checkbox"
            checked={lite}
            onChange={async (e) => {
              setLite(e.target.checked)
              await setSetting(api, 'agent.lite', e.target.checked ? 'true' : 'false')
              // A manual choice wins over the automatic speed profile.
              await setSetting(api, 'agent.auto_tune', 'false')
            }}
          />
          <span>
            <b>{t('model.lite')}</b>
            <br />
            <small className="muted">{t('model.liteHelp')}</small>
          </span>
        </label>
        <div className="kv">
          <span>{t('model.wait')}</span>
          <span>
            <input
              className="num"
              value={waitMin}
              inputMode="numeric"
              onChange={(e) => setWaitMin(e.target.value)}
              onBlur={async () => {
                const minutes = Math.min(60, Math.max(1, Number(waitMin) || DEFAULTS.firstTokenTimeoutMs / 60_000))
                setWaitMin(String(minutes))
                await setSetting(api, 'agent.first_token_timeout_ms', String(minutes * 60_000))
                await setSetting(api, 'agent.auto_tune', 'false')
              }}
            />{' '}
            {t('model.minutes')}
          </span>
        </div>
        {firstTokenMs && <small className="muted">{t('model.firstToken', { s: Math.round(firstTokenMs / 1000) })}</small>}
        <small className="muted">{t('model.recommended', { name: model.name, size: model.sizeGb })}</small>
        <small className="muted">{t('model.moe', { name: RECOMMENDED_MOE.name, size: RECOMMENDED_MOE.sizeGb })}</small>
        <div className="row wrap">
          {(RECOMMENDED_MOE.parts ?? [RECOMMENDED_MOE.url]).map((url, i, all) => (
            <button key={url} className="primary" onClick={() => openExternal(url)}>
              {all.length > 1 ? t('model.downloadPart', { n: i + 1, total: all.length }) : t('model.download', { name: RECOMMENDED_MOE.name })}
            </button>
          ))}
        </div>
        {RECOMMENDED_MOE.parts && <small className="muted">{t('model.moeParts', { total: RECOMMENDED_MOE.parts.length })}</small>}
        <small className="muted">{t('model.moeSingle', { name: MOE_SINGLE.name, size: MOE_SINGLE.sizeGb })}</small>
        <button className="chip" onClick={() => openExternal(MOE_SINGLE.url)}>
          {t('model.download', { name: MOE_SINGLE.name })}
        </button>
        <small className="muted">{t('model.moeFallback', { name: MOE_FALLBACK.name, size: MOE_FALLBACK.sizeGb })}</small>
        <button className="chip" onClick={() => openExternal(MOE_FALLBACK.url)}>
          {t('model.download', { name: MOE_FALLBACK.name })}
        </button>
      </section>

      <TuningCard api={api} engine={engineChoice} />

      <AgentsCard api={api} />

      <section className="card">
        <b>{t('upstream.title')}</b>
        {upstream && (
          <small className="muted">
            {upstream.commit ? t('upstream.commit', { commit: shortCommit(upstream.commit) }) : t('upstream.bundled')}
            {' · '}
            {upstream.syncedAt ? t('upstream.synced', { when: new Date(upstream.syncedAt).toLocaleString() }) : t('upstream.bundled')}
          </small>
        )}
        <button
          className="primary"
          disabled={syncing}
          onClick={async () => {
            setSyncing(true)
            setUpstreamMessage(t('upstream.checking'))
            try {
              const result = await syncUpstream(api, { force: true })
              setUpstreamMessage(
                result.status === 'updated'
                  ? t('upstream.updated', { commit: shortCommit(result.commit), n: result.changed.length })
                  : t('upstream.upToDate', { commit: shortCommit(result.commit) }),
              )
              void load()
            } catch (error) {
              if (isFetchBlocked(error)) {
                await noteFetchBlocked(api)
                await queueNetJob(api, 'upstream_sync')
                setUpstreamMessage(t('net.queued'))
              } else {
                setUpstreamMessage(t('upstream.failed', { message: error instanceof Error ? error.message : String(error) }))
              }
            } finally {
              setSyncing(false)
            }
          }}
        >
          {syncing ? t('upstream.checking') : t('upstream.check')}
        </button>
        {upstreamMessage && <small className="muted">{upstreamMessage}</small>}
      </section>

      <section className="card">
        <b>{t('net.title')}</b>
        <small className="muted">{t('net.origin', { origin: pageOrigin() })}</small>
        <button
          className="primary"
          disabled={netTesting}
          onClick={async () => {
            setNetTesting(true)
            const checks = await diagnoseNetwork()
            if (checks.every((c) => !c.ok && /TypeError/.test(c.detail))) await noteFetchBlocked(api)
            setNetChecks(checks)
            setNetTesting(false)
          }}
        >
          {netTesting ? t('net.testing') : t('net.test')}
        </button>
        {netChecks && (
          <>
            {netChecks.every((c) => c.ok) ? (
              <small className="muted">{t('net.ok')}</small>
            ) : (
              <>
                <div className="kv">
                  {netChecks.map((c) => (
                    <span key={c.name} style={{ display: 'contents' }}>
                      <span>{c.ok ? '✓' : '✗'} {c.name}</span>
                      <span>
                        <small className="muted">{c.detail}</small>
                      </span>
                    </span>
                  ))}
                </div>
                {(() => {
                  const failing = netChecks.filter((c) => !c.ok && c.name !== 'GitHub Pages')
                  const pagesOff = netChecks.some((c) => !c.ok && c.name === 'GitHub Pages')
                  return (
                    <>
                      {failing.length > 0 && failing.length === netChecks.length - (pagesOff ? 1 : 0) ? (
                        <small className="muted">{t('net.blockedAdvice')}</small>
                      ) : failing.length > 0 ? (
                        <small className="muted">{t('net.partialAdvice', { names: failing.map((c) => c.name).join(', ') })}</small>
                      ) : null}
                      {pagesOff && <small className="muted">{t('net.pagesOff')}</small>}
                    </>
                  )
                })()}
              </>
            )}
          </>
        )}
      </section>

      <section className="card">
        <b>{t('status.cronTitle')}</b>
        {jobs.length === 0 && <p className="muted">{t('status.cronEmpty')}</p>}
        {jobs.map((j) => (
          <div key={j.id} className="history-row">
            <div>
              <b>{j.name ?? j.prompt.slice(0, 40)}</b> <small className="muted">{j.schedule}</small>
              <br />
              <small className="muted">
                {j.paused
                  ? t('status.cronPaused')
                  : j.next_run_at
                    ? t('status.cronNext', { when: new Date(j.next_run_at).toLocaleString() })
                    : t('status.cronDone')}
                {j.last_status ? t('status.cronLast', { status: j.last_status }) : ''}
              </small>
            </div>
            <span className="entry-actions">
              <button
                className="ghost small"
                aria-label={t('status.cronRunNow')}
                title={t('status.cronRunNow')}
                onClick={async () => {
                  await cronjobTool(api, { action: 'run', job_id: j.id })
                  props.onRunCron()
                  setTimeout(() => void load(), 500)
                }}
              >
                ▶️
              </button>
              <button
                className="ghost small"
                aria-label={j.paused ? t('status.cronResume') : t('status.cronPause')}
                title={j.paused ? t('status.cronResume') : t('status.cronPause')}
                onClick={async () => {
                  await cronjobTool(api, { action: j.paused ? 'resume' : 'pause', job_id: j.id })
                  void load()
                }}
              >
                {j.paused ? '⏵' : '⏸'}
              </button>
              <button
                className="ghost small"
                aria-label={t('status.cronDelete')}
                title={t('status.cronDelete')}
                onClick={async () => {
                  await cronjobTool(api, { action: 'remove', job_id: j.id })
                  void load()
                }}
              >
                🗑
              </button>
            </span>
          </div>
        ))}
        {jobs.some((j) => j.last_session_id) && (
          <div className="row wrap">
            {jobs
              .filter((j) => j.last_session_id)
              .map((j) => (
                <button key={j.id} className="chip" onClick={() => props.onOpenSession(Number(j.last_session_id))}>
                  {t('status.cronOpen')}: {j.name ?? j.prompt.slice(0, 20)}
                </button>
              ))}
          </div>
        )}
      </section>

      <section className="card">
        <b>{t('status.soulTitle')}</b>
        <small className="muted">{t('status.soulHelp')}</small>
        <textarea
          className="editor short"
          value={soul}
          placeholder={`${prompt('DEFAULT_AGENT_IDENTITY').split('. ')[0]}.…`}
          onChange={(e) => setSoul(e.target.value)}
        />
        <div className="kv">
          <span>{t('status.language')}</span>
          <span>
            <select value={language} onChange={(e) => setLanguage(e.target.value)}>
              <option value="auto">{t('status.languageAuto')}</option>
              {(Object.keys(LANGUAGES) as Lang[]).map((code) => (
                <option key={code} value={code}>
                  {LANGUAGES[code]}
                </option>
              ))}
            </select>
          </span>
          <span>{t('status.memEvery')}</span>
          <span>
            <input className="num" value={memInterval} onChange={(e) => setMemInterval(e.target.value)} inputMode="numeric" />{' '}
            {t('status.turns')}
          </span>
          <span>{t('status.skillEvery')}</span>
          <span>
            <input className="num" value={skillInterval} onChange={(e) => setSkillInterval(e.target.value)} inputMode="numeric" />{' '}
            {t('status.iterations')}
          </span>
        </div>
        <label className="pick">
          <input type="checkbox" checked={endReview} onChange={(e) => setEndReview(e.target.checked)} />
          <span>{t('status.endReview')}</span>
        </label>
        <button
          className="primary"
          onClick={async () => {
            await setSetting(api, 'soul', soul)
            await setSetting(api, 'memory.nudge_interval', String(Math.max(0, Number(memInterval) || 0)))
            await setSetting(api, 'skills.creation_nudge_interval', String(Math.max(0, Number(skillInterval) || 0)))
            await setSetting(api, 'review.on_session_end', endReview ? 'true' : 'false')
            await setSetting(api, 'ui.language', language)
            const lang = resolveLang(language)
            setLang(lang)
            setSavedMessage(translate('status.saved', {}, lang))
          }}
        >
          {t('status.save')}
        </button>
        {savedMessage && <small className="muted">{savedMessage}</small>}
      </section>

      <section className="card">
        <b>{t('status.activityTitle')}</b>
        {activity.length === 0 && <p className="muted">{t('status.activityEmpty')}</p>}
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
