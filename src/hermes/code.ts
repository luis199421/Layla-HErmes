// Code tools for the Layla port. Hermes Agent's execute_code runs Python in a sandbox; a
// phone has no Python, so here the agent writes JavaScript. In the app it runs in a Web
// Worker (no access to the page, Layla or the database; killed after the time limit). In
// the background task (QuickJS, no Workers) it runs as an async function.
//
// Scripts the agent saves in a skill (scripts/*.js) can be run again with skill_run_script,
// which is how Hermes builds up its own reusable code over time.
import { readFile, type Api } from './db.ts'
import { timeoutSignal } from './timeout.ts'

const MAX_OUTPUT = 8000
const DEFAULT_TIMEOUT = 20_000

export interface CodeResult {
  success: boolean
  result?: unknown
  logs: string[]
  error?: string
  timed_out?: boolean
}

// Shared by both runtimes: helpers the code can call, and how results are formatted.
const PRELUDE = `
const __logs = [];
const __fmt = (v) => typeof v === 'string' ? v : (() => { try { return JSON.stringify(v) } catch { return String(v) } })();
const console = { log: (...a) => __logs.push(a.map(__fmt).join(' ')), info: (...a) => __logs.push(a.map(__fmt).join(' ')),
  warn: (...a) => __logs.push('WARN ' + a.map(__fmt).join(' ')), error: (...a) => __logs.push('ERROR ' + a.map(__fmt).join(' ')) };
const fetchText = async (url, opts) => { const r = await fetch(url, opts); if (!r.ok) throw new Error('HTTP ' + r.status + ' ' + url); return r.text() };
const fetchJson = async (url, opts) => JSON.parse(await fetchText(url, opts));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
`

const WORKER_SOURCE = `
self.onmessage = async (event) => {
  const { code, input } = event.data;
  ${PRELUDE}
  try {
    const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
    const fn = new AsyncFunction('input', 'console', 'fetchText', 'fetchJson', 'sleep', code);
    const result = await fn(input, console, fetchText, fetchJson, sleep);
    let safe = result;
    try { safe = JSON.parse(JSON.stringify(result === undefined ? null : result)) } catch { safe = String(result) }
    self.postMessage({ success: true, result: safe, logs: __logs });
  } catch (error) {
    self.postMessage({ success: false, error: String(error && error.stack || error), logs: __logs });
  }
};
`

function clip(result: CodeResult): CodeResult {
  const logs: string[] = []
  let used = 0
  for (const line of result.logs) {
    if (used > MAX_OUTPUT) {
      logs.push(`… (${result.logs.length - logs.length} more lines cut)`)
      break
    }
    logs.push(line.slice(0, 2000))
    used += line.length
  }
  let value = result.result
  const text = value === undefined ? '' : JSON.stringify(value)
  if (text && text.length > MAX_OUTPUT) value = text.slice(0, MAX_OUTPUT) + '… (cut)'
  return { ...result, logs, result: value, ...(result.error ? { error: result.error.slice(0, 2000) } : {}) }
}

