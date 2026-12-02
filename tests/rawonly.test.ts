// The situation seen on a real phone: api.github.com fails ("Failed to fetch") from Layla's
// WebView while raw.githubusercontent.com and Hugging Face work.
import { afterEach, describe, expect, it, vi } from 'vitest'
import { migrate, readFile } from '../src/hermes/db.ts'
import { syncUpstream, shortCommit } from '../src/hermes/upstreamSync.ts'
import { prompt, setUpstreamOverride } from '../src/hermes/prompts.ts'
import { inspectGithub, installFound, updateInstalledSkills, skillsInstallTool } from '../src/hermes/hub.ts'
import { pendingNetJobs, queueNetJob } from '../src/hermes/net.ts'
import { runTool } from '../src/hermes/tools.ts'
import { MemoryStore } from '../src/hermes/memory.ts'
import { makeFakeApi } from './fakeApi.ts'

afterEach(() => {
  vi.unstubAllGlobals()
  setUpstreamOverride({}, null)
})

const ok = (body: string) => ({ ok: true, status: 200, json: async () => JSON.parse(body), text: async () => body, headers: new Headers() })
const notFound = () => ({ ok: false, status: 404, json: async () => ({}), text: async () => '', headers: new Headers() })

function rawOnly(files: Record<string, string>) {
  vi.stubGlobal('fetch', async (url: string) => {
    if (url.startsWith('https://api.github.com/')) throw new TypeError('Failed to fetch')
    const m = /^https:\/\/raw\.githubusercontent\.com\/(.+?)(\?.*)?$/.exec(url)
    if (m && m[1] in files) return ok(files[m[1]])
    return notFound()
  })
}

const PY: Record<string, string> = {
  'NousResearch/hermes-agent/main/agent/prompt_builder.py': 'DEFAULT_AGENT_IDENTITY = "You are Hermes Agent, from raw."\nSESSION_SEARCH_GUIDANCE = "s"\nSKILLS_GUIDANCE = "k"\n',
  'NousResearch/hermes-agent/main/agent/background_review.py': '_MEMORY_REVIEW_PROMPT = "memory r"\n_SKILL_REVIEW_PROMPT = "skill r"\n_COMBINED_REVIEW_PROMPT = "Memory c"\n',
  'NousResearch/hermes-agent/main/tools/memory_tool.py': 'MEMORY_SCHEMA = {"description": "memory d"}\n',
  'NousResearch/hermes-agent/main/tools/todo_tool.py': 'TODO_SCHEMA = {"description": "todo d"}\n',
}

async function setup() {
  const fake = await makeFakeApi()
  await migrate(fake.api)
  return fake
}

describe('Hermes Agent update without api.github.com', () => {
  it('reads the files from raw main and identifies the version by content', async () => {
    const { api } = await setup()
    rawOnly(PY)
    const first = await syncUpstream(api, { force: true })
    expect(first.status).toBe('updated')
    expect(first.commit).toMatch(/^main@[0-9a-f]{12}$/)
    expect(shortCommit(first.commit)).toMatch(/^main · [0-9a-f]{7}$/)
    expect(prompt('DEFAULT_AGENT_IDENTITY')).toBe('You are Hermes Agent, from raw.')
    expect((await syncUpstream(api, { force: true })).status).toBe('up_to_date')
    // a sync queued earlier (when it failed) is closed once the screen succeeds
    await queueNetJob(api, 'upstream_sync')
    await syncUpstream(api, { force: true })
    expect(await pendingNetJobs(api)).toHaveLength(0)
    rawOnly({ ...PY, 'NousResearch/hermes-agent/main/agent/prompt_builder.py': PY['NousResearch/hermes-agent/main/agent/prompt_builder.py'].replace('from raw', 'v2') })
    const second = await syncUpstream(api, { force: true })
    expect([second.status, second.changed]).toEqual(['updated', ['DEFAULT_AGENT_IDENTITY']])
  })
})

describe('skills without api.github.com', () => {
  const FILES = {
    'acme/skills/main/cooking/SKILL.md': '---\nname: cooking\ndescription: Use when cooking.\n---\n\nSee references/units.md and run scripts/scale.js.\n',
    'acme/skills/main/cooking/references/units.md': '# units',
    'acme/skills/main/cooking/scripts/scale.js': 'return input * 2',
  }

  it('installs a skill folder link from raw files, with the files it mentions', async () => {
    const { api } = await setup()
    rawOnly(FILES)
    const [found] = await inspectGithub('https://github.com/acme/skills/tree/main/cooking')
    expect(found).toMatchObject({ name: 'cooking', ref: 'main', files: ['references/units.md', 'scripts/scale.js'] })
    expect(await skillsInstallTool(api, { url: 'https://github.com/acme/skills/tree/main/cooking' })).toMatchObject({ success: true })
    expect(await readFile(api, 'skills/cooking/scripts/scale.js')).toBe('return input * 2')
  })

  it('a whole-repository link is queued for the background task', async () => {
    const { api } = await setup()
    rawOnly(FILES)
    const out = await runTool('skills_install', JSON.stringify({ url: 'https://github.com/acme/skills' }), {
      api, memory: await new MemoryStore(api).load(), state: { turnsSinceMemory: 0, itersSinceSkill: 0, todos: [], loadedSkills: [] },
      sessionId: null, skills: { origin: 'foreground' }, allowed: ['skills_install'],
    })
    expect(JSON.parse(out.content)).toMatchObject({ queued: true })
    expect((await pendingNetJobs(api))[0].kind).toBe('skills_install')
  })

  it('installed skills still update by comparing the published SKILL.md', async () => {
    const { api } = await setup()
    rawOnly(FILES)
    for (const f of await inspectGithub('https://github.com/acme/skills/tree/main/cooking')) await installFound(api, f)
    rawOnly({ ...FILES, 'acme/skills/main/cooking/SKILL.md': FILES['acme/skills/main/cooking/SKILL.md'].replace('cooking.', 'cooking dinner.') })
    expect((await updateInstalledSkills(api)).updated).toEqual(['cooking'])
    expect(await readFile(api, 'skills/cooking/SKILL.md')).toContain('cooking dinner.')
    expect((await updateInstalledSkills(api)).updated).toEqual([])
  })
})
