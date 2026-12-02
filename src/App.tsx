import { useEffect, useRef, useState } from 'react'
import './App.css'
import { layla, useHermes } from './ui/useHermes.ts'
import type { ChatMsg } from './hermes/sessions.ts'
import { SkillsView } from './ui/SkillsView.tsx'
import { MemoryView } from './ui/MemoryView.tsx'
import { StatusView } from './ui/StatusView.tsx'
import { HistoryDrawer } from './ui/HistoryDrawer.tsx'

type Tab = 'chat' | 'skills' | 'memory' | 'status'

const TABS: { id: Tab; label: string; icon: string }[] = [
  { id: 'chat', label: 'Chat', icon: '💬' },
  { id: 'skills', label: 'Skills', icon: '📚' },
  { id: 'memory', label: 'Memoria', icon: '🧠' },
  { id: 'status', label: 'Estado', icon: '⚙️' },
]

export default function App() {
  const hermes = useHermes()
  const [tab, setTab] = useState<Tab>('chat')
  const [showHistory, setShowHistory] = useState(false)

  return (
    <div className="app">
      <header className="topbar">
        <div className="brand">
          <span className="logo">☤</span>
          <div>
            <div className="title">Hermes</div>
            <div className="subtitle">
              {hermes.status.kind === 'thinking'
                ? 'pensando…'
                : hermes.status.kind === 'reviewing'
                  ? `aprendiendo (${hermes.status.label})…`
                  : 'agente que aprende solo'}
            </div>
          </div>
        </div>
        {tab === 'chat' && (
          <div className="top-actions">
            <button className="ghost" onClick={() => setShowHistory(true)} aria-label="Conversaciones">
              🕘
            </button>
            <button className="ghost" onClick={hermes.newChat} aria-label="Nueva conversación">
              ＋
            </button>
          </div>
        )}
      </header>

      <main className="content">
        {hermes.status.kind === 'loading' && <div className="empty">Cargando…</div>}
        {hermes.status.kind !== 'loading' && tab === 'chat' && <ChatView hermes={hermes} />}
        {hermes.status.kind !== 'loading' && tab === 'skills' && <SkillsView api={layla} />}
        {hermes.status.kind !== 'loading' && tab === 'memory' && <MemoryView api={layla} />}
        {hermes.status.kind !== 'loading' && tab === 'status' && <StatusView api={layla} appVersion={hermes.appVersion} toolsOk={hermes.toolsOk} />}
      </main>

      <nav className="tabs">
        {TABS.map((t) => (
          <button key={t.id} className={tab === t.id ? 'tab active' : 'tab'} onClick={() => setTab(t.id)}>
            <span>{t.icon}</span>
            <small>{t.label}</small>
          </button>
        ))}
      </nav>

      {showHistory && (
        <HistoryDrawer
          api={layla}
          currentId={hermes.session?.id ?? null}
          onClose={() => setShowHistory(false)}
          onOpen={(id) => {
            setShowHistory(false)
            void hermes.switchTo(id)
          }}
        />
      )}
    </div>
  )
}

function ChatView({ hermes }: { hermes: ReturnType<typeof useHermes> }) {
  const [text, setText] = useState('')
  const listRef = useRef<HTMLDivElement>(null)
  const messages = [...(hermes.session?.messages ?? []), ...hermes.draft]
  const busy = hermes.status.kind === 'thinking'

  useEffect(() => {
    listRef.current?.scrollTo({ top: listRef.current.scrollHeight })
  }, [messages.length, hermes.draft])

  const submit = () => {
    if (!text.trim() || busy) return
    void hermes.send(text)
    setText('')
  }

  return (
    <div className="chat">
      {!hermes.toolsOk && hermes.appVersion && (
        <div className="banner warn">
          Tu Layla ({hermes.appVersion}) no soporta herramientas: Hermes no podrá guardar memoria ni skills.
          Actualiza Layla a la versión 7.5 o superior.
        </div>
      )}
      <div className="messages" ref={listRef}>
        {messages.length === 0 && (
          <div className="empty">
            <div className="logo big">☤</div>
            <p>
              Soy Hermes Agent, portado a Layla. Recuerdo lo importante de ti entre conversaciones y escribo
              <b> skills</b> para hacer mejor las tareas que repites.
            </p>
            <p className="hint">Escribe <code>/nombre-de-skill</code> para cargar una skill.</p>
          </div>
        )}
        {messages.map((m, i) => (
          <Message key={i} m={m} />
        ))}
      </div>
      {hermes.status.kind === 'error' && <div className="banner error">{hermes.status.message}</div>}
      <div className="composer">
        <textarea
          value={text}
          placeholder="Escribe a Hermes…"
          rows={1}
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && !e.shiftKey) {
              e.preventDefault()
              submit()
            }
          }}
        />
        {busy || hermes.status.kind === 'reviewing' ? (
          <button className="send stop" onClick={hermes.stop} aria-label="Detener">
            ■
          </button>
        ) : (
          <button className="send" onClick={submit} disabled={!text.trim()} aria-label="Enviar">
            ➤
          </button>
        )}
      </div>
    </div>
  )
}

function Message({ m }: { m: ChatMsg }) {
  const [open, setOpen] = useState(false)
  if (m.role === 'tool') return <div className="tool-chip">{m.summary ?? m.toolName}</div>
  if (m.hidden) return <div className="notice">{m.content}</div>
  if (m.role === 'user') return <div className="bubble user">{m.summary ?? m.content}</div>
  if (!m.content && !m.reasoning) return m.tool_calls?.length ? null : <div className="bubble bot typing">…</div>
  return (
    <div className="bubble bot">
      {m.reasoning && (
        <button className="reasoning-toggle" onClick={() => setOpen(!open)}>
          {open ? '▾' : '▸'} razonamiento
        </button>
      )}
      {open && m.reasoning && <div className="reasoning">{m.reasoning}</div>}
      {m.content}
    </div>
  )
}
