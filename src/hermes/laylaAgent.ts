// Runs Layla agents from Hermes, which gives it a real shell (Bash, Python through Lython,
// JavaScript through QuickJS) and Layla's own web search.
//
// Layla 8.0.0-alpha1 lets mini-apps run agents through the host bridge: the request is
// `{cmd: 'run_agent', data: {agent | agent_id, input, params}}`. Layla asks the user to
// confirm ("Run the agent …?"), then answers with `on_run_agent_progress` events and one
// `on_run_agent_response` ({run_id, agent_id, agent_name, output, error, img_path}). An agent
// whose tool lets the AI choose its inputs takes them from `params` instead, since nobody
// is there to ask. SDK 8.0.2 wraps this as `layla.agents.run(agent, options)`, which Hermes
// uses; a copy built with an older SDK posts the same message itself on the SDK's channel.
import { getSetting, logActivity, setSetting, type Api } from './db.ts'

export interface AgentDefinition {
  id: string
  name: string
  description?: string
  enabled: boolean
  triggers: unknown[]
  toolsData: {
    toolId: string
    name?: string
    description?: string
    ai_decides_input: boolean
    parameters: Record<string, string>
  }[]
}

const tool = (toolId: string, name: string, parameters: Record<string, string>) => ({
  toolId,
  name,
  description: '',
  ai_decides_input: true,
  parameters,
})

/** Fixed ids, so the user's "always allow" in Layla keeps applying. */
export const SHELL_AGENT: AgentDefinition = {
  id: 'hermes-shell',
  name: 'Hermes Shell',
  description: 'Lets Hermes run shell commands (Bash, python, node) in Layla.',
  enabled: true,
  triggers: [],
  toolsData: [tool('shell', 'Shell', { command: 'The shell command to execute' })],
}

export const WEB_SEARCH_AGENT: AgentDefinition = {
  id: 'hermes-web-search',
  name: 'Hermes Web Search',
  description: 'Lets Hermes search the web with DuckDuckGo.',
  enabled: true,
  triggers: [],
  toolsData: [tool('ddg-websearch', 'DuckDuckGo Web Search', { query: 'The search query' })],
}

export interface AgentProgress {
  type: string
  status?: string
  toolName?: string
  error?: string | null
}

export interface AgentRunResult {
  output: string
  error: string | null
  imgPath: string | null
  runId: string | null
}

interface WireEvent {
  event: string
  id?: string
  data?: Record<string, unknown> | null
}

/** How messages reach Layla. Replaced in tests and in the browser dev host. */
export interface AgentTransport {
  post(message: Record<string, unknown>): void
  subscribe(listener: (event: WireEvent) => void): () => void
}

let customTransport: AgentTransport | null = null
export function setAgentTransport(transport: AgentTransport | null) {
  customTransport = transport
}

function windowTransport(): AgentTransport | null {
  const w = globalThis as unknown as {
    ReactNativeWebView?: { postMessage(message: string): void }
    addEventListener?: (type: string, fn: (e: { data: unknown }) => void) => void
    removeEventListener?: (type: string, fn: (e: { data: unknown }) => void) => void
  }
  if (!w.ReactNativeWebView || !w.addEventListener) return null
  return {
    post: (message) => w.ReactNativeWebView!.postMessage(JSON.stringify(message)),
    subscribe(listener) {
      const onMessage = (e: { data: unknown }) => {
        if (typeof e.data !== 'string') return
        try {
          const parsed = JSON.parse(e.data)
          if (parsed && typeof parsed.event === 'string') listener(parsed)
        } catch {
          // not ours
        }
      }
      w.addEventListener!('message', onMessage)
      return () => w.removeEventListener?.('message', onMessage)
    },
  }
}

export const transport = () => customTransport ?? windowTransport()

export class AgentsUnavailableError extends Error {}

/** Messages a Layla build without run_agent answers with. */
const UNSUPPORTED = /unknown (command|cmd)|unsupported (command|cmd)|not (supported|implemented)|no handler|unrecognized/i

export type AgentSupport = 'ok' | 'unsupported' | 'unknown'

type SdkAgents = { run(agent: string | Record<string, unknown>, options?: Record<string, unknown>): Promise<Record<string, unknown>> }
const sdkAgents = (api: Api): SdkAgents | null => {
  const agents = (api as unknown as { agents?: SdkAgents }).agents
  return typeof agents?.run === 'function' ? agents : null
}

