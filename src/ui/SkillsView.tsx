import { useCallback, useEffect, useState } from 'react'
import { exec, listFiles, readFile, sql, type Api } from '../hermes/db.ts'
import { listSkills, restoreVersion, skillManage, type SkillInfo } from '../hermes/skills.ts'
import { getSource, inspectGithub, installFound, type FoundSkill, type SkillSource } from '../hermes/hub.ts'
import { useT, type Key } from '../i18n.ts'
import { isFetchBlocked, noteFetchBlocked, queueNetJob } from '../hermes/net.ts'

interface HistoryRow {
  id: number
  path: string
  action: string
  source: string
  created_at: number
  content: string | null
}

const SOURCES = ['foreground', 'background_review', 'curator', 'user', 'agent', 'auto_update']
const sourceKey = (source: string) => (SOURCES.includes(source) ? (`source.${source}` as Key) : null)

export function SkillsView({ api }: { api: Api }) {
  const t = useT()
  const [skills, setSkills] = useState<SkillInfo[]>([])
  const [selected, setSelected] = useState<string | null>(null)
  const [showArchived, setShowArchived] = useState(false)

  const load = useCallback(() => listSkills(api, { includeArchived: true }).then(setSkills), [api])
  useEffect(() => {
    void load()
  }, [load])

  if (selected) return <SkillDetail api={api} name={selected} onBack={() => { setSelected(null); void load() }} />

  const visible = skills.filter((s) => showArchived || s.state !== 'archived')
  const archivedCount = skills.filter((s) => s.state === 'archived').length
  return (
    <div className="panel">
      <p className="muted">{t('skills.intro')}</p>
      <GithubInstall api={api} onInstalled={load} />
      {visible.length === 0 && <div className="empty small">{t('skills.empty')}</div>}
      {visible.map((s) => (
        <button key={s.name} className="card skill-card" onClick={() => setSelected(s.name)}>
          <div className="row">
            <b>{s.name}</b>
            <span className={`badge ${s.state}`}>{t(`state.${s.state}` as Key)}</span>
            {s.pinned ? <span className="badge">📌</span> : null}
          </div>
          <div className="muted">{s.description}</div>
          <small className="muted">
            {t('skills.usage', { uses: s.use_count, patches: s.patch_count, by: t(s.created_by === 'agent' ? 'skills.byAgent' : 'skills.byUser') })}
          </small>
        </button>
      ))}
      {archivedCount > 0 && (
        <button className="link" onClick={() => setShowArchived(!showArchived)}>
          {showArchived ? t('skills.hideArchived') : t('skills.showArchived', { n: archivedCount })}
        </button>
      )}
    </div>
  )
}

function SkillDetail({ api, name, onBack }: { api: Api; name: string; onBack: () => void }) {
  const t = useT()
  const [content, setContent] = useState('')
  const [files, setFiles] = useState<string[]>([])
  const [history, setHistory] = useState<HistoryRow[]>([])
  const [skill, setSkill] = useState<SkillInfo | null>(null)
  const [editing, setEditing] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [source, setSource] = useState<SkillSource | null>(null)
  const [updating, setUpdating] = useState(false)

  const load = useCallback(async () => {
    setSource(await getSource(api, name))
    setContent((await readFile(api, `skills/${name}/SKILL.md`)) ?? '')
    setFiles((await listFiles(api, `skills/${name}/`)).map((p) => p.slice(`skills/${name}/`.length)).filter((p) => p !== 'SKILL.md'))
    setHistory((await sql(api, 'SELECT * FROM skill_history WHERE name = ? ORDER BY id DESC LIMIT 30', [name])) as unknown as HistoryRow[])
    setSkill((await listSkills(api, { includeArchived: true })).find((s) => s.name === name) ?? null)
  }, [api, name])
  useEffect(() => {
    // load() is async: its setState calls happen after awaits, not synchronously in the effect.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    void load()
  }, [load])

  const save = async () => {
    const result = await skillManage(api, { operations: [{ action: 'patch', name, content }] }, { origin: 'user' })
    if (!result.success) return setError(String(result.error))
    setError(null)
    setEditing(false)
    void load()
  }

  return (
    <div className="panel">
      <button className="link" onClick={onBack}>
        {t('skills.back')}
      </button>
      <h2>{name}</h2>
      {skill && (
        <div className="row wrap">
          <button
            className="chip"
            onClick={async () => {
              await exec(api, 'UPDATE skill_meta SET pinned = ? WHERE name = ?', [skill.pinned ? 0 : 1, name])
              void load()
            }}
          >
            {skill.pinned ? t('skill.pinned') : t('skill.pin')}
          </button>
          {skill.state === 'archived' ? (
            <button
              className="chip"
              onClick={async () => {
                await exec(api, "UPDATE skill_meta SET state = 'active', last_used_at = ? WHERE name = ?", [Date.now(), name])
                void load()
              }}
            >
              {t('skill.restore')}
            </button>
          ) : (
            <button className="chip" onClick={() => setEditing(!editing)}>
              {editing ? t('skill.cancel') : t('skill.edit')}
            </button>
          )}
          <button
            className="chip danger"
            onClick={async () => {
              if (!confirm(t('skill.confirmDelete', { name }))) return
              await exec(api, "UPDATE skill_meta SET state = 'active' WHERE name = ?", [name])
              await skillManage(api, { operations: [{ action: 'delete', name }] }, { origin: 'user' })
              onBack()
            }}
          >
            {t('skill.delete')}
          </button>
        </div>
      )}
      {source && (
        <div className="card">
          <small className="muted">
            {t('skill.installedFrom')} <code>github.com/{source.repo}{source.dir ? `/${source.dir}` : ''}</code>
          </small>
          <button
            className="chip"
            disabled={updating}
            onClick={async () => {
              setUpdating(true)
              setError(null)
              try {
                const local = await readFile(api, `skills/${name}/SKILL.md`)
                if (local !== source.installed_content && !confirm(t('skill.confirmReplaceLocal'))) return
                const found = (await inspectGithub(`https://github.com/${source.repo}/tree/${source.ref}/${source.dir}`)).find((f) => f.name === name)
                if (!found) throw new Error(t('skill.gone'))
                await installFound(api, found)
                void load()
              } catch (e) {
                setError(e instanceof Error ? e.message : String(e))
              } finally {
                setUpdating(false)
              }
            }}
          >
            {updating ? t('skill.updating') : t('skill.updateFromGithub')}
          </button>
        </div>
      )}
      {error && <div className="banner error">{error}</div>}
      {editing ? (
        <>
          <textarea className="editor" value={content} onChange={(e) => setContent(e.target.value)} />
          <button className="primary" onClick={save}>
            {t('skill.save')}
          </button>
        </>
      ) : (
        <pre className="doc">{content}</pre>
      )}
      {files.length > 0 && (
        <>
          <h3>{t('skill.supportFiles')}</h3>
          {files.map((f) => (
            <FilePreview key={f} api={api} path={`skills/${name}/${f}`} label={f} />
          ))}
        </>
      )}
      <h3>{t('skill.history')}</h3>
      {history.map((h) => (
        <div key={h.id} className="history-row">
          <div>
            <b>{h.action}</b> {h.path !== 'SKILL.md' && <code>{h.path}</code>} · {sourceKey(h.source) ? t(sourceKey(h.source)!) : h.source}
            <br />
            <small className="muted">{new Date(h.created_at).toLocaleString()}</small>
          </div>
          {h.content !== null && h.path === 'SKILL.md' && (
            <button
              className="chip"
              onClick={async () => {
                if (!confirm(t('skill.confirmRestore'))) return
                await restoreVersion(api, h.id)
                void load()
              }}
            >
              {t('skill.restore')}
            </button>
          )}
        </div>
      ))}
    </div>
  )
}

