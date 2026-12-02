import { useCallback, useEffect, useState } from 'react'
import type { Api } from '../hermes/db.ts'
import { ENTRY_DELIMITER, MemoryStore, type Target } from '../hermes/memory.ts'
import { useT, type Key } from '../i18n.ts'

const SECTIONS: { target: Target; title: Key; help: Key }[] = [
  { target: 'user', title: 'memory.userTitle', help: 'memory.userHelp' },
  { target: 'memory', title: 'memory.memTitle', help: 'memory.memHelp' },
]

export function MemoryView({ api }: { api: Api }) {
  const t = useT()
  const [store, setStore] = useState<MemoryStore | null>(null)
  const [, force] = useState(0)
  const load = useCallback(async () => {
    setStore(await new MemoryStore(api).load())
    force((n) => n + 1)
  }, [api])
  useEffect(() => {
    // load() is async: its setState calls happen after awaits, not synchronously in the effect.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    void load()
  }, [load])
  if (!store) return null

  return (
    <div className="panel">
      <p className="muted">{t('memory.intro')}</p>
      {SECTIONS.map(({ target, title, help }) => (
        <Section key={target} store={store} target={target} title={t(title)} help={t(help)} onChange={load} />
      ))}
    </div>
  )
}

function Section(props: { store: MemoryStore; target: Target; title: string; help: string; onChange: () => void }) {
  const { store, target } = props
  const t = useT()
  const entries = store.getEntries(target)
  const used = entries.join(ENTRY_DELIMITER).length
  const limit = store.limits[target]
  const [adding, setAdding] = useState('')
  const [editing, setEditing] = useState<number | null>(null)
  const [editText, setEditText] = useState('')

  const saveAll = async (next: string[]) => {
    await store.setEntries(target, next)
    props.onChange()
  }

  return (
    <section className="card">
      <div className="row">
        <b>{props.title}</b>
      </div>
      <small className="muted">{props.help}</small>
      <div className="meter">
        <div style={{ width: `${Math.min(100, (used / limit) * 100)}%` }} />
      </div>
      <small className="muted">{t('memory.chars', { used, limit })}</small>
      {entries.length === 0 && <p className="muted">{t('memory.empty')}</p>}
      {entries.map((e, i) =>
        editing === i ? (
          <div key={i} className="entry editing">
            <textarea value={editText} onChange={(ev) => setEditText(ev.target.value)} />
            <div className="row">
              <button
                className="chip"
                onClick={async () => {
                  const next = [...entries]
                  next[i] = editText
                  setEditing(null)
                  await saveAll(next)
                }}
              >
                {t('skill.save')}
              </button>
              <button className="chip" onClick={() => setEditing(null)}>
                {t('skill.cancel')}
              </button>
            </div>
          </div>
        ) : (
          <div key={i} className="entry">
            <span>{e}</span>
            <span className="entry-actions">
              <button
                className="ghost small"
                aria-label={t('aria.edit')}
                onClick={() => {
                  setEditing(i)
                  setEditText(e)
                }}
              >
                ✎
              </button>
              <button className="ghost small" aria-label={t('aria.delete')} onClick={() => saveAll(entries.filter((_, j) => j !== i))}>
                🗑
              </button>
            </span>
          </div>
        ),
      )}
      <div className="row">
        <input value={adding} placeholder={t('memory.addPlaceholder')} onChange={(e) => setAdding(e.target.value)} />
        <button
          className="chip"
          disabled={!adding.trim()}
          onClick={async () => {
            const result = await store.add(target, adding)
            if (!result.success) return alert(String(result.error))
            setAdding('')
            props.onChange()
          }}
        >
          {t('memory.add')}
        </button>
      </div>
    </section>
  )
}
