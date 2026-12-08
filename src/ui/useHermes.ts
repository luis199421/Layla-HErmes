// React state for one Hermes chat session: send a message, stream the reply, run the
// background review when a nudge comes due, and cancel that review if the user types again.
import { useCallback, useEffect, useRef, useState } from 'react'
import { LaylaAbortError, LaylaSDK } from '@layla-network/sdk'
import { getSetting, logActivity, migrate, setSetting } from '../hermes/db.ts'
import { updateInstalledSkills } from '../hermes/hub.ts'
import { ModelTimeoutError, expandSlashSkill, loadSettings, runConversation, supportsTools } from '../hermes/agent.ts'
import { MemoryStore } from '../hermes/memory.ts'
import { runBackgroundReview } from '../hermes/review.ts'
import { createSession, getSession, latestSession, saveSession, type ChatMsg, type Session } from '../hermes/sessions.ts'
import { phoneLocale, resolveLang, setLang, t, type Key } from '../i18n.ts'
import { dueJobs } from '../hermes/cron.ts'
import { runCronJob } from '../hermes/cronRunner.ts'
import { ensureBackgroundTask } from './backgroundTask.ts'
import { applyEngineChoice, recoverModel } from '../hermes/model.ts'
import { preloadEnabled, preloadModel } from '../hermes/warmup.ts'
import { autoTune } from '../hermes/tuning.ts'
import { loadUpstreamOverride, syncUpstream } from '../hermes/upstreamSync.ts'
import { isFetchBlocked, noteFetchBlocked, pageOrigin, queueNetJob } from '../hermes/net.ts'
import type { Session as HermesSession } from '../hermes/sessions.ts'

export const layla = new LaylaSDK()