/** Code that is clearly not a JavaScript function body, with the reason to tell the model. */
export function checkJavaScript(code: string): string | null {
  const text = code.trim()
  const lines = text.split('\n').map((l) => l.trim())
  const python =
    /^```\s*(python|py)\b/i.test(text) ||
    lines.some((l) => /^(def |class \w+(\(.*\))?:|elif |except\b|from \w[\w.]* import |import \w[\w.]*(\s+as \w+)?$|if __name__ == )/.test(l)) ||
    lines.some((l) => /^print\s+["'\w]/.test(l)) ||
    /:\s*\n\s{4}\S/.test(text) && !/[{};]/.test(text)
  if (python) {
    return (
      'This is Python. execute_code only runs JavaScript. To run Python, use the terminal tool if you have it ' +
      "(python3 -c '...' or write a .py file and run it). Otherwise, if the user asked for a program, write the full " +
      'code in your reply in a ```python code block instead of running it.'
    )
  }
  if (lines.some((l) => /^import\s.+\sfrom\s|^import\s*['"]|^export\s/.test(l)) || /\brequire\s*\(/.test(text)) {
    return 'import/require/export are not available here: there are no modules. Use plain JavaScript and the fetchText/fetchJson helpers.'
  }
  if (/\b(document|window)\.|\balert\s*\(|\bprompt\s*\(/.test(text)) {
    return 'There is no page, DOM or user input in execute_code. To give the user an interactive program or game, write the code in your reply.'
  }
  return null
}

/** Models often wrap code in a markdown fence; run what is inside. */
function unfence(code: string) {
  const m = /^\s*```[\w-]*\s*\n([\s\S]*?)\n?```\s*$/.exec(code)
  return m ? m[1] : code
}

export async function runJavaScript(rawCode: string, input: unknown = null, timeoutMs = DEFAULT_TIMEOUT): Promise<CodeResult> {
  const problem = checkJavaScript(rawCode)
  if (problem) return { success: false, error: problem, logs: [] }
  const code = unfence(rawCode)
  if (typeof Worker !== 'undefined' && typeof Blob !== 'undefined' && typeof URL !== 'undefined') {
    const url = URL.createObjectURL(new Blob([WORKER_SOURCE], { type: 'text/javascript' }))
    try {
      const worker = new Worker(url)
      return await new Promise<CodeResult>((resolve) => {
        const timer = setTimeout(() => {
          worker.terminate()
          resolve({ success: false, timed_out: true, error: `Stopped after ${timeoutMs / 1000}s (time limit).`, logs: [] })
        }, timeoutMs)
        worker.onmessage = (e) => {
          clearTimeout(timer)
          worker.terminate()
          resolve(clip(e.data as CodeResult))
        }
        worker.onerror = (e) => {
          clearTimeout(timer)
          worker.terminate()
          // A Worker that cannot even start (blocked by the WebView) has no message yet:
          // run the code in-process instead of failing the tool call.
          if (!e.message || /script|load|security|denied|not allowed/i.test(e.message)) {
            resolve(runInProcess(code, input, timeoutMs))
          } else {
            resolve({ success: false, error: e.message, logs: [] })
          }
        }
        worker.postMessage({ code, input })
      })
    } catch {
      // Workers blocked in this WebView: fall through to in-process execution.
    } finally {
      URL.revokeObjectURL(url)
    }
  }
  return runInProcess(code, input, timeoutMs)
}

async function runInProcess(code: string, input: unknown, timeoutMs: number): Promise<CodeResult> {
  const logs: string[] = []
  const fmt = (v: unknown) => (typeof v === 'string' ? v : (() => { try { return JSON.stringify(v) } catch { return String(v) } })())
  const sandboxConsole = {
    log: (...a: unknown[]) => logs.push(a.map(fmt).join(' ')),
    info: (...a: unknown[]) => logs.push(a.map(fmt).join(' ')),
    warn: (...a: unknown[]) => logs.push('WARN ' + a.map(fmt).join(' ')),
    error: (...a: unknown[]) => logs.push('ERROR ' + a.map(fmt).join(' ')),
  }
  const fetchText = async (url: string, opts?: RequestInit) => {
    const r = await fetch(url, opts)
    if (!r.ok) throw new Error(`HTTP ${r.status} ${url}`)
    return r.text()
  }
  const fetchJson = async (url: string, opts?: RequestInit) => JSON.parse(await fetchText(url, opts))
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
  try {
    const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor as new (...args: string[]) => (...a: unknown[]) => Promise<unknown>
    const fn = new AsyncFunction('input', 'console', 'fetchText', 'fetchJson', 'sleep', code)
    const timeout = new Promise<never>((_, reject) => setTimeout(() => reject(new Error(`Stopped waiting after ${timeoutMs / 1000}s (time limit).`)), timeoutMs))
    const result = await Promise.race([fn(input, sandboxConsole, fetchText, fetchJson, sleep), timeout])
    let safe: unknown = result
    try {
      safe = JSON.parse(JSON.stringify(result === undefined ? null : result))
    } catch {
      safe = String(result)
    }
    return clip({ success: true, result: safe, logs })
  } catch (error) {
    return clip({ success: false, error: error instanceof Error ? `${error.name}: ${error.message}` : String(error), logs })
  }
}

export const EXECUTE_CODE_SCHEMA = {
  name: 'execute_code',
  description:
    'Run a JavaScript (NOT Python) snippet for YOUR OWN work: calculations, transforming data, calling web APIs. ' +
    'Never use it to "run" a program the user asked you to write: write that code in your reply instead. ' +
    'The code is the body of an async ' +
    'function: use `return` for the result and console.log for notes. Available: `input` (the input argument), ' +
    '`await fetchText(url)`, `await fetchJson(url)`, `await sleep(ms)`, standard JS (Math, Date, JSON, RegExp, fetch). ' +
    'No DOM, no files, no Layla access; 20 s time limit. Many websites block apps from fetching them (CORS); ' +
    'APIs and raw.githubusercontent.com usually work. When code solves a task the user may repeat, save it with ' +
    "skill_manage write_file as scripts/<name>.js in the task's skill and run it later with skill_run_script.",
  parameters: {
    type: 'object',
    properties: {
      code: { type: 'string', description: 'JavaScript function body; end with `return <result>`.' },
      input: { description: 'Optional JSON value passed to the code as `input`.' },
    },
    required: ['code'],
  },
}

export const SKILL_RUN_SCRIPT_SCHEMA = {
  name: 'skill_run_script',
  description:
    "Run a JavaScript file saved in a skill (scripts/<name>.js), with the same environment as execute_code. " +
    'Use the scripts skills point to instead of rewriting the same code.',
  parameters: {
    type: 'object',
    properties: {
      name: { type: 'string', description: 'Skill name.' },
      file_path: { type: 'string', description: "Script path inside the skill, e.g. 'scripts/convert.js'." },
      input: { description: 'Optional JSON value passed as `input`.' },
    },
    required: ['name', 'file_path'],
  },
}

export async function skillRunScript(api: Api, args: Record<string, unknown>): Promise<CodeResult & { error?: string }> {
  const name = String(args.name ?? '')
  const path = String(args.file_path ?? '')
  if (!/^scripts\/[^/]+\.(m?js)$/.test(path)) return { success: false, logs: [], error: "file_path must be 'scripts/<name>.js'." }
  const code = await readFile(api, `skills/${name}/${path}`)
  if (code === null) return { success: false, logs: [], error: `No ${path} in skill '${name}'. Check skill_view('${name}') linked_files.` }
  return runJavaScript(code, args.input ?? null)
}

// --- web_extract ---

function htmlToText(html: string): { title: string; text: string } {
  const title = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(html)?.[1]?.trim() ?? ''
  const text = html
    .replace(/<(head|title|script|style|noscript|svg|nav|footer|header)[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<br\s*\/?>|<\/(p|div|li|h[1-6]|tr|section|article)>/gi, '\n')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/[ \t]+/g, ' ')
    .replace(/\n\s*\n+/g, '\n\n')
    .trim()
  return { title, text }
}

export const WEB_EXTRACT_SCHEMA = {
  name: 'web_extract',
  description:
    'Read web pages as text (up to 3 URLs). Some sites block apps (CORS) and fail here; then try their API, ' +
    'a raw/text version, or ask the user. GitHub links are converted to raw files automatically.',
  parameters: {
    type: 'object',
    properties: { urls: { type: 'array', items: { type: 'string' }, description: 'http(s) URLs to read.' } },
    required: ['urls'],
  },
}

function toRawGithub(url: string) {
  const m = /^https?:\/\/github\.com\/([^/]+)\/([^/]+)\/blob\/(.+)$/.exec(url)
  return m ? `https://raw.githubusercontent.com/${m[1]}/${m[2]}/${m[3]}` : url
}

export async function webExtract(args: Record<string, unknown>) {
  const urls = (Array.isArray(args.urls) ? args.urls : [args.url]).filter(Boolean).map(String).slice(0, 3)
  if (!urls.length) return { success: false, error: 'Give at least one URL in urls.' }
  const pages = []
  for (const original of urls) {
    const url = toRawGithub(original)
    try {
      const response = await fetch(url, { signal: timeoutSignal(20000) })
      const body = await response.text()
      const isHtml = /html/i.test(response.headers.get('content-type') ?? '') || /^\s*<(!doctype|html)/i.test(body)
      const { title, text } = isHtml ? htmlToText(body) : { title: '', text: body }
      pages.push({ url: original, status: response.status, title, content: text.slice(0, 6000), truncated: text.length > 6000 })
    } catch (error) {
      pages.push({
        url: original,
        error:
          error instanceof TypeError
            ? 'Could not fetch: no connection, the site blocks apps (CORS), or Layla blocks internet access on this screen. Tell the user plainly; do not invent the page content.'
            : error instanceof Error
              ? error.message
              : String(error),
      })
    }
  }
  return { success: pages.some((p) => !('error' in p)), pages }
}
