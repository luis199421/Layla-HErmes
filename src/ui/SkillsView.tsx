import { useCallback, useEffect, useState } from 'react'
import { exec, listFiles, readFile, sql, type Api } from '../hermes/db.ts'
import { listSkills, restoreVersion, skillManage, type SkillInfo } from '../hermes/skills.ts'

interface HistoryRow {
  id: number
  path: string
  action: string
  source: string
  created_at: number
  content: string | null
}

const STATE_LABEL: Record<string, string> = { active: 'activa', stale: 'sin uso', archived: 'archivada' }
const SOURCE_LABEL: Record<string, string> = {
  foreground: 'en el chat',
  background_review: 'aprendió solo',
  curator: 'curator',
  user: 'tú',
}

export function SkillsView({ api }: { api: Api }) {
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
      <p className="muted">
        Las skills son los procedimientos que Hermes escribe y mejora solo. Las que no usa en 14 días quedan “sin uso” y a
        los 30 se archivan (se pueden restaurar).
      </p>
      {visible.length === 0 && <div className="empty small">Aún no hay skills. Aparecerán a medida que uses a Hermes.</div>}
      {visible.map((s) => (
        <button key={s.name} className="card skill-card" onClick={() => setSelected(s.name)}>
          <div className="row">
            <b>{s.name}</b>
            <span className={`badge ${s.state}`}>{STATE_LABEL[s.state]}</span>
            {s.pinned ? <span className="badge">📌</span> : null}
          </div>
          <div className="muted">{s.description}</div>
          <small className="muted">
            usada {s.use_count}× · mejorada {s.patch_count}× · {s.created_by === 'agent' ? 'creada por Hermes' : 'creada en el chat'}
          </small>
        </button>
      ))}
      {archivedCount > 0 && (
        <button className="link" onClick={() => setShowArchived(!showArchived)}>
          {showArchived ? 'Ocultar archivadas' : `Ver ${archivedCount} archivada(s)`}
        </button>
      )}
    </div>
  )
}

function SkillDetail({ api, name, onBack }: { api: Api; name: string; onBack: () => void }) {
  const [content, setContent] = useState('')
  const [files, setFiles] = useState<string[]>([])
  const [history, setHistory] = useState<HistoryRow[]>([])
  const [skill, setSkill] = useState<SkillInfo | null>(null)
  const [editing, setEditing] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const load = useCallback(async () => {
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
        ← Skills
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
            {skill.pinned ? '📌 Fijada' : 'Fijar'}
          </button>
          {skill.state === 'archived' ? (
            <button
              className="chip"
              onClick={async () => {
                await exec(api, "UPDATE skill_meta SET state = 'active', last_used_at = ? WHERE name = ?", [Date.now(), name])
                void load()
              }}
            >
              Restaurar
            </button>
          ) : (
            <button className="chip" onClick={() => setEditing(!editing)}>
              {editing ? 'Cancelar' : 'Editar'}
            </button>
          )}
          <button
            className="chip danger"
            onClick={async () => {
              if (!confirm(`¿Borrar la skill ${name}?`)) return
              await exec(api, "UPDATE skill_meta SET state = 'active' WHERE name = ?", [name])
              await skillManage(api, { operations: [{ action: 'delete', name }] }, { origin: 'user' })
              onBack()
            }}
          >
            Borrar
          </button>
        </div>
      )}
      {error && <div className="banner error">{error}</div>}
      {editing ? (
        <>
          <textarea className="editor" value={content} onChange={(e) => setContent(e.target.value)} />
          <button className="primary" onClick={save}>
            Guardar
          </button>
        </>
      ) : (
        <pre className="doc">{content}</pre>
      )}
      {files.length > 0 && (
        <>
          <h3>Archivos de apoyo</h3>
          {files.map((f) => (
            <FilePreview key={f} api={api} path={`skills/${name}/${f}`} label={f} />
          ))}
        </>
      )}
      <h3>Historial</h3>
      {history.map((h) => (
        <div key={h.id} className="history-row">
          <div>
            <b>{h.action}</b> {h.path !== 'SKILL.md' && <code>{h.path}</code>} · {SOURCE_LABEL[h.source] ?? h.source}
            <br />
            <small className="muted">{new Date(h.created_at).toLocaleString()}</small>
          </div>
          {h.content !== null && h.path === 'SKILL.md' && (
            <button
              className="chip"
              onClick={async () => {
                if (!confirm('¿Volver a esta versión?')) return
                await restoreVersion(api, h.id)
                void load()
              }}
            >
              Restaurar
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
