import { useEffect, useRef, useState } from 'react'
import './App.css'
import { layla, useHermes } from './ui/useHermes.ts'
import type { ChatMsg } from './hermes/sessions.ts'
import { SkillsView } from './ui/SkillsView.tsx'
import { MemoryView } from './ui/MemoryView.tsx'
import { StatusView } from './ui/StatusView.tsx'
import { HistoryDrawer } from './ui/HistoryDrawer.tsx'
import { useT, type Key } from './i18n.ts'
import { recommendedModel } from './hermes/model.ts'
import { setSetting } from './hermes/db.ts'
import { DEFAULTS, loadSettings } from './hermes/agent.ts'
import { openExternal } from './ui/openExternal.ts'
import { Markdown } from './ui/Markdown.tsx'

type Tab = 'chat' | 'skills' | 'memory' | 'status'

const TABS: { id: Tab; label: Key; icon: string }[] = [
  { id: 'chat', label: 'tab.chat', icon: '💬' },
  { id: 'skills', label: 'tab.skills', icon: '📚' },
  { id: 'memory', label: 'tab.memory', icon: '🧠' },
  { id: 'status', label: 'tab.status', icon: '⚙️' },
]

export default function App() {
  const hermes = useHermes()
  const t = useT()
  // Count the seconds while thinking, to show how long the model has been at it.
  const since = hermes.status.kind === 'thinking' || hermes.status.kind === 'warming' ? hermes.status.since : null
  const [elapsed, setElapsed] = useState<{ since: number; s: number } | null>(null)
  useEffect(() => {
    if (since === null) return
    const timer = setInterval(() => setElapsed({ since, s: Math.round((Date.now() - since) / 1000) }), 1000)
    return () => clearInterval(timer)
  }, [since])
  const thinkingFor = elapsed && elapsed.since === since ? elapsed.s : 0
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
                ? thinkingFor >= 10
                  ? t('status.thinkingFor', { s: thinkingFor })
                  : t('status.thinking')
                : hermes.status.kind === 'reviewing'
                  ? t('status.reviewing', { what: t(hermes.status.label) })
                  : hermes.status.kind === 'cron'
                    ? t('status.cronRunning', { name: hermes.status.name })
                    : hermes.status.kind === 'recovering'
                      ? t('status.recovering')
                      : hermes.status.kind === 'warming'
                        ? t('status.warming', { s: thinkingFor })
                        : t('status.idle')}
            </div>
          </div>
        </div>
        {tab === 'chat' && (
          <div className="top-actions">
            <button className="ghost" onClick={() => setShowHistory(true)} aria-label={t('aria.history')}>
              🕘
            </button>
            <button className="ghost" onClick={hermes.newChat} aria-label={t('aria.newChat')}>
              ＋
            </button>
          </div>
        )}
      </header>

      <main className="content">
        {hermes.status.kind === 'loading' && <div className="empty">{t('loading')}</div>}
        {hermes.status.kind !== 'loading' && tab === 'chat' && <ChatView hermes={hermes} />}
        {hermes.status.kind !== 'loading' && tab === 'skills' && <SkillsView api={layla} />}
        {hermes.status.kind !== 'loading' && tab === 'memory' && <MemoryView api={layla} />}
        {hermes.status.kind !== 'loading' && tab === 'status' && <StatusView
            api={layla}
            appVersion={hermes.appVersion}
            toolsOk={hermes.toolsOk}
            onRunCron={() => void hermes.runCronTick()}
            activity={hermes.status.kind}
            onOpenSession={(id) => {
              setTab('chat')
              void hermes.switchTo(id)
            }}
          />}
      </main>

      <nav className="tabs">
        {TABS.map((item) => (
          <button key={item.id} className={tab === item.id ? 'tab active' : 'tab'} onClick={() => setTab(item.id)}>
            <span>{item.icon}</span>
            <small>{t(item.label)}</small>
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
  const t = useT()
  const [text, setText] = useState('')
  const listRef = useRef<HTMLDivElement>(null)
  const messages = [...(hermes.session?.messages ?? []), ...hermes.draft]
  const busy = hermes.status.kind === 'thinking' || hermes.status.kind === 'recovering'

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
        <div className="banner warn">{t('chat.oldLayla', { version: hermes.appVersion })}</div>
      )}
      <div className="messages" ref={listRef}>
        {messages.length === 0 && (
          <div className="empty">
            <div className="logo big">☤</div>
            <p>{t('chat.intro')}</p>
            <p className="hint">{t('chat.slashHint')}</p>
          </div>
        )}
        {messages.map((m, i) => (
          <Message key={i} m={m} />
        ))}
      </div>
      {hermes.status.kind === 'error' && <div className="banner error">{hermes.status.message}</div>}
      {hermes.status.kind === 'slowModel' && (
        <div className="banner warn model-card">
          <b>{t('model.slowTitle')}</b>
          <p>
            {t('model.slowBody', {
              time: hermes.status.seconds >= 120 ? `${Math.round(hermes.status.seconds / 60)} min` : `${hermes.status.seconds} s`,
            })}
          </p>
          <div className="row wrap">
            <button
              className="primary"
              onClick={async () => {
                const current = (await loadSettings(layla)).firstTokenTimeoutMs || DEFAULTS.firstTokenTimeoutMs
                await setSetting(layla, 'agent.first_token_timeout_ms', String(current * 2))
                void hermes.retryLast()
              }}
            >
              {t('model.waitLonger')}
            </button>
            <button className="chip" onClick={() => void hermes.retryLast()}>
              {t('model.retry')}
            </button>
          </div>
        </div>
      )}
      {hermes.status.kind === 'noModel' && (
        <NoModelCard error={hermes.status.error} tried={hermes.status.tried} onRetry={() => void hermes.retryLast()} />
      )}
      <div className="composer">
        <textarea
          value={text}
          placeholder={t('chat.placeholder')}
          rows={1}
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && !e.shiftKey) {
              e.preventDefault()
              submit()
            }
          }}
        />
        {busy || hermes.status.kind === 'reviewing' || hermes.status.kind === 'cron' ? (
          <button className="send stop" onClick={hermes.stop} aria-label={t('aria.stop')}>
            ■
          </button>
        ) : (
          <button className="send" onClick={submit} disabled={!text.trim()} aria-label={t('aria.send')}>
            ➤
          </button>
        )}
      </div>
    </div>
  )
}

