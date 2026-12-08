import { useEffect, useState } from 'react'
import { getSetting, setSetting, type Api } from '../hermes/db.ts'
import { guessFamily, recommendedSettings, type ModelFamily } from '../hermes/tuning.ts'
import { openExternal } from './openExternal.ts'
import { useT, type Key } from '../i18n.ts'

const FAMILIES: { id: ModelFamily; label: Key }[] = [
  { id: 'qwen-moe', label: 'tune.family.qwen' },
  { id: 'hermes4', label: 'tune.family.hermes4' },
  { id: 'hermes3', label: 'tune.family.hermes3' },
  { id: 'other', label: 'tune.family.other' },
]

/** Hermes' own speed tuning, model preloading, and the values worth setting in Layla. */
export function TuningCard({ api, engine }: { api: Api; engine: string }) {
  const t = useT()
  const [auto, setAuto] = useState(true)
  const [preload, setPreload] = useState(true)
  const [profile, setProfile] = useState<string | null>(null)
  const [preloadMs, setPreloadMs] = useState<number | null>(null)
  const [lite, setLite] = useState(false)
  const [family, setFamily] = useState<ModelFamily>('other')
  const [copied, setCopied] = useState(false)

  useEffect(() => {
    void (async () => {
      setAuto((await getSetting(api, 'agent.auto_tune')) !== 'false')
      setPreload((await getSetting(api, 'model.preload')) !== 'false')
      setProfile(await getSetting(api, 'agent.profile'))
      setPreloadMs(Number(await getSetting(api, 'model.preload_ms')) || null)
      setLite((await getSetting(api, 'agent.lite')) === 'true')
      const saved = (await getSetting(api, 'model.family')) as ModelFamily | null
      setFamily(saved ?? guessFamily(engine, await getSetting(api, 'engine.auto')))
    })()
  }, [api, engine])

  const rec = recommendedSettings(family, lite)
  const text = rec.values.map(([k, v]) => `${k}: ${v}`).join('\n')

  return (
    <section className="card">
      <b>{t('tune.title')}</b>
      <label className="pick">
        <input
          type="checkbox"
          checked={preload}
          onChange={async (e) => {
            setPreload(e.target.checked)
            await setSetting(api, 'model.preload', String(e.target.checked))
          }}
        />
        <span>{t('tune.preload')}</span>
      </label>
      {preloadMs && <small className="muted">{t('tune.preloaded', { s: Math.round(preloadMs / 1000) })}</small>}
      <label className="pick">
        <input
          type="checkbox"
          checked={auto}
          onChange={async (e) => {
            setAuto(e.target.checked)
            await setSetting(api, 'agent.auto_tune', String(e.target.checked))
          }}
        />
        <span>{t('tune.auto')}</span>
      </label>
      {auto && profile && <small className="muted">{t('tune.profile', { profile: t(`tune.profile.${profile}` as Key) })}</small>}

      <div className="row wrap">
        <span>{t('tune.model')}</span>
        <select
          value={family}
          onChange={async (e) => {
            const value = e.target.value as ModelFamily
            setFamily(value)
            await setSetting(api, 'model.family', value)
          }}
        >
          {FAMILIES.map((f) => (
            <option key={f.id} value={f.id}>
              {t(f.label)}
            </option>
          ))}
        </select>
      </div>
      <small className="muted">{t('tune.layla')}</small>
      <pre className="agent-output">{text}</pre>
      <div className="row wrap">
        <button
          className="chip"
          onClick={async () => {
            try {
              await navigator.clipboard.writeText(text)
              setCopied(true)
            } catch {
              window.prompt('', text)
            }
          }}
        >
          {copied ? t('tune.copied') : t('tune.copy')}
        </button>
        <button className="chip" onClick={() => openExternal(rec.sourceUrl)}>
          {t('tune.source')}
        </button>
      </div>
      <small className="muted">{rec.source}</small>
      {family === 'qwen-moe' && <small className="muted">{t('tune.npu')}</small>}
    </section>
  )
}
