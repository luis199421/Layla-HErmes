import { afterEach, describe, expect, it, vi } from 'vitest'
import { migrate, readFile } from '../src/hermes/db.ts'
import { inspectGithub, installFound, parseGithubUrl, skillsInstallTool, updateInstalledSkills } from '../src/hermes/hub.ts'
import { runJavaScript, skillRunScript, webExtract } from '../src/hermes/code.ts'
import { getMeta, skillManage } from '../src/hermes/skills.ts'
import { runConversation } from '../src/hermes/agent.ts'
import { MemoryStore } from '../src/hermes/memory.ts'
import { createSession } from '../src/hermes/sessions.ts'
import { makeFakeApi, type Responder } from './fakeApi.ts'

const SKILL_MD = (name: string, body = '1. Do it.') =>
  `---\nname: ${name}\ndescription: Use when testing installs from GitHub with a long description that exceeds sixty chars.\n---\n\n${body}\n`

function mockGithub(files: Record<string, string>, sha = 'sha1') {
  const tree = Object.keys(files).map((path) => ({ path, type: 'blob', sha: path.endsWith('SKILL.md') ? sha : 'x', size: files[path].length }))
  vi.stubGlobal('fetch', async (url: string) => {
    const ok = (body: string) => ({ ok: true, status: 200, json: async () => JSON.parse(body), text: async () => body, headers: new Headers() })
    if (url === 'https://api.github.com/repos/acme/skills') return ok(JSON.stringify({ default_branch: 'main' }))
    if (url.startsWith('https://api.github.com/repos/acme/skills/git/trees/main')) return ok(JSON.stringify({ tree }))
    const m = /raw\.githubusercontent\.com\/acme\/skills\/main\/(.*)$/.exec(url)
    if (m && files[m[1]] !== undefined) return ok(files[m[1]])
    return { ok: false, status: 404, json: async () => ({}), text: async () => '', headers: new Headers() }
  })
}

async function setup(responder?: Responder) {
  const fake = await makeFakeApi(responder)
  await migrate(fake.api)
  return fake
}

afterEach(() => vi.unstubAllGlobals())

describe('GitHub skills (hub)', () => {
  it('parses repo, tree, blob, raw and owner/repo forms', () => {
    expect(parseGithubUrl('https://github.com/acme/skills')).toEqual({ owner: 'acme', repo: 'skills', ref: null, path: '' })
    expect(parseGithubUrl('https://github.com/acme/skills/tree/main/cooking')).toMatchObject({ ref: 'main', path: 'cooking' })
    expect(parseGithubUrl('https://github.com/acme/skills/blob/main/cooking/SKILL.md')).toMatchObject({ path: 'cooking' })
    expect(parseGithubUrl('https://raw.githubusercontent.com/acme/skills/main/a/b/SKILL.md')).toMatchObject({ ref: 'main', path: 'a/b' })
    expect(parseGithubUrl('acme/skills/cooking')).toMatchObject({ owner: 'acme', path: 'cooking' })
    expect(parseGithubUrl('hola')).toBeNull()
  })

  it('handles branch names that contain a slash', async () => {
    const tree = [{ path: 'skills/x/SKILL.md', type: 'blob', sha: 's', size: 10 }]
    vi.stubGlobal('fetch', async (url: string) => {
      const ok = (body: string) => ({ ok: true, status: 200, json: async () => JSON.parse(body), text: async () => body, headers: new Headers() })
      if (url.includes('/git/trees/feature%2Fnew?')) return ok(JSON.stringify({ tree }))
      if (url.includes('raw.githubusercontent.com/acme/skills/feature/new/skills/x/SKILL.md')) return ok(SKILL_MD('x'))
      return { ok: false, status: 404, json: async () => ({}), text: async () => '', headers: new Headers() }
    })
    const found = await inspectGithub('https://github.com/acme/skills/tree/feature/new/skills')
    expect(found.map((f) => [f.name, f.ref])).toEqual([['x', 'feature/new']])
  })

  it('finds every skill under a link and installs it with its support files', async () => {
    mockGithub({
      'cooking/SKILL.md': SKILL_MD('cooking'),
      'cooking/scripts/scale.js': 'return input * 2',
      'cooking/references/units.md': '# units',
      'cooking/assets/photo.png': 'binary',
      'travel/SKILL.md': SKILL_MD('travel'),
      'README.md': 'not a skill',
    })
    const found = await inspectGithub('https://github.com/acme/skills')
    expect(found.map((f) => f.name).sort()).toEqual(['cooking', 'travel'])
    expect(found.find((f) => f.name === 'cooking')!.files.sort()).toEqual(['references/units.md', 'scripts/scale.js'])
    const { api } = await setup()
    const result = await skillsInstallTool(api, { url: 'https://github.com/acme/skills/tree/main/cooking' })
    expect(result).toMatchObject({ success: true, installed: ['cooking (installed)'] })
    expect(await readFile(api, 'skills/cooking/scripts/scale.js')).toBe('return input * 2')
    expect((await getMeta(api, 'cooking'))?.created_by).toBe('user') // never auto-archived by the curator
  })

  it('updates installed skills from GitHub but keeps the ones Hermes improved', async () => {
    mockGithub({ 'a/SKILL.md': SKILL_MD('alpha'), 'b/SKILL.md': SKILL_MD('beta') })
    const { api } = await setup()
    for (const f of await inspectGithub('acme/skills')) await installFound(api, f)
    // Hermes improves beta locally
    await skillManage(api, { operations: [{ action: 'patch', name: 'beta', old_string: '1. Do it.', new_string: '1. Do it well.' }] }, { origin: 'foreground' })
    mockGithub({ 'a/SKILL.md': SKILL_MD('alpha', '1. New step.'), 'b/SKILL.md': SKILL_MD('beta', '1. Upstream.') }, 'sha2')
    const result = await updateInstalledSkills(api)
    expect(result.updated).toEqual(['alpha'])
    expect(result.keptLocal).toEqual(['beta'])
    expect(await readFile(api, 'skills/alpha/SKILL.md')).toContain('1. New step.')
    expect(await readFile(api, 'skills/beta/SKILL.md')).toContain('1. Do it well.')
  })
})

