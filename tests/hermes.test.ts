import { describe, expect, it } from 'vitest'
import { migrate, readFile } from '../src/hermes/db.ts'
import { MemoryStore, memoryTool } from '../src/hermes/memory.ts'
import { getMeta, listSkills, skillManage, skillView, findAndReplace } from '../src/hermes/skills.ts'
import { nextRun, parseSchedule, cronjobTool, dueJobs } from '../src/hermes/cron.ts'
import { buildSystemPrompt, runConversation, supportsTools } from '../src/hermes/agent.ts'
import { runBackgroundReview, digestHistory } from '../src/hermes/review.ts'
import { createSession, todoTool, sessionSearch, saveSession, toApiMessages, type ChatMsg } from '../src/hermes/sessions.ts'
import { applyAutomaticTransitions } from '../src/hermes/curator.ts'
import { compareVersions } from '../src/hermes/updates.ts'
import { prompt, UPSTREAM_COMMIT } from '../src/hermes/prompts.ts'
import { makeFakeApi, type Responder } from './fakeApi.ts'

const SKILL = (name: string, desc = 'Use when planning meals. Weekly plan.') =>
  `---\nname: ${name}\ndescription: ${desc}\n---\n\n# ${name}\n\n1. Ask for diet.\n2. Make the plan.\n`

async function setup(responder?: Responder) {
  const fake = await makeFakeApi(responder)
  await migrate(fake.api)
  return fake
}

describe('memory (memory_tool_store port)', () => {
  it('adds, patches and removes in one atomic batch and freezes the prompt snapshot', async () => {
    const { api } = await setup()
    const store = await new MemoryStore(api).load()
    expect((await memoryTool(store, { target: 'user', operations: [{ action: 'add', content: 'Name is Luis' }] })).success).toBe(true)
    expect(store.formatForSystemPrompt('user')).toBeNull() // frozen at load time
    const r = await memoryTool(store, {
      target: 'user',
      operations: [
        { action: 'patch', old_text: 'Luis', content: 'Luis Angel' },
        { action: 'add', content: 'Uses a OnePlus Ace 6T' },
      ],
    })
    expect(r.success).toBe(true)
    const reloaded = await new MemoryStore(api).load()
    expect(reloaded.getEntries('user')).toEqual(['Name is Luis Angel', 'Uses a OnePlus Ace 6T'])
    expect(reloaded.formatForSystemPrompt('user')).toContain('USER PROFILE (who the user is)')
    expect(await readFile(api, 'memories/USER.md')).toBe('Name is Luis Angel\n§\nUses a OnePlus Ace 6T')
  })

  it('rejects an over-budget add with current entries, and a bad op applies nothing', async () => {
    const { api } = await setup()
    const store = await new MemoryStore(api, { memory: 40 }).load()
    await store.add('memory', 'a'.repeat(30))
    const over = await store.add('memory', 'b'.repeat(20))
    expect(over.success).toBe(false)
    expect(over.current_entries).toEqual(['a'.repeat(30)])
    const bad = await store.applyBatch('memory', [
      { action: 'remove', old_text: 'a'.repeat(30) },
      { action: 'patch', old_text: 'missing', content: 'x' },
    ])
    expect(bad.success).toBe(false)
    expect((await new MemoryStore(api).load()).getEntries('memory')).toEqual(['a'.repeat(30)])
    // the consolidation the error asks for: remove + add in one batch
    const ok = await store.applyBatch('memory', [
      { action: 'remove', old_text: 'aaaa' },
      { action: 'add', content: 'b'.repeat(20) },
    ])
    expect(ok.success).toBe(true)
  })
})

