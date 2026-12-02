import { afterEach, describe, expect, it, vi } from 'vitest'
import { migrate, getSetting, setSetting } from '../src/hermes/db.ts'
import { isFetchBlocked, pendingNetJobs, queueNetJob } from '../src/hermes/net.ts'
import { runTool } from '../src/hermes/tools.ts'
import { MemoryStore } from '../src/hermes/memory.ts'
import { downloadLatestBuild, storedBuild } from '../src/hermes/appBuild.ts'
import { runTask } from '../src/task/core.ts'
import { listSkills } from '../src/hermes/skills.ts'
import { APP_VERSION } from '../src/hermes/updates.ts'
import { setUpstreamOverride } from '../src/hermes/prompts.ts'
import { makeFakeApi } from './fakeApi.ts'

afterEach(() => {
  vi.unstubAllGlobals()
  setUpstreamOverride({}, null)
})

const blocked = () => vi.stubGlobal('fetch', async () => { throw new TypeError('Failed to fetch') })
const ok = (body: string) => ({ ok: true, status: 200, json: async () => JSON.parse(body), text: async () => body, headers: new Headers() })
const notFound = () => ({ ok: false, status: 404, json: async () => ({}), text: async () => '', headers: new Headers() })

async function setup() {
  const fake = await makeFakeApi()
  await migrate(fake.api)
  return fake
}

describe('when Layla blocks the screen’s connections', () => {
  it('recognises a blocked fetch, not an HTTP error', () => {
    expect(isFetchBlocked(new TypeError('Failed to fetch'))).toBe(true)
    expect(isFetchBlocked(new TypeError('NetworkError when attempting to fetch resource.'))).toBe(true)
    expect(isFetchBlocked(new Error('GitHub answered HTTP 404'))).toBe(false)
  })

  it('skills_install is queued for the background task instead of failing', async () => {
    const { api } = await setup()
    blocked()
    const out = await runTool('skills_install', JSON.stringify({ url: 'https://github.com/acme/skills' }), {
      api, memory: await new MemoryStore(api).load(), state: { turnsSinceMemory: 0, itersSinceSkill: 0, todos: [], loadedSkills: [] },
      sessionId: null, skills: { origin: 'foreground' }, allowed: ['skills_install'],
    })
    expect(JSON.parse(out.content)).toMatchObject({ success: true, queued: true })
    expect((await pendingNetJobs(api)).map((j) => j.kind)).toEqual(['skills_install'])
    // the same job is not queued twice
    await queueNetJob(api, 'skills_install', { url: 'https://github.com/acme/skills' })
    expect(await pendingNetJobs(api)).toHaveLength(1)
  })

  it('the background task does the queued work with its own network', async () => {
    const { api, notifications } = await setup()
    await queueNetJob(api, 'skills_install', { url: 'https://github.com/acme/skills' })
    await queueNetJob(api, 'upstream_sync')
    vi.stubGlobal('fetch', async (url: string) => {
      if (url === 'https://api.github.com/repos/acme/skills') return ok(JSON.stringify({ default_branch: 'main' }))
      if (url.includes('/repos/acme/skills/git/trees/main')) return ok(JSON.stringify({ tree: [{ path: 'x/SKILL.md', type: 'blob', sha: 's', size: 10 }] }))
      if (url.includes('raw.githubusercontent.com/acme/skills/main/x/SKILL.md')) return ok('---\nname: x\ndescription: Use when testing.\n---\n\nDo it.\n')
      if (url === 'https://api.github.com/repos/NousResearch/hermes-agent/commits/main') return ok(JSON.stringify({ sha: 'e'.repeat(40) }))
      if (url.includes('NousResearch/hermes-agent/' + 'e'.repeat(40))) return ok('DEFAULT_AGENT_IDENTITY = "You are Hermes Agent, test."\n')
      return notFound()
    })
    const output = await runTask(api, 'bundled')
    expect(output).toContain('net job skills_install: installed: x (installed)')
    expect(output).toContain('net job upstream_sync: updated')
    expect(await pendingNetJobs(api)).toHaveLength(0)
    expect((await listSkills(api)).map((s) => s.name)).toEqual(['x'])
    expect(notifications.some((n) => n.message.includes('skills installed: x'))).toBe(true)
  })
})

describe('new app builds through the database', () => {
  const html = (v: string) => `<!doctype html><meta name="hermes-version" content="${v}" /><div id="root"></div>`

  it('downloads a newer build, stores it, and ignores older or broken ones', async () => {
    const { api } = await setup()
    vi.stubGlobal('fetch', async (url: string) => {
      if (url.includes('github.io')) throw new TypeError('Failed to fetch') // Pages not enabled
      if (url.includes('/main/')) return notFound()
      if (url.includes('version.json')) return ok(JSON.stringify({ version: '99.0.0' }))
      if (url.includes('hermes.html')) return ok(html('99.0.0'))
      return notFound()
    })
    expect(await downloadLatestBuild(api)).toBe('99.0.0')
    expect((await storedBuild(api))?.version).toBe('99.0.0')
    expect(await downloadLatestBuild(api)).toBeNull() // already stored
    // a broken download is never stored
    await setSetting(api, 'app.build', JSON.stringify({ version: '100.0.0', html: '<html>oops</html>', fetched_at: 0 }))
    expect(await storedBuild(api)).toBeNull()
    expect(APP_VERSION).not.toBe('99.0.0')
  })

  it('the background task downloads it for the single-file install, not the online one', async () => {
    const { api } = await setup()
    vi.stubGlobal('fetch', async (url: string) => {
      if (url.includes('version.json')) return ok(JSON.stringify({ version: '99.0.0' }))
      if (url.includes('hermes.html')) return ok(html('99.0.0'))
      if (url.includes('huggingface')) return ok('[]')
      return notFound()
    })
    await setSetting(api, 'app.install', 'web')
    await runTask(api, 'bundled')
    expect(await storedBuild(api)).toBeNull()
    await setSetting(api, 'task.update_check_at', '0')
    await setSetting(api, 'app.install', 'file')
    const out = await runTask(api, 'bundled')
    expect(out).toContain('Hermes 99.0.0 downloaded')
    expect((await storedBuild(api))?.version).toBe('99.0.0')
    expect(await getSetting(api, 'app.install')).toBe('file')
  })
})
