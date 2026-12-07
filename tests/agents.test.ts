import { afterEach, describe, expect, it } from 'vitest'
import { getSetting, migrate } from '../src/hermes/db.ts'
import { SHELL_AGENT, agentSupport, setAgentTransport, terminalTool, webSearchTool, type AgentTransport } from '../src/hermes/laylaAgent.ts'
import { buildSystemPrompt, runConversation } from '../src/hermes/agent.ts'
import { CRON_TOOLS } from '../src/hermes/cronRunner.ts'
import { MemoryStore } from '../src/hermes/memory.ts'
import { ALL_TOOLS, toolDefinitions } from '../src/hermes/tools.ts'
import { makeFakeApi } from './fakeApi.ts'

type Wire = { event: string; id?: string; data?: Record<string, unknown> | null }

/** A fake Layla host: `answer` decides which events come back for each posted message. */
function fakeHost(answer: (message: Record<string, unknown>) => Wire[]) {
  const listeners = new Set<(e: Wire) => void>()
  const posted: Record<string, unknown>[] = []
  const transport: AgentTransport = {
    subscribe(l) {
      listeners.add(l)
      return () => listeners.delete(l)
    },
    post(message) {
      posted.push(message)
      const events = answer(message)
      setTimeout(() => events.forEach((e) => listeners.forEach((l) => l(e))), 1)
    },
  }
  setAgentTransport(transport)
  return { posted, listeners }
}

async function setup() {
  const fake = await makeFakeApi()
  await migrate(fake.api)
  return fake
}

afterEach(() => setAgentTransport(null))

describe('Layla agents (run_agent)', () => {
  it('runs a shell command through an inline agent and returns its output', async () => {
    const { api } = await setup()
    const host = fakeHost((m) => [
      { event: 'on_run_agent_progress', id: m.id as string, data: { type: 'agent_started' } },
      { event: 'on_run_agent_response', id: m.id as string, data: { run_id: 'r1', agent_id: 'hermes-shell', agent_name: 'Hermes Shell', output: 'hello\n', error: null, img_path: null } },
    ])
    const out = await terminalTool(api, { command: 'echo hello' })
    expect(out).toMatchObject({ success: true, output: 'hello\n' })
    const sent = host.posted[0] as { cmd: string; id: string; data: { agent: typeof SHELL_AGENT; params: object; agent_id?: string } }
    expect(sent.cmd).toBe('run_agent')
    expect(sent.id).toMatch(/^hermes-agent-/)
    expect(sent.data.agent.id).toBe('hermes-shell')
    expect(sent.data.agent.toolsData[0]).toMatchObject({ toolId: 'shell', ai_decides_input: true })
    expect(sent.data.params).toEqual({ command: 'echo hello' })
    expect(sent.data.agent_id).toBeUndefined()
    expect(await getSetting(api, 'layla.agents')).toBe('ok')
    expect(host.listeners.size).toBe(0)
  })

  it('ignores events for other requests and accepts id-less ones from older hosts', async () => {
    const { api } = await setup()
    fakeHost(() => [
      { event: 'on_run_agent_response', id: 'someone-else', data: { output: 'wrong' } },
      { event: 'on_run_agent_response', data: { output: 'right' } },
    ])
    expect(await webSearchTool(api, { query: 'hermes agent' })).toMatchObject({ success: true, results: 'right' })
  })

  it('reports a denied run as a tool error', async () => {
    const { api } = await setup()
    fakeHost((m) => [{ event: 'on_run_agent_response', id: m.id as string, data: { output: '', error: 'The user did not allow this agent to run.' } }])
    expect(await terminalTool(api, { command: 'ls' })).toMatchObject({ success: false, error: 'The user did not allow this agent to run.' })
  })

  it('marks an older Layla as unsupported and stops offering the shell tools', async () => {
    const { api } = await setup()
    fakeHost((m) => [{ event: 'on_error', id: m.id as string, data: { message: 'Unknown command: run_agent' } }])
    await expect(terminalTool(api, { command: 'ls' })).rejects.toThrow(/cannot run agents/)
    expect(await agentSupport(api)).toBe('unsupported')

    let offered: string[] = []
    const memory = await new MemoryStore(api).load()
    const fake = api as unknown as { chat: { completions: { create: (b: { tools?: { function: { name: string } }[] }) => unknown } } }
    fake.chat.completions.create = async (body) => {
      offered = (body.tools ?? []).map((t) => t.function.name)
      return { choices: [{ message: { role: 'assistant', content: 'ok' } }] }
    }
    await runConversation({
      api, memory, history: [{ role: 'user', content: 'hi' }],
      state: { turnsSinceMemory: 0, itersSinceSkill: 0, todos: [], loadedSkills: [] },
      sessionId: null, startedAt: Date.now(), countNudges: false,
    })
    expect(offered).not.toContain('terminal')
    expect(offered).toContain('memory')
  })

  it('times out when Layla never answers', async () => {
    const { api } = await setup()
    fakeHost(() => [])
    const { runLaylaAgent } = await import('../src/hermes/laylaAgent.ts')
    await expect(runLaylaAgent(api, { agent: SHELL_AGENT, params: { command: 'ls' }, firstEventTimeoutMs: 20 })).rejects.toThrow(/did not answer/)
  })

  it('without the Layla bridge the tools are not offered', async () => {
    const { api } = await setup()
    expect(await agentSupport(api)).toBe('unsupported')
  })

  it('gives the model the shell guidance only when terminal is offered, and keeps it out of cron runs', async () => {
    const { api } = await setup()
    const memory = await new MemoryStore(api).load()
    expect(await buildSystemPrompt(api, memory, ALL_TOOLS, Date.now())).toMatch(/terminal runs Bash/)
    expect(await buildSystemPrompt(api, memory, ALL_TOOLS.filter((t) => t !== 'terminal'), Date.now())).toMatch(/no Python/)
    expect(await buildSystemPrompt(api, memory, ALL_TOOLS, Date.now(), { lite: true })).toMatch(/terminal runs Bash/)
    expect(CRON_TOOLS).not.toContain('terminal')
    expect(CRON_TOOLS).not.toContain('web_search')
    expect(toolDefinitions(['terminal'], { lite: true })[0].function.description).toMatch(/Bash/)
  })
})