describe('skills (skill_manager_tool port)', () => {
  it('creates, views, patches and validates frontmatter and description budget', async () => {
    const { api } = await setup()
    const ctx = { origin: 'foreground' as const }
    expect((await skillManage(api, { operations: [{ action: 'create', name: 'meal-plan', content: SKILL('meal-plan') }] }, ctx)).success).toBe(true)
    expect((await skillManage(api, { operations: [{ action: 'create', name: 'bad', content: 'no frontmatter' }] }, ctx)).success).toBe(false)
    const longDesc = await skillManage(api, { operations: [{ action: 'create', name: 'x', content: SKILL('x', 'y'.repeat(80)) }] }, ctx)
    expect(String(longDesc.error)).toContain('60-char')
    const patched = await skillManage(api, { operations: [{ action: 'patch', name: 'meal-plan', old_string: '2. Make the plan.', new_string: '2. Make the plan.\n3. List groceries.' }] }, ctx)
    expect(patched.success).toBe(true)
    const view = await skillView(api, 'meal-plan', undefined, ctx)
    expect(view.content).toContain('3. List groceries.')
    expect((await getMeta(api, 'meal-plan'))?.view_count).toBe(1)
  })

  it('rolls back every touched skill when one op in the batch fails', async () => {
    const { api } = await setup()
    const ctx = { origin: 'foreground' as const }
    const r = await skillManage(api, {
      operations: [
        { action: 'create', name: 'a-skill', content: SKILL('a-skill') },
        { action: 'patch', name: 'a-skill', old_string: 'does not exist', new_string: 'x' },
      ],
    }, ctx)
    expect(r.success).toBe(false)
    expect(await listSkills(api)).toHaveLength(0)
  })

  it('enforces read-before-write and archives instead of deleting in background review', async () => {
    const { api } = await setup()
    await skillManage(api, { operations: [{ action: 'create', name: 'meal-plan', content: SKILL('meal-plan') }] }, { origin: 'foreground' })
    const ctx = { origin: 'background_review' as const, viewed: new Set<string>() }
    const blind = await skillManage(api, { operations: [{ action: 'patch', name: 'meal-plan', old_string: 'Ask for diet.', new_string: 'Ask for diet and budget.' }] }, ctx)
    expect(String(blind.error)).toContain('Read-before-write')
    await skillView(api, 'meal-plan', undefined, ctx)
    expect((await skillManage(api, { operations: [{ action: 'patch', name: 'meal-plan', old_string: 'Ask for diet.', new_string: 'Ask for diet and budget.' }] }, ctx)).success).toBe(true)
    const del = await skillManage(api, { operations: [{ action: 'delete', name: 'meal-plan' }] }, ctx)
    expect(del._archived).toBe(true)
    expect((await getMeta(api, 'meal-plan'))?.state).toBe('archived')
  })

  it('fuzzy patch tolerates whitespace differences but refuses ambiguity', () => {
    expect(findAndReplace('a  b\nc', 'a b c', 'X', false)).toEqual({ result: 'X', count: 1 })
    expect('error' in findAndReplace('x x', 'x', 'y', false)).toBe(true)
  })
})

describe('cron', () => {
  it('parses Hermes schedule forms', () => {
    const now = new Date('2026-12-02T10:00:00').getTime()
    expect(parseSchedule('in 30m', now)).toEqual({ kind: 'once', at: now + 30 * 60_000 })
    expect(parseSchedule('every 2h', now)?.everyMs).toBe(2 * 3_600_000)
    expect(parseSchedule('every hour', now)?.everyMs).toBe(3_600_000)
    const monday = parseSchedule('every monday 9am', now)!
    const next = new Date(nextRun(monday, now)!)
    expect(next.getDay()).toBe(1)
    expect(next.getHours()).toBe(9)
    expect(parseSchedule('whenever')).toBeNull()
  })

  it('creates a job, schedules a notification and becomes due on run', async () => {
    const { api, notifications } = await setup()
    const created = await cronjobTool(api, { action: 'create', prompt: 'Say hi', schedule: 'in 30m', name: 'hi' })
    expect(created.success).toBe(true)
    expect(notifications).toHaveLength(1)
    const id = (created as { job: { job_id: string } }).job.job_id
    expect(await dueJobs(api)).toHaveLength(0)
    await cronjobTool(api, { action: 'run', job_id: id })
    expect(await dueJobs(api)).toHaveLength(1)
  })
})

