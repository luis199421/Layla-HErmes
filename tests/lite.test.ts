import { afterEach, describe, expect, it, vi } from 'vitest'
import { migrate } from '../src/hermes/db.ts'
import { buildSystemPrompt, runConversation } from '../src/hermes/agent.ts'
import { MemoryStore } from '../src/hermes/memory.ts'
import { ALL_TOOLS, toolDefinitions } from '../src/hermes/tools.ts'
import { makeFakeApi } from './fakeApi.ts'

afterEach(() => vi.useRealTimers())

async function promptSize(lite: boolean) {
  const { api } = await makeFakeApi()
  await migrate(api)
  const system = await buildSystemPrompt(api, await new MemoryStore(api).load(), ALL_TOOLS, Date.now(), { lite })
  return system.length + JSON.stringify(toolDefinitions(ALL_TOOLS, { lite })).length
}

describe('light mode for slow models (Streaming MoE)', () => {
  it('sends well under half as much per turn, with every tool still there', async () => {
    const full = await promptSize(false)
    const lite = await promptSize(true)
    expect(lite).toBeLessThan(full * 0.45)
    expect(toolDefinitions(ALL_TOOLS, { lite: true }).map((t) => t.function.name)).toEqual(ALL_TOOLS)
    // types and enums survive, descriptions do not
    const cron = toolDefinitions(['cronjob_manage'], { lite: true })[0].function.parameters as { properties: Record<string, { type: string; description?: string }> }
    expect(cron.properties.schedule).toEqual({ type: 'string' })
  })

  it('keeps the system prompt identical from minute to minute (prefix cache)', async () => {
    const { api } = await makeFakeApi()
    await migrate(api)
    const memory = await new MemoryStore(api).load()
    const started = new Date('2026-12-05T10:00:00').getTime()
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date('2026-12-05T10:00:00'))
    const a = await buildSystemPrompt(api, memory, ALL_TOOLS, started)
    vi.setSystemTime(new Date('2026-12-05T10:47:00'))
    const b = await buildSystemPrompt(api, memory, ALL_TOOLS, started)
    expect(a).toBe(b)
  })

  it('reports how long the model took to produce its first token', async () => {
    const { api } = await makeFakeApi(() => ({ content: 'hola' }))
    await migrate(api)
    let firstToken: number | null = null
    await runConversation({
      api, memory: await new MemoryStore(api).load(), history: [{ role: 'user', content: 'hi' }],
      state: { turnsSinceMemory: 0, itersSinceSkill: 0, todos: [], loadedSkills: [] }, sessionId: null, startedAt: Date.now(),
      onProgress: () => {}, onFirstToken: (ms) => (firstToken = ms), lite: true,
    })
    expect(firstToken).not.toBeNull()
    expect(firstToken!).toBeGreaterThanOrEqual(0)
  })
})
