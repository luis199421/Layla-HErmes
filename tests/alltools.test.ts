// Every Hermes tool, called by the model through the real agent loop, must succeed.
import { afterEach, describe, expect, it, vi } from 'vitest'
import { migrate, readFile } from '../src/hermes/db.ts'
import { runConversation } from '../src/hermes/agent.ts'
import { MemoryStore } from '../src/hermes/memory.ts'
import { createSession, saveSession } from '../src/hermes/sessions.ts'
import { ALL_TOOLS } from '../src/hermes/tools.ts'
import { listJobs } from '../src/hermes/cron.ts'
import { makeFakeApi } from './fakeApi.ts'
import { setAgentTransport } from '../src/hermes/laylaAgent.ts'

const SKILL = (name: string) => `---\nname: ${name}\ndescription: Use when testing ${name}.\n---\n\n1. Step one.\n`

afterEach(() => {
  vi.unstubAllGlobals()
  setAgentTransport(null)
})

describe('every tool through the agent loop', () => {
  it('runs all of them successfully', async () => {
    // GitHub + a web page for skills_install and web_extract
    vi.stubGlobal('fetch', async (url: string) => {
      const ok = (body: string, type = 'text/plain') => ({ ok: true, status: 200, headers: new Headers({ 'content-type': type }), json: async () => JSON.parse(body), text: async () => body })
      if (url === 'https://api.github.com/repos/acme/skills') return ok(JSON.stringify({ default_branch: 'main' }))
      if (url.includes('/git/trees/main')) return ok(JSON.stringify({ tree: [{ path: 'hub/SKILL.md', type: 'blob', sha: 'a', size: 10 }] }))
      if (url.includes('raw.githubusercontent.com/acme/skills/main/hub/SKILL.md')) return ok(SKILL('hub'))
      if (url.startsWith('https://example.com')) return ok('<html><title>Ej</title><p>Hola</p></html>', 'text/html')
      return { ok: false, status: 404, headers: new Headers(), json: async () => ({}), text: async () => '' }
    })

    // A Layla that runs agents: the shell echoes the command, the search returns one result.
    const listeners = new Set<(e: { event: string; id?: string; data?: Record<string, unknown> | null }) => void>()
    setAgentTransport({
      subscribe: (l) => (listeners.add(l), () => listeners.delete(l)),
      post: (m) => {
        const params = (m.data as { params: Record<string, string> }).params
        const output = params.command ? `ran: ${params.command}` : `result for ${params.query}`
        setTimeout(() => listeners.forEach((l) => l({ event: 'on_run_agent_response', id: m.id as string, data: { output, error: null } })), 1)
      },
    })

    let jobId = ''
    const plan: [string, () => Record<string, unknown>][] = [
      ['memory', () => ({ target: 'user', operations: [{ action: 'add', content: 'Name is Luis' }] })],
      ['memory', () => ({ target: 'user', operations: [{ action: 'patch', old_text: 'Luis', content: 'Luis Angel' }] })],
      ['memory', () => ({ target: 'memory', operations: [{ action: 'add', content: 'Phone is a OnePlus Ace 6T' }] })],
      ['skill_manage', () => ({ operations: [{ action: 'create', name: 'demo', content: SKILL('demo') }] })],
      ['skills_list', () => ({})],
      ['skill_view', () => ({ name: 'demo' })],
      ['skill_manage', () => ({ operations: [{ action: 'patch', name: 'demo', old_string: '1. Step one.', new_string: '1. Step one.\n2. Step two.' }] })],
      ['skill_manage', () => ({ operations: [{ action: 'write_file', name: 'demo', file_path: 'scripts/sum.js', file_content: 'return input.a + input.b' }] })],
      ['skill_manage', () => ({ operations: [{ action: 'write_file', name: 'demo', file_path: 'references/notes.md', file_content: '# notes' }] })],
      ['skill_view', () => ({ name: 'demo', file_path: 'references/notes.md' })],
      ['skill_manage', () => ({ operations: [{ action: 'remove_file', name: 'demo', file_path: 'references/notes.md' }] })],
      ['skill_run_script', () => ({ name: 'demo', file_path: 'scripts/sum.js', input: { a: 2, b: 3 } })],
      ['execute_code', () => ({ code: 'console.log("hi"); return Math.max(...input)', input: [3, 9, 4] })],
      ['web_extract', () => ({ urls: ['https://example.com/page'] })],
      ['terminal', () => ({ command: "python3 -c 'print(2 + 2)'" })],
      ['web_search', () => ({ query: 'Hermes Agent' })],
      ['skills_install', () => ({ url: 'https://github.com/acme/skills', dry_run: true })],
      ['skills_install', () => ({ url: 'https://github.com/acme/skills' })],
      ['session_search', () => ({ query: 'perro' })],
      ['session_search', () => ({})],
      ['todo_list', () => ({ todos: [{ id: '1', content: 'Plan', status: 'in_progress' }] })],
      ['todo_list', () => ({ todos: [{ id: '1', content: 'Plan', status: 'completed' }], merge: true })],
      ['cronjob_manage', () => ({ action: 'create', prompt: 'Recuérdale beber agua', schedule: 'every 2h', name: 'Agua' })],
      ['cronjob_manage', () => ({ action: 'list' })],
      ['cronjob_manage', () => ({ action: 'update', job_id: jobId, schedule: 'every day 9am' })],
      ['cronjob_manage', () => ({ action: 'pause', job_id: jobId })],
      ['cronjob_manage', () => ({ action: 'resume', job_id: jobId })],
      ['cronjob_manage', () => ({ action: 'run', job_id: jobId })],
      ['cronjob_manage', () => ({ action: 'remove', job_id: jobId })],
      ['skill_manage', () => ({ operations: [{ action: 'delete', name: 'hub' }] })],
    ]

    let step = 0
    const fake = await makeFakeApi(() => {
      if (step < plan.length) {
        const [name, args] = plan[step++]
        return { tool_calls: [{ name, arguments: args() }] }
      }
      return { content: 'Todo hecho.' }
    })
    const { api } = fake
    await migrate(api)
    const old = await createSession(api)
    old.messages.push({ role: 'user', content: 'Mi perro se llama Rocky' }, { role: 'assistant', content: 'Bonito nombre' })
    await saveSession(api, old)

    const session = await createSession(api)
    session.messages.push({ role: 'user', content: 'Prueba todas tus herramientas' })
    const memory = await new MemoryStore(api).load()
    const results: { tool: string; ok: boolean; data: Record<string, unknown> }[] = []
    const result = await runConversation({
      api, memory, history: session.messages, state: session.state, sessionId: session.id, startedAt: session.created_at,
      maxIterations: plan.length + 2,
      onProgress: (added) => {
        // capture the cron job id as soon as it is created, for the later cron steps
        const last = added.at(-1)
        if (last?.role === 'tool' && last.toolName === 'cronjob_manage' && !jobId) {
          const created = JSON.parse(last.content) as { job?: { job_id: string } }
          if (created.job) jobId = created.job.job_id
        }
      },
    })

    for (const m of result.added.filter((m) => m.role === 'tool')) {
      const data = JSON.parse(m.content)
      results.push({ tool: m.toolName!, ok: data.success === true, data })
    }
    const failures = results.filter((r) => !r.ok).map((r) => `${r.tool}: ${JSON.stringify(r.data).slice(0, 200)}`)
    expect(failures).toEqual([])
    expect(results).toHaveLength(plan.length)
    // every tool in the registry was exercised
    expect(new Set(results.map((r) => r.tool))).toEqual(new Set(ALL_TOOLS))
    expect(result.finalText).toBe('Todo hecho.')

    // and the effects are real
    const mem = await new MemoryStore(api).load()
    expect(mem.getEntries('user')).toEqual(['Name is Luis Angel'])
    expect(mem.getEntries('memory')).toEqual(['Phone is a OnePlus Ace 6T'])
    expect(await readFile(api, 'skills/demo/SKILL.md')).toContain('2. Step two.')
    expect(await readFile(api, 'skills/demo/references/notes.md')).toBeNull()
    expect(results.find((r) => r.tool === 'skill_run_script')!.data.result).toBe(5)
    expect(results.find((r) => r.tool === 'execute_code')!.data.result).toBe(9)
    expect(JSON.stringify(results.find((r) => r.tool === 'session_search')!.data)).toContain('Rocky')
    expect(session.state.todos[0].status).toBe('completed')
    expect(await listJobs(api)).toHaveLength(0)
  })
})
