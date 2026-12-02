import { afterEach, describe, expect, it, vi } from 'vitest'
import { moduleConstants } from '../src/hermes/pyconst.ts'
import { migrate } from '../src/hermes/db.ts'
import { syncUpstream, loadUpstreamOverride, upstreamState } from '../src/hermes/upstreamSync.ts'
import { prompt, setUpstreamOverride, activeUpstreamCommit } from '../src/hermes/prompts.ts'
import { toolDefinitions } from '../src/hermes/tools.ts'
import { rankEngines, recommendedModel, recoverModel, RECOMMENDED } from '../src/hermes/model.ts'
import { makeFakeApi } from './fakeApi.ts'

afterEach(() => {
  vi.unstubAllGlobals()
  setUpstreamOverride({}, null)
})

describe('Python constant reader', () => {
  it('reads strings, concatenation, names, dicts and skips what it cannot read', () => {
    const env = moduleConstants(`
import os
A = "one " 'two'
B = (
    "three\\n"   # comment
    + A
)
C: str = r"raw\\n" + '''tri
ple''' + """x"""
D = {"name": "memory", "description": ("desc " + A), "fn": some_call(), "n": 3}
E = f"skip {A}"
F = some_function()
G = "after skipped ones \\u00e9"
def H():
    return "not a constant"
I = A + "+" + G
`)
    expect(env.A).toBe('one two')
    expect(env.B).toBe('three\none two')
    expect(env.C).toBe('raw\\ntri\npleX'.replace('X', 'x'))
    expect(env.D).toEqual({ name: 'memory', description: 'desc one two', n: 3 })
    expect(env.E).toBeUndefined()
    expect(env.F).toBeUndefined()
    expect(env.G).toBe('after skipped ones é')
    expect(env.I).toBe('one two+after skipped ones é')
  })
})

const PY = {
  'agent/prompt_builder.py': `DEFAULT_AGENT_IDENTITY = ("You are Hermes Agent, NEW identity.")\nSESSION_SEARCH_GUIDANCE = "search guidance v2"\nSKILLS_GUIDANCE = "skills guidance v2"\n`,
  'agent/background_review.py': `_BLOCK = "routing "\n_MEMORY_REVIEW_PROMPT = ("Review memory v2 " + _BLOCK)\n_SKILL_REVIEW_PROMPT = "Review skill v2"\n_COMBINED_REVIEW_PROMPT = "Review Memory and skills v2"\n`,
  'tools/memory_tool.py': `MEMORY_SCHEMA = {"name": "memory", "description": ("Save durable memory facts v2."), "parameters": build()}\n`,
  'tools/todo_tool.py': `TODO_SCHEMA = {"name": "todo_list", "description": "Track tasks v2"}\n`,
}

function mockGithub(sha: string, files = PY) {
  const calls: string[] = []
  vi.stubGlobal('fetch', async (url: string) => {
    calls.push(url)
    const ok = (body: string) => ({ ok: true, status: 200, json: async () => JSON.parse(body), text: async () => body })
    if (url === 'https://api.github.com/repos/NousResearch/hermes-agent/commits/main') return ok(JSON.stringify({ sha }))
    const m = new RegExp(`raw\\.githubusercontent\\.com/NousResearch/hermes-agent/${sha}/(.+)$`).exec(url)
    if (m && m[1] in files) return ok(files[m[1] as keyof typeof files])
    return { ok: false, status: 404, json: async () => ({}), text: async () => '' }
  })
  return calls
}

