import { describe, expect, it } from 'vitest'
import { getSetting, migrate, setSetting } from '../src/hermes/db.ts'
import { buildSystemPrompt, loadSettings } from '../src/hermes/agent.ts'
import { MemoryStore } from '../src/hermes/memory.ts'
import { autoTune, guessFamily, profileFor, recommendedSettings } from '../src/hermes/tuning.ts'
import { preloadModel } from '../src/hermes/warmup.ts'
import { makeFakeApi } from './fakeApi.ts'

async function setup(responder?: Parameters<typeof makeFakeApi>[0]) {
  const fake = await makeFakeApi(responder)
  await migrate(fake.api)
  return fake
}

describe('speed profile', () => {
  it('picks lighter settings for slower models', () => {
    expect(profileFor(5_000)).toMatchObject({ id: 'fast', lite: false, historyChars: 12_000 })
    expect(profileFor(40_000)).toMatchObject({ id: 'medium', lite: false, historyChars: 8_000 })
    expect(profileFor(240_000)).toMatchObject({ id: 'slow', lite: true, historyChars: 6_000, firstTokenTimeoutMs: 720_000 })
  })

  it('goes slower at once, faster only after three fast turns', async () => {
    const { api } = await setup()
    expect((await autoTune(api, 200_000))?.id).toBe('slow')
    expect((await loadSettings(api)).lite).toBe(true)
    expect(await autoTune(api, 4_000)).toBeNull()
    expect(await autoTune(api, 4_000)).toBeNull()
    expect((await autoTune(api, 4_000))?.id).toBe('fast')
    const s = await loadSettings(api)
    expect(s.lite).toBe(false)
    expect(s.historyChars).toBe(12_000)
  })

  it('leaves the settings alone when the user turned it off', async () => {
    const { api } = await setup()
    await setSetting(api, 'agent.auto_tune', 'false')
    expect(await autoTune(api, 300_000)).toBeNull()
    expect(await getSetting(api, 'agent.lite')).toBeNull()
  })
})

describe('recommended Layla settings', () => {
  it('recognises the model from the engine name and gives its card values', () => {
    expect(guessFamily('Qwen4-35B-A3B-UD-Q3_K_XL')).toBe('qwen-moe')
    expect(guessFamily('BigMoeOnEdge')).toBe('qwen-moe')
    expect(guessFamily('NousResearch_Hermes-4-14B-Q4_K_M')).toBe('hermes4')
    expect(guessFamily('Local GGUF')).toBe('other')
    const qwen = Object.fromEntries(recommendedSettings('qwen-moe', true).values)
    expect(qwen).toMatchObject({ Engine: 'Streaming MoE', Context: '8192', Temperature: '0.7', 'Top P': '0.8', 'Top K': '20' })
    expect(Object.fromEntries(recommendedSettings('hermes4', false).values)).toMatchObject({ Context: '16384', Temperature: '0.6', 'Top P': '0.95' })
  })
})

describe('model preload', () => {
  it('sends the same system prompt and tools as a real turn and stops at the first token', async () => {
    const { api, requests } = await setup(() => ({ content: 'Hello! How can I help?' }))
    const memory = await new MemoryStore(api).load()
    const startedAt = Date.now()
    const result = await preloadModel({ api, memory, startedAt })
    expect(result.ok).toBe(true)
    expect(requests).toHaveLength(1)
    expect(requests[0].messages[0]).toEqual({ role: 'system', content: await buildSystemPrompt(api, memory, requests[0].tools, startedAt) })
    expect(requests[0].tools).toContain('memory')
    expect(await getSetting(api, 'model.preload_ms')).not.toBeNull()
  })

  it('reports a model that does not answer', async () => {
    const { api } = await setup()
    ;(api.chat.completions as unknown as { stream: () => unknown }).stream = () => ({
      on() {
        return this
      },
      finalChatCompletion: async () => {
        throw new Error('No model loaded')
      },
    })
    const result = await preloadModel({ api, memory: await new MemoryStore(api).load(), startedAt: Date.now() })
    expect(result).toMatchObject({ ok: false, error: 'No model loaded' })
  })
})
