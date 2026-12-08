// Loads the model when Hermes opens, before the user types.
//
// Layla loads the chat model on the first request that needs it, so Hermes sends one: the
// exact system prompt and tools the next turn will send, plus a short message, and stops
// as soon as the first token arrives. That loads the model and also leaves Hermes' prompt in
// Layla's prompt cache, so the user's first message only has to process their own words —
// which matters most with Streaming MoE, where reading the prompt takes minutes. Its time
// includes loading the weights, so it does not feed the speed profile (tuning.ts).
import { buildSystemPrompt, loadSettings, usableTools } from './agent.ts'
import { getSetting, setSetting, type Api } from './db.ts'
import type { MemoryStore } from './memory.ts'
import { toolDefinitions } from './tools.ts'

export interface WarmupResult {
  ok: boolean
  ms: number
  timedOut?: boolean
  error?: string
}

export async function preloadEnabled(api: Api) {
  return (await getSetting(api, 'model.preload')) !== 'false'
}

export async function preloadModel(opts: {
  api: Api
  memory: MemoryStore
  startedAt: number
  toolNames?: string[]
  signal?: AbortSignal
}): Promise<WarmupResult> {
  const { api } = opts
  const settings = await loadSettings(api)
  const toolNames = opts.toolNames ?? (await usableTools(api))
  const system = await buildSystemPrompt(api, opts.memory, toolNames, opts.startedAt, { lite: settings.lite })
  const tools = toolDefinitions(toolNames, { lite: settings.lite })
  const started = Date.now()
  const local = new AbortController()
  const follow = () => local.abort()
  opts.signal?.addEventListener('abort', follow, { once: true })
  let firstAt = 0
  let timedOut = false
  const timer = setTimeout(() => {
    timedOut = true
    local.abort()
  }, settings.firstTokenTimeoutMs)
  const stream = api.chat.completions.stream({
    messages: [
      { role: 'system', content: system },
      { role: 'user', content: 'Hi' },
    ],
    ...(tools.length ? { tools } : {}),
    signal: local.signal,
  })
  const first = () => {
    if (firstAt) return
    firstAt = Date.now()
    // Loaded and cached: stop generating (the SDK tells Layla to cancel).
    local.abort()
  }
  stream.on('chunk', first)
  stream.on('content', first)
  stream.on('reasoning', first)
  try {
    await stream.finalChatCompletion()
    if (!firstAt) firstAt = Date.now()
  } catch (error) {
    if (!firstAt) {
      const ms = Date.now() - started
      if (opts.signal?.aborted) return { ok: false, ms, error: 'Stopped.' }
      if (timedOut) return { ok: false, ms, timedOut: true, error: 'The model did not start in time.' }
      return { ok: false, ms, error: error instanceof Error ? error.message : String(error) }
    }
  } finally {
    clearTimeout(timer)
    opts.signal?.removeEventListener('abort', follow)
  }
  const ms = firstAt - started
  await setSetting(api, 'model.preload_ms', String(ms))
  await setSetting(api, 'model.preloaded_at', String(Date.now()))
  return { ok: true, ms }
}