describe('code tools', () => {
  it('runs JavaScript with input, logs and a return value', async () => {
    const r = await runJavaScript('console.log("hi", input); return input.a + 1', { a: 41 })
    expect(r).toMatchObject({ success: true, result: 42, logs: ['hi {"a":41}'] })
    const bad = await runJavaScript('throw new Error("boom")')
    expect(bad.success).toBe(false)
    expect(bad.error).toContain('boom')
    const slow = await runJavaScript('await sleep(5000); return 1', null, 100)
    expect(slow.success).toBe(false)
  })

  it('runs a script saved in a skill', async () => {
    const { api } = await setup()
    const ctx = { origin: 'foreground' as const }
    await skillManage(api, { operations: [
      { action: 'create', name: 'math', content: '---\nname: math\ndescription: Use when doubling numbers.\n---\n\nRun scripts/double.js.\n' },
      { action: 'write_file', name: 'math', file_path: 'scripts/double.js', file_content: 'return input * 2' },
    ] }, ctx)
    expect(await skillRunScript(api, { name: 'math', file_path: 'scripts/double.js', input: 21 })).toMatchObject({ success: true, result: 42 })
    expect((await skillRunScript(api, { name: 'math', file_path: '../x.js' })).success).toBe(false)
  })

  it('web_extract turns HTML into text and reports blocked sites', async () => {
    vi.stubGlobal('fetch', async (url: string) => {
      if (url.includes('blocked')) throw new TypeError('Failed to fetch')
      return { ok: true, status: 200, headers: new Headers({ 'content-type': 'text/html' }), text: async () => '<html><title>T</title><script>x()</script><p>Hola&nbsp;mundo</p></html>' }
    })
    const r = (await webExtract({ urls: ['https://a.example', 'https://blocked.example'] })) as { pages: Record<string, unknown>[] }
    expect(r.pages[0]).toMatchObject({ title: 'T', content: 'Hola mundo' })
    expect(String(r.pages[1].error)).toContain('CORS')
  })

  it('the agent can write code, run it, and save it as a reusable skill script', async () => {
    let step = 0
    const { api } = await setup(() => {
      step++
      if (step === 1) return { tool_calls: [{ name: 'execute_code', arguments: { code: 'return [1,2,3].reduce((a,b)=>a+b)' } }] }
      if (step === 2)
        return {
          tool_calls: [{ name: 'skill_manage', arguments: { operations: [
            { action: 'create', name: 'sums', content: '---\nname: sums\ndescription: Use when adding lists of numbers.\n---\n\nRun scripts/sum.js with the list as input.\n' },
            { action: 'write_file', name: 'sums', file_path: 'scripts/sum.js', file_content: 'return input.reduce((a,b)=>a+b, 0)' },
          ] } }],
        }
      if (step === 3) return { tool_calls: [{ name: 'skill_run_script', arguments: { name: 'sums', file_path: 'scripts/sum.js', input: [4, 5] } }] }
      return { content: 'La suma es 6, y guardé el script.' }
    })
    const session = await createSession(api)
    session.messages.push({ role: 'user', content: 'Suma 1, 2 y 3 y guárdalo para después' })
    const result = await runConversation({
      api, memory: await new MemoryStore(api).load(), history: session.messages, state: session.state,
      sessionId: session.id, startedAt: session.created_at,
    })
    const toolResults = result.added.filter((m) => m.role === 'tool').map((m) => JSON.parse(m.content))
    expect(toolResults[0]).toMatchObject({ success: true, result: 6 })
    expect(toolResults[1].success).toBe(true)
    expect(toolResults[2]).toMatchObject({ success: true, result: 9 })
    expect(result.finalText).toContain('6')
  })
})