export async function agentSupport(api: Api): Promise<AgentSupport> {
  if (!customTransport && !sdkAgents(api)) return 'unsupported'
  const value = await getSetting(api, 'layla.agents')
  return value === 'ok' || value === 'unsupported' ? value : 'unknown'
}

// One run at a time: hosts that do not echo our id can still be matched by event name.
let queue: Promise<unknown> = Promise.resolve()

export function runLaylaAgent(
  api: Api,
  opts: {
    agent?: AgentDefinition
    agentId?: string
    input?: string
    params?: Record<string, unknown>
    signal?: AbortSignal
    onProgress?: (p: AgentProgress) => void
    /** Layla waits for the user to confirm before anything happens. */
    firstEventTimeoutMs?: number
    timeoutMs?: number
  },
): Promise<AgentRunResult> {
  const run = queue.then(() => runOnce(api, opts))
  queue = run.catch(() => undefined)
  return run
}

async function runOnce(
  api: Api,
  opts: Parameters<typeof runLaylaAgent>[1],
): Promise<AgentRunResult> {
  const sdk = customTransport ? null : sdkAgents(api)
  if (sdk) return runWithSdk(api, sdk, opts)
  const t = transport()
  if (!t) throw new AgentsUnavailableError('Layla agents can only run inside the Layla app.')
  const id = `hermes-agent-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
  const data: Record<string, unknown> = { input: opts.input ?? '' }
  if (opts.agent) data.agent = opts.agent
  else data.agent_id = opts.agentId
  if (opts.params) data.params = opts.params

  return await new Promise<AgentRunResult>((resolve, reject) => {
    let settled = false
    let gotEvent = false
    const timers: ReturnType<typeof setTimeout>[] = []
    const finish = (fn: () => void) => {
      if (settled) return
      settled = true
      timers.forEach(clearTimeout)
      unsubscribe()
      opts.signal?.removeEventListener('abort', onAbort)
      fn()
    }
    const onAbort = () => finish(() => reject(new Error('Stopped.')))
    const unsubscribe = t.subscribe((event) => {
      // Hosts that do not echo ids: our events by name, and an error only if it names run_agent.
      const idless =
        !event.id &&
        (event.event.startsWith('on_run_agent_') ||
          (event.event === 'on_error' && /run_agent/.test(String((event.data as { message?: unknown } | null)?.message ?? ''))))
      const ours = event.id === id || idless
      if (!ours) return
      gotEvent = true
      const d = event.data ?? {}
      if (event.event === 'on_run_agent_progress') {
        opts.onProgress?.({
          type: String(d.type ?? ''),
          status: typeof d.status === 'string' ? d.status : undefined,
          toolName: typeof d.tool_name === 'string' ? d.tool_name : undefined,
          error: typeof d.error === 'string' ? d.error : null,
        })
      } else if (event.event === 'on_run_agent_response') {
        void setSetting(api, 'layla.agents', 'ok')
        finish(() =>
          resolve({
            output: typeof d.output === 'string' ? d.output : d.output == null ? '' : JSON.stringify(d.output),
            error: typeof d.error === 'string' && d.error ? d.error : null,
            imgPath: typeof d.img_path === 'string' ? d.img_path : null,
            runId: typeof d.run_id === 'string' ? d.run_id : null,
          }),
        )
      } else if (event.event === 'on_error') {
        const message = String((d as { message?: unknown }).message ?? 'Layla could not run the agent.')
        finish(() => {
          reject(UNSUPPORTED.test(message) ? unsupported(api, message) : new Error(message))
        })
      }
    })
    opts.signal?.addEventListener('abort', onAbort, { once: true })
    if (opts.signal?.aborted) return onAbort()
    timers.push(
      setTimeout(() => {
        if (!gotEvent)
          finish(() =>
            reject(new Error('Layla did not answer. The user may not have confirmed the agent run, or this Layla version cannot run agents.')),
          )
      }, opts.firstEventTimeoutMs ?? 180_000),
      setTimeout(() => finish(() => reject(new Error('The agent run took too long.'))), opts.timeoutMs ?? 600_000),
    )
    try {
      t.post({ cmd: 'run_agent', data, id })
    } catch (error) {
      finish(() => reject(error instanceof Error ? error : new Error(String(error))))
    }
  })
}

function unsupported(api: Api, message: string) {
  void setSetting(api, 'layla.agents', 'unsupported')
  void logActivity(api, 'model', `This Layla version cannot run agents: ${message}`)
  return new AgentsUnavailableError(`This Layla version cannot run agents (${message}). Update Layla to 8.0.0-alpha1 or newer.`)
}

async function runWithSdk(api: Api, sdk: SdkAgents, opts: Parameters<typeof runLaylaAgent>[1]): Promise<AgentRunResult> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const controller = new AbortController()
  const stop = () => controller.abort()
  opts.signal?.addEventListener('abort', stop, { once: true })
  try {
    const run = sdk.run(opts.agent ? (opts.agent as unknown as Record<string, unknown>) : String(opts.agentId), {
      input: opts.input ?? '',
      ...(opts.params ? { params: opts.params } : {}),
      signal: controller.signal,
      onProgress: (d: Record<string, unknown>) =>
        opts.onProgress?.({
          type: String(d.type ?? ''),
          status: typeof d.status === 'string' ? d.status : undefined,
          toolName: typeof d.tool_name === 'string' ? d.tool_name : undefined,
          error: typeof d.error === 'string' ? d.error : null,
        }),
    })
    const limit = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        controller.abort()
        reject(new Error('The agent run took too long, or nobody confirmed it in Layla.'))
      }, opts.timeoutMs ?? 600_000)
    })
    const d = await Promise.race([run, limit])
    await setSetting(api, 'layla.agents', 'ok')
    return {
      output: typeof d.output === 'string' ? d.output : d.output == null ? '' : JSON.stringify(d.output),
      error: typeof d.error === 'string' && d.error ? d.error : null,
      imgPath: typeof d.img_path === 'string' ? d.img_path : null,
      runId: typeof d.run_id === 'string' ? d.run_id : null,
    }
  } catch (error) {
    if (opts.signal?.aborted) throw new Error('Stopped.', { cause: error })
    const message = error instanceof Error ? error.message : String(error)
    if (UNSUPPORTED.test(message)) throw unsupported(api, message)
    throw error instanceof Error ? error : new Error(message, { cause: error })
  } finally {
    clearTimeout(timer)
    opts.signal?.removeEventListener('abort', stop)
  }
}

const clip = (text: string, max: number) => (text.length > max ? `${text.slice(0, max)}\n… [${text.length - max} more characters cut]` : text)

export const TERMINAL_SCHEMA = {
  name: 'terminal',
  description:
    "Run a shell command in Layla's workspace shell. Bash syntax with built-in file/text commands, pipes, redirection, " +
    'heredocs and variables. `python`/`python3` run Python 3 (embedded Lython: standard library plus the Layla API as ' +
    '`lython`; not system Python, no pip). `node` runs JavaScript in QuickJS (no npm or Node modules). Use it to create ' +
    "and edit files (cat > file.py <<'EOF' … EOF), run scripts and programs, inspect files and do calculations. " +
    'Interactive programs (input(), REPLs), graphics (pygame, tkinter) and endless loops do not work: run things that ' +
    'finish and print their result. Assume each call may start a fresh shell: chain dependent steps with && in one ' +
    'command. The user confirms agent runs in Layla, so prefer one command that does the whole step over many tiny ones.',
  parameters: {
    type: 'object',
    properties: { command: { type: 'string', description: 'The Bash command to run.' } },
    required: ['command'],
  },
}

export const WEB_SEARCH_SCHEMA = {
  name: 'web_search',
  description: 'Search the web (DuckDuckGo, through Layla) and get the top results with titles, links and snippets. Read a result with web_extract.',
  parameters: {
    type: 'object',
    properties: { query: { type: 'string', description: 'The search query.' } },
    required: ['query'],
  },
}

export const AGENT_TOOLS = ['terminal', 'web_search']

export async function terminalTool(api: Api, args: Record<string, unknown>, signal?: AbortSignal) {
  const command = String(args.command ?? '').trim()
  if (!command) return { success: false, error: 'command is required.' }
  const result = await runLaylaAgent(api, { agent: SHELL_AGENT, input: command, params: { command }, signal })
  if (result.error) return { success: false, error: result.error, output: clip(result.output, 4000) }
  return { success: true, output: clip(result.output || '(no output)', 8000), ...(result.imgPath ? { image: result.imgPath } : {}) }
}

export async function webSearchTool(api: Api, args: Record<string, unknown>, signal?: AbortSignal) {
  const query = String(args.query ?? '').trim()
  if (!query) return { success: false, error: 'query is required.' }
  const result = await runLaylaAgent(api, { agent: WEB_SEARCH_AGENT, input: query, params: { query }, signal })
  if (result.error) return { success: false, error: result.error }
  return { success: true, results: clip(result.output || '(no results)', 6000) }
}
