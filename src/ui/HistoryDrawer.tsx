import { useEffect, useState } from 'react'
import type { Api } from '../hermes/db.ts'
import { deleteSession, listSessions, type Session } from '../hermes/sessions.ts'
import { useT } from '../i18n.ts'

export function HistoryDrawer(props: { api: Api; currentId: number | null; onClose: () => void; onOpen: (id: number) => void }) {
  const t = useT()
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
          <b>{t('history.title')}</b>
          <button className="ghost" onClick={props.onClose} aria-label={t('aria.close')}>
            ✕
          </button>
        </div>
        {sessions.length === 0 && <p className="muted">{t('history.empty')}</p>}
        {sessions.map((s) => (
          <div key={s.id} className={s.id === props.currentId ? 'session-row current' : 'session-row'}>
            <button className="session-open" onClick={() => props.onOpen(s.id)}>
              <span>{s.source === 'cron' ? '⏰ ' : ''}{s.title ?? t('history.untitled')}</span>
              <small>{new Date(s.updated_at).toLocaleString()}</small>
            </button>
            {s.id !== props.currentId && (
              <button
                className="ghost small"
                aria-label={t('aria.delete')}
                onClick={async () => {
                  if (!confirm(t('history.confirmDelete'))) return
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
