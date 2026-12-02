import { useEffect, useState } from 'react'
import type { Api } from '../hermes/db.ts'
import { deleteSession, listSessions, type Session } from '../hermes/sessions.ts'

export function HistoryDrawer(props: { api: Api; currentId: number | null; onClose: () => void; onOpen: (id: number) => void }) {
  const [sessions, setSessions] = useState<Session[]>([])
  const load = () => listSessions(props.api, 100).then(setSessions)
  useEffect(() => {
    void load()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  return (
    <div className="drawer-backdrop" onClick={props.onClose}>
      <aside className="drawer" onClick={(e) => e.stopPropagation()}>
        <div className="drawer-head">
          <b>Conversaciones</b>
          <button className="ghost" onClick={props.onClose} aria-label="Cerrar">
            ✕
          </button>
        </div>
        {sessions.length === 0 && <p className="muted">Todavía no hay conversaciones.</p>}
        {sessions.map((s) => (
          <div key={s.id} className={s.id === props.currentId ? 'session-row current' : 'session-row'}>
            <button className="session-open" onClick={() => props.onOpen(s.id)}>
              <span>{s.source === 'cron' ? '⏰ ' : ''}{s.title ?? 'Conversación nueva'}</span>
              <small>{new Date(s.updated_at).toLocaleString()}</small>
            </button>
            {s.id !== props.currentId && (
              <button
                className="ghost small"
                aria-label="Borrar"
                onClick={async () => {
                  if (!confirm('¿Borrar esta conversación?')) return
                  await deleteSession(props.api, s.id)
                  void load()
                }}
              >
                🗑
              </button>
            )}
          </div>
        ))}
      </aside>
    </div>
  )
}
