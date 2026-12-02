// React state for one Hermes chat session: send a message, stream the reply, run the
// background review when a nudge comes due, and cancel that review if the user types again.
import { useCallback, useEffect, useRef, useState } from 'react'
import { LaylaAbortError, LaylaSDK } from '@layla-network/sdk'
import { getSetting, migrate, setSetting } from '../hermes/db.ts'
import { updateInstalledSkills } from '../hermes/hub.ts'
import { expandSlashSkill, loadSettings, runConversation, supportsTools } from '../hermes/agent.ts'
import { MemoryStore } from '../hermes/memory.ts'
import { runBackgroundReview } from '../hermes/review.ts'
import { createSession, getSession, latestSession, saveSession, type ChatMsg, type Session } from '../hermes/sessions.ts'
import { phoneLocale, resolveLang, setLang, t, type Key } from '../i18n.ts'

export const layla = new LaylaSDK()

export type Status =
  | { kind: 'loading' }
  | { kind: 'idle' }
  | { kind: 'thinking' }
  | { kind: 'reviewing'; label: Key }
  | { kind: 'error'; message: string }

export function useHermes() {
  const [session, setSession] = useState<Session | null>(null)
  const [draft, setDraft] = useState<ChatMsg[]>([])
  const [status, setStatus] = useState<Status>({ kind: 'loading' })
  const [appVersion, setAppVersion] = useState<string | null>(null)
  const [toolsOk, setToolsOk] = useState(true)
  const memoryRef = useRef<MemoryStore | null>(null)
  const turnAbort = useRef<AbortController | null>(null)
  const reviewAbort = useRef<AbortController | null>(null)
  const sessionRef = useRef<Session | null>(null)
  // Initialise once: a second run (React StrictMode, a remount) would load a stale copy of
  // the session over the one being used.
  const initStarted = useRef(false)

  const openSession = useCallback(async (s: Session) => {
    // Memory is frozen into the prompt at session start, as in Hermes.
    memoryRef.current = await new MemoryStore(layla).load()
    sessionRef.current = s
    setSession({ ...s })
    setDraft([])
  }, [])

  useEffect(() => {
    if (initStarted.current) return
    initStarted.current = true
    ;(async () => {
      try {
        await migrate(layla)
        // Language: follow the phone unless the user picked one in Status.
        setLang(resolveLang(await getSetting(layla, 'ui.language')))
        await setSetting(layla, 'ui.locale', phoneLocale())
        const ctx = await layla.contextual.getExecutionContext()
        setAppVersion(ctx.app_version)
        setToolsOk(supportsTools(ctx.app_version))
        const s = (await latestSession(layla)) ?? (await createSession(layla))
        await openSession(s)
        setStatus({ kind: 'idle' })
        // Daily: refresh skills installed from GitHub (network only, does not use the model).
        const last = Number(await getSetting(layla, 'hub.checked_at')) || 0
        if (Date.now() - last > 24 * 3_600_000) {
          await setSetting(layla, 'hub.checked_at', String(Date.now()))
          void updateInstalledSkills(layla).catch((e) => console.warn('Skill update check failed:', e))
        }
      } catch (error) {
        setStatus({ kind: 'error', message: error instanceof Error ? error.message : String(error) })
      }
    })()
  }, [openSession])

  const persist = useCallback(async (s: Session) => {
    await saveSession(layla, s)
    if (sessionRef.current?.id === s.id) setSession({ ...s })
  }, [])

  const review = useCallback(
    async (s: Session) => {
      const pending = s.state.pendingReview
      if (!pending) return
      const controller = new AbortController()
      reviewAbort.current = controller
      const label: Key = pending.memory && pending.skills ? 'review.both' : pending.memory ? 'review.memory' : 'review.skills'
      setStatus({ kind: 'reviewing', label })
      try {
        const result = await runBackgroundReview({
          api: layla,
          history: s.messages,
          state: s.state,
          sessionId: s.id,
          startedAt: s.created_at,
          memoryDue: pending.memory,
          skillDue: pending.skills,
          signal: controller.signal,
        })
        s.state.pendingReview = undefined
        s.state.turnsSinceReview = 0
        if (result?.actions.length) {
          s.messages.push({
            role: 'assistant',
            hidden: true,
            content: `${t('learned')}\n${result.actions.map((a) => `• ${a}`).join('\n')}`,
          })
        }
        await persist(s)
      } catch (error) {
        // Interrupted: pendingReview stays set and the background task finishes it later.
        if (!(error instanceof LaylaAbortError) && !controller.signal.aborted) console.warn('Review failed:', error)
      } finally {
        if (reviewAbort.current === controller) reviewAbort.current = null
        setStatus((st) => (st.kind === 'reviewing' ? { kind: 'idle' } : st))
      }
    },
    [persist],
  )

  const send = useCallback(
    async (text: string) => {
      const s = sessionRef.current
      if (!s || !text.trim() || turnAbort.current) return
      // cancel_background_review_for_live_turn: the user's turn wins the single on-device model.
      reviewAbort.current?.abort()
      const settings = await loadSettings(layla)
      const content = await expandSlashSkill(layla, text.trim(), s.state)
      s.messages.push({ role: 'user', content, ...(content !== text.trim() ? { summary: text.trim() } : {}) })
      s.state.turnsSinceReview = (s.state.turnsSinceReview ?? 0) + 1
      await persist(s)

      const controller = new AbortController()
      turnAbort.current = controller
      setStatus({ kind: 'thinking' })
      let added: ChatMsg[] = []
      try {
        const result = await runConversation({
          api: layla,
          memory: memoryRef.current ?? (await new MemoryStore(layla).load()),
          history: s.messages,
          state: s.state,
          sessionId: s.id,
          startedAt: s.created_at,
          toolNames: toolsOk ? undefined : [],
          signal: controller.signal,
          onProgress: (msgs) => {
            added = msgs
            setDraft(msgs.map((m) => ({ ...m })))
          },
          ...settings,
        })
        added = result.added
        if (result.memoryReviewDue || result.skillReviewDue) {
          s.state.pendingReview = {
            memory: result.memoryReviewDue || !!s.state.pendingReview?.memory,
            skills: result.skillReviewDue || !!s.state.pendingReview?.skills,
          }
        }
        setStatus({ kind: 'idle' })
      } catch (error) {
        if (error instanceof LaylaAbortError || controller.signal.aborted) setStatus({ kind: 'idle' })
        else setStatus({ kind: 'error', message: error instanceof Error ? error.message : String(error) })
      } finally {
        turnAbort.current = null
        s.messages.push(...added.filter((m) => m.content || m.tool_calls?.length || m.role === 'tool'))
        setDraft([])
        await persist(s)
      }
      if (s.state.pendingReview && !controller.signal.aborted) void review(s)
    },
    [persist, review, toolsOk],
  )

  const stop = useCallback(() => {
    turnAbort.current?.abort()
    reviewAbort.current?.abort()
  }, [])

  /**
   * Port addition, to make Hermes more self-improving on a phone where chats are short:
   * when a conversation with real back-and-forth ends (new chat, switching, leaving the
   * app), it gets a full memory + skills review even if the nudge counters were not due.
   */
  const markEnded = useCallback(async (s: Session | null) => {
    if (!s || s.state.pendingReview || (s.state.turnsSinceReview ?? 0) < 2) return false
    if ((await getSetting(layla, 'review.on_session_end')) === 'false') return false
    s.state.pendingReview = { memory: true, skills: true }
    await saveSession(layla, s)
    return true
  }, [])

  const leaveSession = useCallback(
    async (next: Session) => {
      const previous = sessionRef.current
      stop()
      await markEnded(previous)
      await openSession(next)
      // Learn from the conversation that just ended while the user reads the new one.
      if (previous && previous.id !== next.id && previous.state.pendingReview) void review(previous)
    },
    [markEnded, openSession, review, stop],
  )

  const newChat = useCallback(async () => {
    await leaveSession(await createSession(layla))
  }, [leaveSession])

  const switchTo = useCallback(
    async (id: number) => {
      const s = await getSession(layla, id)
      if (s) await leaveSession(s)
    },
    [leaveSession],
  )

  // Leaving Layla: flag the conversation so the background task reviews it.
  useEffect(() => {
    const onHide = () => {
      if (document.visibilityState === 'hidden' && !turnAbort.current) void markEnded(sessionRef.current)
    }
    document.addEventListener('visibilitychange', onHide)
    return () => document.removeEventListener('visibilitychange', onHide)
  }, [markEnded])

  return { session, draft, status, appVersion, toolsOk, send, stop, newChat, switchTo }
}