describe('updating Hermes from GitHub inside the app', () => {
  it('downloads the new prompts, applies them at once, and keeps them across launches', async () => {
    const { api } = await makeFakeApi()
    await migrate(api)
    mockGithub('a'.repeat(40))
    const result = await syncUpstream(api, { force: true })
    expect(result.status).toBe('updated')
    expect(result.changed.length).toBe(8) // every test prompt differs from the built-in text
    expect(prompt('DEFAULT_AGENT_IDENTITY')).toBe('You are Hermes Agent, NEW identity.')
    expect(prompt('MEMORY_REVIEW_PROMPT')).toBe('Review memory v2 routing ')
    expect(toolDefinitions(['memory'])[0].function.description).toBe('Save durable memory facts v2.')
    expect(activeUpstreamCommit()).toBe('a'.repeat(40))
    // next launch: loaded from the database
    setUpstreamOverride({}, null)
    expect(prompt('SKILLS_GUIDANCE')).not.toBe('skills guidance v2')
    await loadUpstreamOverride(api)
    expect(prompt('SKILLS_GUIDANCE')).toBe('skills guidance v2')
    expect((await upstreamState(api)).source).toBe('synced')
  })

  it('does nothing when already current, and checks at most once a day', async () => {
    const { api } = await makeFakeApi()
    await migrate(api)
    mockGithub('b'.repeat(40))
    await syncUpstream(api, { force: true })
    const calls = mockGithub('b'.repeat(40))
    expect((await syncUpstream(api, { force: true })).status).toBe('up_to_date')
    // a new commit with the same text reports no changes
    mockGithub('d'.repeat(40))
    expect((await syncUpstream(api, { force: true })).changed).toEqual([])
    mockGithub('b'.repeat(40))
    expect(calls).toHaveLength(1) // only the commit check, no downloads
    expect((await syncUpstream(api)).status).toBe('skipped')
  })

  it('keeps the built-in text for any prompt upstream no longer provides or that fails the sanity check', async () => {
    const { api } = await makeFakeApi()
    await migrate(api)
    mockGithub('c'.repeat(40), { ...PY, 'agent/prompt_builder.py': 'DEFAULT_AGENT_IDENTITY = "broken"\n' })
    const result = await syncUpstream(api, { force: true })
    expect(result.missing).toEqual(['DEFAULT_AGENT_IDENTITY', 'SESSION_SEARCH_GUIDANCE', 'SKILLS_GUIDANCE'])
    expect(prompt('DEFAULT_AGENT_IDENTITY').startsWith('You are Hermes Agent, built by Nous Research.')).toBe(true)
    expect(prompt('SKILL_REVIEW_PROMPT')).toBe('Review skill v2')
  })
})

describe('model', () => {
  it('ranks Hermes engines first, then on-device ones', () => {
    expect(rankEngines(['Layla Cloud', 'OpenAI', 'Local llama.cpp', 'Hermes-4-14B'])).toEqual(['Hermes-4-14B', 'Local llama.cpp', 'Layla Cloud', 'OpenAI'])
  })

  it('recommends the 8B model on phones with less memory', () => {
    expect(recommendedModel(8)).toBe(RECOMMENDED.large)
    expect(recommendedModel(4)).toBe(RECOMMENDED.small)
    expect(recommendedModel(undefined)).toBe(RECOMMENDED.large)
    expect(RECOMMENDED.large.url).toBe('https://huggingface.co/bartowski/NousResearch_Hermes-4-14B-GGUF/resolve/main/NousResearch_Hermes-4-14B-Q4_K_M.gguf')
  })

  it('finds an engine that answers and remembers it', async () => {
    let current: { current: string | null } = { current: null }
    const fake = await makeFakeApi(() => {
      if (current.current !== 'Local llama.cpp') throw new Error('No model loaded')
      return { content: 'OK' }
    }, { engines: ['OpenAI', 'Local llama.cpp'] })
    current = fake.engine
    await migrate(fake.api)
    const result = await recoverModel(fake.api)
    expect(result).toMatchObject({ recovered: true, engine: 'Local llama.cpp' })
    const saved = await fake.api.db.executeSql("SELECT value FROM settings WHERE key = 'engine.auto'")
    expect(saved.rows[0].value).toBe('Local llama.cpp')
  })

  it('reports failure when no engine answers', async () => {
    const fake = await makeFakeApi(() => {
      throw new Error('No model loaded')
    }, { engines: ['A', 'B'] })
    await migrate(fake.api)
    const result = await recoverModel(fake.api)
    expect(result).toMatchObject({ recovered: false, tried: ['A', 'B'], error: 'No model loaded' })
    expect(fake.engine.current).toBeNull() // back to Layla's default
  })
})

describe('a model that never answers', () => {
  it('times out instead of hanging, so Hermes can look for a model', async () => {
    const { runConversation, ModelTimeoutError } = await import('../src/hermes/agent.ts')
    const { MemoryStore } = await import('../src/hermes/memory.ts')
    const fake = await makeFakeApi()
    await migrate(fake.api)
    // a stream that never produces anything until aborted
    ;(fake.api.chat.completions as unknown as { stream: unknown }).stream = (params: { signal: AbortSignal }) => ({
      on() {
        return this
      },
      finalChatCompletion: () =>
        new Promise((_, reject) => params.signal.addEventListener('abort', () => reject(new Error('aborted')))),
    })
    const started = Date.now()
    await expect(
      runConversation({
        api: fake.api,
        memory: await new MemoryStore(fake.api).load(),
        history: [{ role: 'user', content: 'Hola' }],
        state: { turnsSinceMemory: 0, itersSinceSkill: 0, todos: [], loadedSkills: [] },
        sessionId: null,
        startedAt: Date.now(),
        onProgress: () => {},
        firstTokenTimeoutMs: 200,
      }),
    ).rejects.toBeInstanceOf(ModelTimeoutError)
    expect(Date.now() - started).toBeLessThan(2000)
  })
})