describe('older Layla without ids', () => {
  it('takes an id-less unknown-command error that names run_agent', async () => {
    const { api } = await setup()
    fakeHost(() => [
      { event: 'on_error', data: { message: 'Layla model error' } },
      { event: 'on_error', data: { message: 'Unknown command in received message: run_agent' } },
    ])
    await expect(terminalTool(api, { command: 'ls' })).rejects.toThrow(/cannot run agents/)
    expect(await agentSupport(api)).toBe('unsupported')
  })
})

describe('with SDK 8.0.2 (layla.agents.run)', () => {
  it('uses the SDK function and passes the agent, input and params', async () => {
    const { api } = await setup()
    const calls: unknown[][] = []
    ;(api as unknown as { agents: unknown }).agents = {
      run: async (...args: unknown[]) => {
        calls.push(args)
        ;(args[1] as { onProgress: (p: object) => void }).onProgress({ type: 'agent_started', status: 'Starting' })
        return { run_id: 'r', agent_id: 'hermes-shell', agent_name: 'Hermes Shell', output: 'ok', error: null, img_path: null }
      },
    }
    expect(await agentSupport(api)).toBe('unknown')
    expect(await terminalTool(api, { command: 'pwd' })).toMatchObject({ success: true, output: 'ok' })
    expect((calls[0][0] as { id: string }).id).toBe('hermes-shell')
    expect(calls[0][1]).toMatchObject({ input: 'pwd', params: { command: 'pwd' } })
    expect(await agentSupport(api)).toBe('ok')
  })

  it('an older Layla rejecting the command turns the tools off', async () => {
    const { api } = await setup()
    ;(api as unknown as { agents: unknown }).agents = {
      run: async () => {
        throw new Error('Unknown command in received message: run_agent')
      },
    }
    await expect(webSearchTool(api, { query: 'x' })).rejects.toThrow(/cannot run agents/)
    expect(await agentSupport(api)).toBe('unsupported')
  })
})