function FilePreview({ api, path, label }: { api: Api; path: string; label: string }) {
  const [text, setText] = useState<string | null>(null)
  return (
    <div className="card">
      <button className="link" onClick={async () => setText(text === null ? await readFile(api, path) : null)}>
        {text === null ? '▸' : '▾'} {label}
      </button>
      {text !== null && <pre className="doc">{text}</pre>}
    </div>
  )
}

function GithubInstall({ api, onInstalled }: { api: Api; onInstalled: () => void }) {
  const t = useT()
  const [url, setUrl] = useState('')
  const [found, setFound] = useState<FoundSkill[] | null>(null)
  const [chosen, setChosen] = useState<Set<string>>(new Set())
  const [busy, setBusy] = useState<string | null>(null)
  const [message, setMessage] = useState<string | null>(null)
  const [blocked, setBlocked] = useState(false)

  const search = async () => {
    setBusy(t('github.searching'))
    setMessage(null)
    setFound(null)
    try {
      const skills = await inspectGithub(url)
      setFound(skills)
      setChosen(new Set(skills.map((s) => s.name)))
      if (!skills.length) setMessage(t('github.none'))
    } catch (e) {
      if (isFetchBlocked(e)) {
        await noteFetchBlocked(api)
        setBlocked(true)
      }
      setMessage(e instanceof Error ? e.message : String(e))
    } finally {
      setBusy(null)
    }
  }

  const install = async () => {
    const list = (found ?? []).filter((f) => chosen.has(f.name))
    const done: string[] = []
    try {
      for (const [i, skill] of list.entries()) {
        setBusy(t('github.installing', { i: i + 1, n: list.length, name: skill.name }))
        await installFound(api, skill)
        done.push(skill.name)
      }
      setMessage(t('github.installed', { names: done.join(', ') }))
      setFound(null)
      setUrl('')
      onInstalled()
    } catch (e) {
      setMessage(`${done.length ? t('github.installed', { names: done.join(', ') }) + '. ' : ''}${t('github.error', { message: e instanceof Error ? e.message : String(e) })}`)
    } finally {
      setBusy(null)
    }
  }

  return (
    <section className="card">
      <b>{t('github.title')}</b>
      <small className="muted">{t('github.help')}</small>
      <div className="row">
        <input value={url} placeholder="https://github.com/usuario/repo/tree/main/skills" onChange={(e) => setUrl(e.target.value)} />
        <button className="chip" disabled={!url.trim() || !!busy} onClick={search}>
          {t('github.search')}
        </button>
      </div>
      {busy && <small className="muted">{busy}</small>}
      {message && <small className="muted">{message}</small>}
      {blocked && (
        <button
          className="primary"
          onClick={async () => {
            await queueNetJob(api, 'skills_install', { url })
            setBlocked(false)
            setMessage(t('net.queued'))
          }}
        >
          {t('github.queue')}
        </button>
      )}
      {found && found.length > 0 && (
        <>
          {found.map((f) => (
            <label key={f.name} className="pick">
              <input
                type="checkbox"
                checked={chosen.has(f.name)}
                onChange={() => {
                  const next = new Set(chosen)
                  if (next.has(f.name)) next.delete(f.name)
                  else next.add(f.name)
                  setChosen(next)
                }}
              />
              <span>
                <b>{f.name}</b>
                <br />
                <small className="muted">{f.description.slice(0, 140)}</small>
              </span>
            </label>
          ))}
          <small className="muted">{t('github.trust')}</small>
          <button className="primary" disabled={!chosen.size || !!busy} onClick={install}>
            {t('github.install', { n: chosen.size })}
          </button>
        </>
      )}
    </section>
  )
}