describe('agent loop', () => {
  it('builds the system prompt in Hermes order with skills index and frozen memory', async () => {
    const { api } = await setup()
    await skillManage(api, { operations: [{ action: 'create', name: 'meal-plan', content: SKILL('meal-plan') }] }, { origin: 'foreground' })
    const pre = await new MemoryStore(api).load()
    await pre.add('user', 'Name is Luis')
    const memory = await new MemoryStore(api).load()
    const system = await buildSystemPrompt(api, memory, ['memory', 'skill_view', 'skill_manage', 'session_search'], Date.now())
    expect(system.startsWith('You are Hermes Agent, built by Nous Research.')).toBe(true)
    expect(system).toContain('<available_skills>\n  - meal-plan: Use when planning meals. Weekly plan.')
    expect(system.indexOf('## Skills')).toBeLessThan(system.indexOf('USER PROFILE'))
    expect(system).toContain('Conversation started:')
  })

  it('runs tool calls, feeds results back, and counts nudges', async () => {
    let step = 0
    const { api, requests } = await setup((_m, tools) => {
      step++
      if (step === 1 && tools.includes('memory'))
        return { tool_calls: [{ name: 'memory', arguments: { target: 'user', operations: [{ action: 'add', content: 'Prefers Spanish' }] } }] }
      return { content: 'Listo.' }
    })
    const session = await createSession(api)
    session.messages.push({ role: 'user', content: 'Habla en español siempre' })
    const memory = await new MemoryStore(api).load()
    const result = await runConversation({
      api, memory, history: session.messages, state: session.state, sessionId: session.id, startedAt: session.created_at,
      memoryNudgeInterval: 2, skillNudgeInterval: 2,
    })
    expect(result.finalText).toBe('Listo.')
    expect(result.added.map((m) => m.role)).toEqual(['assistant', 'tool', 'assistant'])
    expect(requests[1].messages.at(-1)).toMatchObject({ role: 'tool' })
    expect((await new MemoryStore(api).load()).getEntries('user')).toEqual(['Prefers Spanish'])
    expect(session.state.turnsSinceMemory).toBe(0) // reset by using the memory tool
    expect(result.skillReviewDue).toBe(true) // 2 iterations >= interval 2
  })

  it('background review only gets the learning tools and can create a skill', async () => {
    const { api, requests } = await setup((messages, tools) => {
      const last = messages.at(-1)
      if (last?.role === 'user' && String(last.content).startsWith('Review the conversation above'))
        return {
          tool_calls: [{ name: 'skill_manage', arguments: { operations: [{ action: 'create', name: 'meal-plan', content: SKILL('meal-plan') }] } }],
        }
      return { content: tools.length ? 'Nothing more to save.' : 'ok' }
    })
    const history: ChatMsg[] = [
      { role: 'user', content: 'Plan my meals' },
      { role: 'assistant', content: 'Here is a plan' },
    ]
    const review = await runBackgroundReview({
      api, history, state: { turnsSinceMemory: 0, itersSinceSkill: 0, todos: [], loadedSkills: [] },
      sessionId: null, startedAt: Date.now(), memoryDue: false, skillDue: true,
    })
    expect(requests[0].tools.sort()).toEqual(['skill_manage', 'skill_view', 'skills_list'])
    expect(review?.actions).toHaveLength(1)
    expect((await getMeta(api, 'meal-plan'))?.created_by).toBe('agent')
  })
})