export type Status =
  | { kind: 'loading' }
  | { kind: 'idle' }
  | { kind: 'thinking'; since: number }
  | { kind: 'reviewing'; label: Key }
  | { kind: 'cron'; name: string }
  | { kind: 'recovering' }
  | { kind: 'warming'; since: number }
  | { kind: 'noModel'; error?: string; tried: string[] }
  | { kind: 'slowModel'; seconds: number }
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
  const cronAbort = useRef<AbortController | null>(null)
  const warmAbort = useRef<AbortController | null>(null)
  const [ready, setReady] = useState(false)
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

  /** Loads the model in the background; a message from the user cancels it. */
  const warmUp = useCallback(async (s: Session, withTools: boolean) => {
    const controller = new AbortController()
    warmAbort.current = controller
    setStatus({ kind: 'warming', since: Date.now() })
    try {
      const memory = memoryRef.current ?? (await new MemoryStore(layla).load())
      let result = await preloadModel({ api: layla, memory, startedAt: s.created_at, toolNames: withTools ? undefined : [], signal: controller.signal })
      if (!result.ok && !result.timedOut && !controller.signal.aborted) {
        // Nothing answered: look for an engine that works, as a failed turn would.
        const recovery = await recoverModel(layla)
        if (recovery.recovered && !controller.signal.aborted) {
          result = await preloadModel({ api: layla, memory, startedAt: s.created_at, toolNames: withTools ? undefined : [], signal: controller.signal })
        } else if (!controller.signal.aborted) {
          setStatus({ kind: 'noModel', error: recovery.error ?? result.error, tried: recovery.tried })
          return
        }
      }
      if (result.ok) await logActivity(layla, 'model', `Model loaded in ${Math.round(result.ms / 1000)} s.`)
    } catch (error) {
      console.warn('Model preload failed:', error)
    } finally {
      if (warmAbort.current === controller) warmAbort.current = null
      setStatus((st) => (st.kind === 'warming' ? { kind: 'idle' } : st))
    }
  }, [])

  useEffect(() => {
    if (initStarted.current) return
    initStarted.current = true
    ;(async () => {
      try {
        await migrate(layla)
        // Prompts synced earlier from the official Hermes Agent repository, and the engine choice.
        await loadUpstreamOverride(layla)
        await applyEngineChoice(layla)
        // Language: follow the phone unless the user picked one in Status.
        setLang(resolveLang(await getSetting(layla, 'ui.language')))
        await setSetting(layla, 'ui.locale', phoneLocale())
        const ctx = await layla.contextual.getExecutionContext()
        setAppVersion(ctx.app_version)
        setToolsOk(supportsTools(ctx.app_version))
        const s = (await latestSession(layla)) ?? (await createSession(layla))
        await openSession(s)
        setStatus({ kind: 'idle' })
        setReady(true)
        // Load the model now (and cache Hermes' prompt in Layla) so the first reply comes sooner.
        if (supportsTools(ctx.app_version) && (await preloadEnabled(layla))) void warmUp(s, supportsTools(ctx.app_version))
        // Single-file install: give Layla a task.js so cron jobs also run while Hermes is closed.
        void ensureBackgroundTask(layla)
        // Remember how this copy was installed: the background task downloads new builds for file installs.
        await setSetting(layla, 'app.install', pageOrigin() === 'file://' ? 'file' : 'web')
        // Once a day: pick up new prompts from NousResearch/hermes-agent on GitHub. If Layla blocks
        // this screen's connections, the background task does it instead.
        void syncUpstream(layla).catch(async (e) => {
          console.warn('Hermes Agent update check failed:', e)
          if (isFetchBlocked(e)) {
            await noteFetchBlocked(layla)
            await queueNetJob(layla, 'upstream_sync')
            await queueNetJob(layla, 'app_update')
          }
        })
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
  }, [openSession, warmUp])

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

  /**
   * Runs the model on the session as it is (the last message is the user's). If the model
   * fails without producing anything, Hermes looks for an engine that answers, retries
   * once, and otherwise shows how to load a model in Layla.
   */
  const performTurn = useCallback(
    async (s: HermesSession) => {
      let settings = await loadSettings(layla)
      const controller = new AbortController()
      /** Slow models (Streaming MoE): switch to light mode once and say so in the chat. */
      const enableLite = async (seconds: number) => {
        await setSetting(layla, 'agent.lite', 'true')
        settings = { ...settings, lite: true }
        s.messages.push({ role: 'assistant', hidden: true, content: t('model.liteOn', { s: seconds }) })
      }
      turnAbort.current = controller
      const attempt = async () => {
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
            onFirstToken: (ms) => {
              void setSetting(layla, 'model.first_token_ms', String(ms))
              // Speed profile: lighter prompt and shorter history for slow models, fuller for fast ones.
              void autoTune(layla, ms).then((profile) => {
                if (profile?.lite && !settings.lite) s.messages.push({ role: 'assistant', hidden: true, content: t('model.liteOn', { s: Math.round(ms / 1000) }) })
              })
            },
            ...settings,
          })
          if (result.memoryReviewDue || result.skillReviewDue) {
            s.state.pendingReview = {
              memory: result.memoryReviewDue || !!s.state.pendingReview?.memory,
              skills: result.skillReviewDue || !!s.state.pendingReview?.skills,
            }
          }
          return { ok: true as const, added: result.added }
        } catch (error) {
          return { ok: false as const, added, error }
        }
      }

      setStatus({ kind: 'thinking', since: Date.now() })
      let outcome = await attempt()
      const producedNothing = (r: typeof outcome) => !r.added.some((m) => m.content.trim() || m.tool_calls?.length)
      // A model that is loaded but slow (Streaming MoE reading thousands of prompt tokens)
      // is not a missing model: retry once in light mode, then say it is slow.
      if (!outcome.ok && outcome.error instanceof ModelTimeoutError && !controller.signal.aborted) {
        if (!settings.lite) {
          await enableLite(Math.round(settings.firstTokenTimeoutMs / 1000))
          setDraft([])
          setStatus({ kind: 'thinking', since: Date.now() })
          outcome = await attempt()
        }
        if (!outcome.ok && outcome.error instanceof ModelTimeoutError && !controller.signal.aborted) {
          setStatus({ kind: 'slowModel', seconds: Math.round(settings.firstTokenTimeoutMs / 1000) })
          turnAbort.current = null
          setDraft([])
          await persist(s)
          return
        }
      }
      if (!outcome.ok && !controller.signal.aborted && producedNothing(outcome)) {
        setDraft([])
        setStatus({ kind: 'recovering' })
        const recovery = await recoverModel(layla)
        if (recovery.recovered && !controller.signal.aborted) {
          setStatus({ kind: 'thinking', since: Date.now() })
          outcome = await attempt()
        }
        if (!outcome.ok && !controller.signal.aborted && producedNothing(outcome)) {
          const message = outcome.error instanceof Error ? outcome.error.message : String(outcome.error ?? '')
          setStatus({ kind: 'noModel', error: recovery.error ?? message, tried: recovery.tried })
        }
      }
      if (outcome.ok || controller.signal.aborted) setStatus({ kind: 'idle' })
      else if (!producedNothing(outcome)) {
        setStatus({ kind: 'error', message: outcome.error instanceof Error ? outcome.error.message : String(outcome.error) })
      }
      turnAbort.current = null
      s.messages.push(...outcome.added.filter((m) => m.content || m.tool_calls?.length || m.role === 'tool'))
      setDraft([])
      await persist(s)
      if (s.state.pendingReview && !controller.signal.aborted && outcome.ok) void review(s)
    },
    [persist, review, toolsOk],
  )

  const send = useCallback(
    async (text: string) => {
      const s = sessionRef.current
      if (!s || !text.trim() || turnAbort.current) return
      // cancel_background_review_for_live_turn: the user's turn wins the single on-device model.
      warmAbort.current?.abort()
      reviewAbort.current?.abort()
      cronAbort.current?.abort()
      const content = await expandSlashSkill(layla, text.trim(), s.state)
      s.messages.push({ role: 'user', content, ...(content !== text.trim() ? { summary: text.trim() } : {}) })
      s.state.turnsSinceReview = (s.state.turnsSinceReview ?? 0) + 1
      await persist(s)
      await performTurn(s)
    },
    [performTurn, persist],
  )

  /** "Retry" after loading a model: answers the last message again. */
  const retryLast = useCallback(async () => {
    const s = sessionRef.current
    if (!s || turnAbort.current) return
    warmAbort.current?.abort()
    if (s.messages.filter((m) => !m.hidden).at(-1)?.role !== 'user') {
      setStatus({ kind: 'idle' })
      return
    }
    await performTurn(s)
  }, [performTurn])

  const stop = useCallback(() => {
    turnAbort.current?.abort()
    reviewAbort.current?.abort()
    cronAbort.current?.abort()
  }, [])

  // Cron while the app is open: when Hermes is free, run one due job at a time. Jobs that
  // came due while Layla was closed catch up here on launch. The background task does the
  // same when the app is closed; a lease in the database keeps them from running a job twice.
  const cronBusy = useRef(false)
  const runCronTick = useCallback(async () => {
    if (cronBusy.current || turnAbort.current || reviewAbort.current) return
    cronBusy.current = true
    try {
      const [job] = await dueJobs(layla)
      if (!job || turnAbort.current || reviewAbort.current) return
      const controller = new AbortController()
      cronAbort.current = controller
      const name = job.name ?? job.prompt.slice(0, 40)
      setStatus({ kind: 'cron', name })
      const visible = document.visibilityState === 'visible'
      const result = await runCronJob(layla, job, { signal: controller.signal, notify: !visible })
      if (result.status === 'ok' || result.status === 'error') {
        const current = sessionRef.current
        if (current && visible) {
          current.messages.push({
            role: 'assistant',
            hidden: true,
            content: `${t('cron.delivered', { name })}\n${result.output}`,
          })
          await persist(current)
        }
      }
    } catch (error) {
      console.warn('Cron tick failed:', error)
    } finally {
      cronAbort.current = null
      cronBusy.current = false
      setStatus((st) => (st.kind === 'cron' ? { kind: 'idle' } : st))
    }
  }, [persist])

  useEffect(() => {
    if (!ready) return
    // runCronTick is async: its setState calls happen after awaits.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    void runCronTick()
    const timer = setInterval(() => void runCronTick(), 30_000)
    const onVisible = () => {
      if (document.visibilityState === 'visible') void runCronTick()
    }
    document.addEventListener('visibilitychange', onVisible)
    return () => {
      clearInterval(timer)
      document.removeEventListener('visibilitychange', onVisible)
    }
  }, [ready, runCronTick])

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

  return { session, draft, status, appVersion, toolsOk, send, stop, newChat, switchTo, runCronTick, retryLast }
}