function Message({ m }: { m: ChatMsg }) {
  const t = useT()
  const [open, setOpen] = useState(false)
  if (m.role === 'tool') return <div className="tool-chip">{m.summary ?? m.toolName}</div>
  if (m.hidden) return <div className="notice">{m.content}</div>
  if (m.role === 'user') return <div className="bubble user">{m.summary ?? m.content}</div>
  if (!m.content && !m.reasoning) return m.tool_calls?.length ? null : <div className="bubble bot typing">…</div>
  return (
    <div className="bubble bot">
      {m.reasoning && (
        <button className="reasoning-toggle" onClick={() => setOpen(!open)}>
          {open ? '▾' : '▸'} {t('chat.reasoning')}
        </button>
      )}
      {open && m.reasoning && <div className="reasoning">{m.reasoning}</div>}
      <Markdown text={m.content} />
    </div>
  )
}

function NoModelCard(props: { error?: string; tried: string[]; onRetry: () => void }) {
  const t = useT()
  const [copied, setCopied] = useState(false)
  const memory = (navigator as Navigator & { deviceMemory?: number }).deviceMemory
  const model = recommendedModel(memory)
  return (
    <div className="banner warn model-card">
      <b>{t('model.missingTitle')}</b>
      <p>{t('model.missingBody')}</p>
      <ol>
        <li>{t('model.step1', { name: model.name, size: model.sizeGb })}</li>
        <li>{t('model.step2')}</li>
        <li>{t('model.step3')}</li>
      </ol>
      <div className="row wrap">
        <button className="primary" onClick={() => openExternal(model.url)}>
          {t('model.download', { name: model.name })}
        </button>
        <button
          className="chip"
          onClick={async () => {
            try {
              await navigator.clipboard.writeText(model.url)
              setCopied(true)
            } catch {
              window.prompt('', model.url)
            }
          }}
        >
          {copied ? t('model.copied') : t('model.copy')}
        </button>
        <button className="chip" onClick={props.onRetry}>
          {t('model.retry')}
        </button>
      </div>
      {props.tried.length > 0 && <small>{t('model.tried', { names: props.tried.join(', ') })}</small>}
      {props.error && <small>{t('model.error', { message: props.error })}</small>}
    </div>
  )
}