describe('sessions, todo, curator, updates', () => {
  it('session_search finds past sessions by keyword', async () => {
    const { api } = await setup()
    const s = await createSession(api)
    s.messages.push({ role: 'user', content: 'Mi perro se llama Rocky' }, { role: 'assistant', content: 'Qué buen nombre' })
    await saveSession(api, s)
    const found = (await sessionSearch(api, { query: 'rocky' }, null)) as { results: { session_id: number }[] }
    expect(found.results[0].session_id).toBe(s.id)
  })

  it('todo_list replaces or merges', () => {
    const state = { turnsSinceMemory: 0, itersSinceSkill: 0, todos: [], loadedSkills: [] }
    todoTool(state, { todos: [{ id: '1', content: 'a', status: 'pending' }] })
    todoTool(state, { todos: [{ id: '1', content: 'a', status: 'completed' }, { id: '2', content: 'b', status: 'pending' }], merge: true })
    expect(state.todos.map((t: { status: string }) => t.status)).toEqual(['completed', 'pending'])
  })

  it('history trimming never starts on a tool result', () => {
    const msgs: ChatMsg[] = [
      { role: 'user', content: 'x'.repeat(50) },
      { role: 'assistant', content: '', tool_calls: [{ id: 'c', type: 'function', function: { name: 'memory', arguments: '{}' } }] },
      { role: 'tool', content: 'y'.repeat(50), tool_call_id: 'c' },
      { role: 'user', content: 'hi' },
    ]
    expect(toApiMessages(msgs, 60)[0].role).toBe('user')
    expect(digestHistory(msgs, 2)[0].content).toContain('Earlier conversation digest')
  })

  it('curator marks unused agent skills stale and archives old ones, never pinned', async () => {
    const { api } = await setup()
    const ctx = { origin: 'background_review' as const, viewed: new Set<string>() }
    for (const n of ['old', 'stale', 'pinned']) await skillManage(api, { operations: [{ action: 'create', name: n, content: SKILL(n) }] }, ctx)
    const day = 86_400_000
    const now = Date.now()
    await api.db.executeSql('UPDATE skill_meta SET use_count = 1, last_used_at = ?, created_at = ? WHERE name = ?', [now - 40 * day, now - 40 * day, 'old'])
    await api.db.executeSql('UPDATE skill_meta SET use_count = 1, last_used_at = ?, created_at = ? WHERE name = ?', [now - 20 * day, now - 20 * day, 'stale'])
    await api.db.executeSql('UPDATE skill_meta SET pinned = 1, last_used_at = ?, created_at = ? WHERE name = ?', [now - 90 * day, now - 90 * day, 'pinned'])
    const counts = await applyAutomaticTransitions(api, now)
    expect(counts).toMatchObject({ archived: 1, marked_stale: 1 })
    expect((await getMeta(api, 'pinned'))?.state).toBe('active')
  })

  it('compares versions and detects tool support', () => {
    expect(compareVersions('1.2.0', '1.10.0')).toBe(-1)
    expect(compareVersions('2.0.0', '1.9.9')).toBe(1)
    expect(supportsTools('7.5.0-alpha')).toBe(true)
    expect(supportsTools('7.4.9')).toBe(false)
  })

  it('uses the prompts synced from upstream Hermes Agent', () => {
    expect(UPSTREAM_COMMIT).toMatch(/^[0-9a-f]{40}$/)
    expect(prompt('SKILL_REVIEW_PROMPT')).toContain('Review the conversation above and update the skill library')
  })
})

describe('language', () => {
  it('tells the model the phone language', async () => {
    const { api } = await setup()
    await api.db.executeSql("INSERT INTO settings (key, value) VALUES ('ui.locale', 'es-MX')")
    const system = await buildSystemPrompt(api, await new MemoryStore(api).load(), ['memory'], Date.now())
    expect(system).toContain("The user's phone is set to Spanish (es-MX)")
    await api.db.executeSql("INSERT OR REPLACE INTO settings (key, value) VALUES ('ui.language', 'ja')")
    expect(await buildSystemPrompt(api, await new MemoryStore(api).load(), ['memory'], Date.now())).toContain('Japanese')
  })
})
