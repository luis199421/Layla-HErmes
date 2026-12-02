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

export const layla = new LaylaSDK()

export type Status =
  | { kind: 'loading' }
  | { kind: 'idle' }
  | { kind: 'thinking' }
  | { kind: 'reviewing'; label: string }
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

  const openSession = useCallback(async (s: Session) => {
    // Memory is frozen into the prompt at session start, as in Hermes.
    memoryRef.current = await new MemoryStore(layla).load()
    sessionRef.current = s
    setSession({ ...s })
    setDraft([])
  }, [])

  useEffect(() => {
    ;(async () => {
      try {
        await migrate(layla)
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
      const label = pending.memory && pending.skills ? 'memoria y skills' : pending.memory ? 'memoria' : 'skills'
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
        if (result?.actions.length) {
          s.messages.push({
            role: 'assistant',
            hidden: true,
            content: `💾 Hermes aprendió de esta conversación:\n${result.actions.map((a) => `• ${a}`).join('\n')}`,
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

  const newChat = useCallback(async () => {
    stop()
    await openSession(await createSession(layla))
  }, [openSession, stop])

  const switchTo = useCallback(
    async (id: number) => {
      stop()
      const s = await getSession(layla, id)
      if (s) await openSession(s)
    },
    [openSession, stop],
  )

  return { session, draft, status, appVersion, toolsOk, send, stop, newChat, switchTo }
}
