// Port of tools/skill_manager_tool.py, tools/skills_tool.py and tools/skill_usage.py from
// Hermes Agent (MIT, Copyright (c) 2025 Nous Research).
//
// A skill is a SKILL.md (YAML frontmatter with name + description, then a markdown body)
// plus optional supporting files under references/ and templates/. Files live in the
// `files` table at "skills/<name>/...", usage counters in `skill_meta`.
// Not ported: categories as directories, the security scanner, the approval gate, the
// skills hub, and scripts/ (nothing can run them on a phone).
import { deleteFile, exec, listFiles, logActivity, readFile, sql, writeFile, type Api } from './db.ts'

export const MAX_NAME_LENGTH = 64
export const MAX_DESCRIPTION_LENGTH = 1024
export const SKILL_PROMPT_DESC_LIMIT = 60
export const MAX_SKILL_CONTENT_CHARS = 100_000
const VALID_NAME_RE = /^[a-z0-9][a-z0-9._-]*$/
const NAME_RULE = 'Use lowercase letters, numbers, hyphens, dots, and underscores.'
const ALLOWED_SUBDIRS = ['references', 'templates', 'scripts', 'assets']

type Result = Record<string, unknown> & { success: boolean }
const err = (error: string, extra: Record<string, unknown> = {}): Result => ({ success: false, error, ...extra })

export interface SkillMeta {
  name: string
  category: string | null
  created_by: 'agent' | 'user'
  state: 'active' | 'stale' | 'archived'
  pinned: number
  use_count: number
  view_count: number
  patch_count: number
  created_at: number
  last_used_at: number | null
  last_viewed_at: number | null
}

export interface SkillInfo extends SkillMeta {
  description: string
  content: string
}

const skillPath = (name: string, file = 'SKILL.md') => `skills/${name}/${file}`

// --- frontmatter ---

export function parseFrontmatter(content: string): { data: Record<string, string>; body: string } | null {
  const text = content.replace(/^\uFEFF/, '')
  if (!text.startsWith('---')) return null
  const end = /\n---\s*\n/.exec(text.slice(3))
  if (!end) return null
  const yaml = text.slice(3, end.index + 3)
  const data: Record<string, string> = {}
  let lastKey: string | null = null
  for (const line of yaml.split('\n')) {
    const m = /^([A-Za-z0-9_-]+):\s*(.*)$/.exec(line)
    if (m) {
      lastKey = m[1]
      data[lastKey] = m[2].trim().replace(/^(['"])(.*)\1$/, '$2')
    } else if (lastKey && /^\s+\S/.test(line) && !data[lastKey].startsWith('|')) {
      data[lastKey] = `${data[lastKey]} ${line.trim()}`.trim()
    }
  }
  return { data, body: text.slice(end.index + end[0].length + 3) }
}

function validateName(name: string): string | null {
  if (!name) return 'Skill name is required.'
  if (name.length > MAX_NAME_LENGTH) return `Skill name exceeds ${MAX_NAME_LENGTH} characters.`
  return VALID_NAME_RE.test(name) ? null : `Invalid skill name '${name}'. ${NAME_RULE} Must start with a letter or digit.`
}

function validateFrontmatter(content: string): string | null {
  if (!content.trim()) return 'Content cannot be empty.'
  const text = content.replace(/^\uFEFF/, '')
  if (!text.startsWith('---')) return 'SKILL.md must start with YAML frontmatter (---). See existing skills for format.'
  if (!/\n---\s*\n/.test(text.slice(3))) return "SKILL.md frontmatter is not closed. Ensure you have a closing '---' line."
  const parsed = parseFrontmatter(text)
  if (!parsed) return 'Frontmatter must be a YAML mapping (key: value pairs).'
  for (const field of ['name', 'description']) {
    if (!(field in parsed.data)) return `Frontmatter must include '${field}' field.`
  }
  if (parsed.data.description.length > MAX_DESCRIPTION_LENGTH)
    return `Description exceeds ${MAX_DESCRIPTION_LENGTH} characters.`
  if (!parsed.body.trim())
    return 'SKILL.md must have content after the frontmatter (instructions, procedures, etc.).'
  return null
}

const descriptionOf = (content: string | null) => parseFrontmatter(content ?? '')?.data.description?.trim() ?? null

function descriptionBudgetError(content: string, before: string | null = null): string | null {
  const desc = descriptionOf(content) ?? ''
  if (desc.length <= SKILL_PROMPT_DESC_LIMIT || (before !== null && desc === descriptionOf(before))) return null
  return (
    `Description is ${desc.length} chars; a skill description must fit the ` +
    `${SKILL_PROMPT_DESC_LIMIT}-char skill index (one sentence, trigger first, ends with a ` +
    `period, without repeating the category name). The index clips anything longer. ` +
    `Move detail into the skill body.`
  )
}

function validateFilePath(filePath: string): string | null {
  if (!filePath) return 'file_path is required.'
  if (filePath.startsWith('/') || filePath.includes('..') || filePath.includes('\\'))
    return "file_path must be RELATIVE to the skill's own directory, e.g. 'references/api.md'."
  const first = filePath.split('/')[0]
  if (!ALLOWED_SUBDIRS.includes(first) || filePath.split('/').length < 2)
    return `file_path must start with one of: ${ALLOWED_SUBDIRS.map((d) => d + '/').join(', ')}`
  return null
}

// --- fuzzy patch (simplified tools/fuzzy_match.py: exact, then whitespace-tolerant) ---

function escapeRegex(s: string) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

export function findAndReplace(
  content: string,
  oldString: string,
  newString: string,
  replaceAll: boolean,
): { result: string; count: number } | { error: string } {
  if (oldString === newString) return { error: 'old_string and new_string are identical; nothing to change.' }
  let count = content.split(oldString).length - 1
  if (count > 0) {
    if (count > 1 && !replaceAll)
      return { error: `old_string matches ${count} places. Include more surrounding context, or set replace_all=true.` }
    return {
      result: replaceAll ? content.split(oldString).join(newString) : content.replace(oldString, () => newString),
      count: replaceAll ? count : 1,
    }
  }
  // Whitespace-tolerant: any run of whitespace in old_string matches any run in the file.
  const pattern = oldString
    .trim()
    .split(/\s+/)
    .map(escapeRegex)
    .join('\\s+')
  if (!pattern) return { error: 'old_string is empty.' }
  const re = new RegExp(pattern, 'g')
  const matches = content.match(re)
  count = matches?.length ?? 0
  if (count === 0)
    return { error: 'old_string not found in the file. Re-read the skill with skill_view and copy the text exactly.' }
  if (count > 1 && !replaceAll)
    return { error: `old_string matches ${count} places. Include more surrounding context, or set replace_all=true.` }
  return {
    result: replaceAll ? content.replace(re, () => newString) : content.replace(new RegExp(pattern), () => newString),
    count: replaceAll ? count : 1,
  }
}

// --- store ---

export async function getMeta(api: Api, name: string): Promise<SkillMeta | null> {
  const rows = await sql(api, 'SELECT * FROM skill_meta WHERE name = ?', [name])
  return (rows[0] as unknown as SkillMeta) ?? null
}

export async function listSkills(api: Api, { includeArchived = false } = {}): Promise<SkillInfo[]> {
  const metas = (await sql(api, 'SELECT * FROM skill_meta ORDER BY name')) as unknown as SkillMeta[]
  const out: SkillInfo[] = []
  for (const meta of metas) {
    if (!includeArchived && meta.state === 'archived') continue
    const content = await readFile(api, skillPath(meta.name))
    if (content === null) continue
    out.push({ ...meta, content, description: descriptionOf(content) ?? '' })
  }
  return out
}

async function recordHistory(api: Api, name: string, path: string, content: string | null, action: string, source: string) {
  await exec(
    api,
    'INSERT INTO skill_history (name, path, content, action, source, created_at) VALUES (?, ?, ?, ?, ?, ?)',
    [name, path, content, action, source, Date.now()],
  )
}

export interface SkillContext {
  /** 'background_review' and 'curator' runs mark skills agent-created and archive instead of delete. */
  origin: 'foreground' | 'background_review' | 'curator' | 'user'
  /** Read-before-write guard for background review: skill files viewed during this run. */
  viewed?: Set<string>
}

async function bumpPatch(api: Api, name: string) {
  await exec(api, 'UPDATE skill_meta SET patch_count = patch_count + 1, last_used_at = ? WHERE name = ?', [
    Date.now(),
    name,
  ])
}

export async function bumpView(api: Api, name: string) {
  const now = Date.now()
  await exec(
    api,
    "UPDATE skill_meta SET view_count = view_count + 1, use_count = use_count + 1, last_viewed_at = ?, last_used_at = ?, state = CASE WHEN state = 'stale' THEN 'active' ELSE state END WHERE name = ?",
    [now, now, name],
  )
}

function readGuard(ctx: SkillContext, name: string, file: string): Result | null {
  if (ctx.origin !== 'background_review' || !ctx.viewed) return null
  if (ctx.viewed.has(`${name}/${file}`)) return null
  return err(
    `Read-before-write: call skill_view(name='${name}'${file === 'SKILL.md' ? '' : `, file_path='${file}'`}) during this review before changing ${file}, then retry once.`,
  )
}

export async function createSkill(api: Api, name: string, content: string, category: string | null, ctx: SkillContext): Promise<Result> {
  const problem =
    validateName(name) ??
    validateFrontmatter(content) ??
    (content.length > MAX_SKILL_CONTENT_CHARS ? `SKILL.md content is ${content.length} characters (limit: ${MAX_SKILL_CONTENT_CHARS}).` : null) ??
    descriptionBudgetError(content)
  if (problem) return err(problem)
  const existing = await getMeta(api, name)
  if (existing && existing.state !== 'archived') return err(`A skill named '${name}' already exists.`)
  await writeFile(api, skillPath(name), content)
  await exec(
    api,
    `INSERT OR REPLACE INTO skill_meta (name, category, created_by, state, pinned, use_count, view_count, patch_count, created_at, last_used_at)
     VALUES (?, ?, ?, 'active', 0, 0, 0, 0, ?, ?)`,
    [name, category, ctx.origin === 'background_review' || ctx.origin === 'curator' ? 'agent' : 'user', Date.now(), Date.now()],
  )
  await recordHistory(api, name, 'SKILL.md', content, 'create', ctx.origin)
  await logActivity(api, 'skill_created', `${name} (${ctx.origin})`)
  ctx.viewed?.add(`${name}/SKILL.md`)
  return {
    success: true,
    message: `Skill '${name}' created.`,
    path: `skills/${name}`,
    hint: `To add reference files or templates, use skill_manage with write_file and file_path='references/example.md'.`,
  }
}

async function requireSkill(api: Api, name: string): Promise<Result | null> {
  const meta = await getMeta(api, name)
  if (!meta || meta.state === 'archived' || (await readFile(api, skillPath(name))) === null) {
    const names = (await listSkills(api)).map((s) => s.name)
    return err(`Skill '${name}' not found.${names.length ? ` Available: ${names.join(', ')}` : ''}`)
  }
  return null
}

export async function editSkill(api: Api, name: string, content: string, ctx: SkillContext): Promise<Result> {
  const problem = validateFrontmatter(content) ?? (await requireSkill(api, name))?.error ?? null
  if (problem) return err(String(problem))
  const guard = readGuard(ctx, name, 'SKILL.md')
  if (guard) return guard
  const before = await readFile(api, skillPath(name))
  const budget = descriptionBudgetError(content, before)
  if (budget) return err(budget)
  await writeFile(api, skillPath(name), content)
  await recordHistory(api, name, 'SKILL.md', content, 'edit', ctx.origin)
  await bumpPatch(api, name)
  await logActivity(api, 'skill_improved', `${name}: full rewrite (${ctx.origin})`)
  return { success: true, message: `Skill '${name}' updated (full rewrite).` }
}

export async function patchSkill(
  api: Api,
  name: string,
  oldString: string,
  newString: string,
  filePath: string | null,
  replaceAll: boolean,
  ctx: SkillContext,
): Promise<Result> {
  if (!oldString) return err("patch needs old_string (the text to find), or 'content' for a full rewrite.")
  if (newString === undefined || newString === null) return err('patch needs new_string (use "" to delete the match).')
  const missing = await requireSkill(api, name)
  if (missing) return missing
  const file = filePath || 'SKILL.md'
  if (filePath) {
    const pathError = validateFilePath(filePath)
    if (pathError) return err(pathError)
  }
  const content = await readFile(api, skillPath(name, file))
  if (content === null) return err(`File not found: ${file}`)
  const guard = readGuard(ctx, name, file)
  if (guard) return guard
  const replaced = findAndReplace(content, oldString, newString, replaceAll)
  if ('error' in replaced) return err(replaced.error, { file_preview: content.slice(0, 500) })
  if (file === 'SKILL.md') {
    const broken = validateFrontmatter(replaced.result)
    if (broken) return err(`Patch would break SKILL.md structure: ${broken}`)
    const budget = descriptionBudgetError(replaced.result, content)
    if (budget) return err(budget)
  }
  await writeFile(api, skillPath(name, file), replaced.result)
  await recordHistory(api, name, file, replaced.result, 'patch', ctx.origin)
  await bumpPatch(api, name)
  await logActivity(api, 'skill_improved', `${name}: patched ${file} (${ctx.origin})`)
  return {
    success: true,
    message: `Patched ${file} in skill '${name}' (${replaced.count} replacement${replaced.count > 1 ? 's' : ''}).`,
  }
}

export async function deleteSkill(api: Api, name: string, absorbedInto: string | null, ctx: SkillContext): Promise<Result> {
  const missing = await requireSkill(api, name)
  if (missing) return missing
  const meta = (await getMeta(api, name))!
  if (meta.pinned) return err(`Skill '${name}' is pinned; unpin it before deleting.`)
  const target = absorbedInto?.trim()
  if (target) {
    if (target === name) return err(`absorbed_into='${target}' cannot equal the skill being deleted.`)
    if (await requireSkill(api, target))
      return err(`absorbed_into='${target}' does not exist. Create or patch the umbrella skill first, then retry the delete.`)
  }
  const note = target ? ` Content absorbed into '${target}'.` : ''
  if (ctx.origin !== 'foreground' && ctx.origin !== 'user') {
    // Unattended deletes are recoverable: archive instead of removing.
    await exec(api, "UPDATE skill_meta SET state = 'archived' WHERE name = ?", [name])
    await logActivity(api, 'skill_archived', `${name} (${ctx.origin})${note}`)
    return { success: true, message: `Skill '${name}' archived.${note}`, _archived: true }
  }
  await recordHistory(api, name, 'SKILL.md', await readFile(api, skillPath(name)), 'delete', ctx.origin)
  for (const path of await listFiles(api, `skills/${name}/`)) await deleteFile(api, path)
  await exec(api, 'DELETE FROM skill_meta WHERE name = ?', [name])
  await logActivity(api, 'skill_deleted', `${name} (${ctx.origin})${note}`)
  return { success: true, message: `Skill '${name}' deleted.${note}` }
}

export async function writeSkillFile(api: Api, name: string, filePath: string, fileContent: string, ctx: SkillContext): Promise<Result> {
  const pathError = validateFilePath(filePath)
  if (pathError) return err(pathError)
  if (typeof fileContent !== 'string') return err('file_content is required.')
  if (fileContent.length > MAX_SKILL_CONTENT_CHARS) return err(`${filePath} is too large; split it into smaller files.`)
  const missing = await requireSkill(api, name)
  if (missing) return err(`${missing.error} Create it first with action='create'.`)
  if ((await readFile(api, skillPath(name, filePath))) !== null) {
    const guard = readGuard(ctx, name, filePath)
    if (guard) return guard
  }
  await writeFile(api, skillPath(name, filePath), fileContent)
  await recordHistory(api, name, filePath, fileContent, 'write_file', ctx.origin)
  await bumpPatch(api, name)
  await logActivity(api, 'skill_improved', `${name}: wrote ${filePath} (${ctx.origin})`)
  ctx.viewed?.add(`${name}/${filePath}`)
  return { success: true, message: `File '${filePath}' written to skill '${name}'.` }
}

export async function removeSkillFile(api: Api, name: string, filePath: string, ctx: SkillContext): Promise<Result> {
  const pathError = validateFilePath(filePath)
  if (pathError) return err(pathError)
  const missing = await requireSkill(api, name)
  if (missing) return missing
  if ((await readFile(api, skillPath(name, filePath))) === null) {
    const available = (await listFiles(api, `skills/${name}/`))
      .map((p) => p.slice(`skills/${name}/`.length))
      .filter((p) => p !== 'SKILL.md')
    return err(`File '${filePath}' not found in skill '${name}'.`, { available_files: available })
  }
  const guard = readGuard(ctx, name, filePath)
  if (guard) return guard
  await deleteFile(api, skillPath(name, filePath))
  await recordHistory(api, name, filePath, null, 'remove_file', ctx.origin)
  await bumpPatch(api, name)
  return { success: true, message: `File '${filePath}' removed from skill '${name}'.` }
}

// --- tool entry points ---

export async function skillsList(api: Api, category?: string): Promise<Result> {
  const skills = (await listSkills(api)).filter((s) => !category || s.category === category)
  return {
    success: true,
    skills: skills.map((s) => ({
      name: s.name,
      description: s.description,
      ...(s.category ? { category: s.category } : {}),
    })),
    count: skills.length,
    hint: 'Use skill_view(name) to load full content.',
  }
}

export async function skillView(api: Api, name: string, filePath: string | undefined, ctx: SkillContext): Promise<Result> {
  const missing = await requireSkill(api, name)
  if (missing) return missing
  const files = await listFiles(api, `skills/${name}/`)
  const linked: Record<string, string[]> = {}
  for (const path of files) {
    const rel = path.slice(`skills/${name}/`.length)
    if (rel === 'SKILL.md') continue
    const [dir] = rel.split('/')
    ;(linked[dir] ??= []).push(rel)
  }
  if (filePath) {
    const content = await readFile(api, skillPath(name, filePath))
    if (content === null) return err(`File '${filePath}' not found in skill '${name}'.`, { linked_files: linked })
    ctx.viewed?.add(`${name}/${filePath}`)
    return { success: true, name, file_path: filePath, content }
  }
  const content = (await readFile(api, skillPath(name)))!
  ctx.viewed?.add(`${name}/SKILL.md`)
  await bumpView(api, name)
  return {
    success: true,
    name,
    content,
    ...(Object.keys(linked).length ? { linked_files: linked } : {}),
  }
}

export interface SkillOp {
  action: string
  name?: string
  content?: string
  category?: string
  old_string?: string
  new_string?: string
  replace_all?: boolean
  file_path?: string
  file_content?: string
  absorbed_into?: string
}

export async function skillManage(api: Api, args: Record<string, unknown>, ctx: SkillContext): Promise<Result> {
  let operations = args.operations as SkillOp[] | undefined
  if (!operations && args.action) operations = [args as unknown as SkillOp]
  if (!Array.isArray(operations) || operations.length === 0)
    return err("Missing 'operations': a list of {action, name, ...} ops; a single edit is a list of one.")
  if (operations.some((op) => op?.action === 'delete') && operations.length > 1)
    return err('delete must be the sole op in its call.')

  // Atomic: snapshot every touched skill's files and restore them if any op fails.
  const touched = [...new Set(operations.map((op) => String(op?.name ?? args.name ?? '')))]
  const snapshot = new Map<string, { files: Map<string, string>; meta: SkillMeta | null }>()
  for (const name of touched) {
    const files = new Map<string, string>()
    for (const path of await listFiles(api, `skills/${name}/`)) files.set(path, (await readFile(api, path)) ?? '')
    snapshot.set(name, { files, meta: await getMeta(api, name) })
  }

  const results: Result[] = []
  for (const [i, raw] of operations.entries()) {
    const op = (raw ?? {}) as SkillOp
    const name = String(op.name ?? args.name ?? '')
    const nameError = validateName(name)
    let result: Result
    if (nameError) result = err(nameError)
    else
      switch (op.action) {
        case 'create':
          result = await createSkill(api, name, String(op.content ?? ''), op.category ?? null, ctx)
          break
        case 'edit':
          result = await editSkill(api, name, String(op.content ?? ''), ctx)
          break
        case 'patch':
          if (op.content && (op.old_string || op.new_string !== undefined))
            result = err("patch takes EITHER old_string/new_string (targeted fix) OR content (full rewrite), not both.")
          else if (op.content) result = await editSkill(api, name, op.content, ctx)
          else
            result = await patchSkill(api, name, String(op.old_string ?? ''), op.new_string as string, op.file_path ?? null, !!op.replace_all, ctx)
          break
        case 'delete':
          result = await deleteSkill(api, name, op.absorbed_into ?? null, ctx)
          break
        case 'write_file':
          result = await writeSkillFile(api, name, String(op.file_path ?? ''), op.file_content as string, ctx)
          break
        case 'remove_file':
          result = await removeSkillFile(api, name, String(op.file_path ?? ''), ctx)
          break
        default:
          result = err(`Unknown action '${op.action}'. Use: create, patch, delete, write_file, remove_file`)
      }
    if (!result.success) {
      await rollback(api, snapshot)
      return err(`Operation ${i + 1} (${op.action}) failed: ${result.error} Every touched skill was rolled back.`, {
        ...(result.file_preview ? { file_preview: result.file_preview } : {}),
      })
    }
    results.push(result)
  }
  return results.length === 1 ? results[0] : { success: true, results }
}

async function rollback(api: Api, snapshot: Map<string, { files: Map<string, string>; meta: SkillMeta | null }>) {
  for (const [name, { files, meta }] of snapshot) {
    for (const path of await listFiles(api, `skills/${name}/`)) if (!files.has(path)) await deleteFile(api, path)
    for (const [path, content] of files) await writeFile(api, path, content)
    await exec(api, 'DELETE FROM skill_meta WHERE name = ?', [name])
    if (meta) {
      await exec(
        api,
        `INSERT INTO skill_meta (name, category, created_by, state, pinned, use_count, view_count, patch_count, created_at, last_used_at, last_viewed_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [meta.name, meta.category, meta.created_by, meta.state, meta.pinned, meta.use_count, meta.view_count, meta.patch_count, meta.created_at, meta.last_used_at, meta.last_viewed_at],
      )
    }
  }
}

/** The <available_skills> index lines (prompt_builder.build_skills_system_prompt). */
export async function skillIndexLines(api: Api): Promise<string[]> {
  const skills = await listSkills(api)
  const byCategory = new Map<string, SkillInfo[]>()
  for (const s of skills) {
    const key = s.category || s.name
    byCategory.set(key, [...(byCategory.get(key) ?? []), s])
  }
  const lines: string[] = []
  for (const category of [...byCategory.keys()].sort()) {
    const rows = byCategory.get(category)!
    const clip = (d: string) => (d.length > SKILL_PROMPT_DESC_LIMIT ? d.slice(0, SKILL_PROMPT_DESC_LIMIT - 1) + '…' : d)
    if (rows.length > 1) lines.push(`  ${category}:`)
    const indent = rows.length > 1 ? '    ' : '  '
    for (const s of rows) lines.push(s.description ? `${indent}- ${s.name}: ${clip(s.description)}` : `${indent}- ${s.name}`)
  }
  return lines
}

/** UI: restore a SKILL.md version from history. */
export async function restoreVersion(api: Api, historyId: number) {
  const rows = await sql(api, 'SELECT * FROM skill_history WHERE id = ?', [historyId])
  const row = rows[0]
  if (!row || typeof row.content !== 'string') throw new Error('That version has no content to restore.')
  const name = String(row.name)
  if (!(await getMeta(api, name))) {
    await exec(
      api,
      "INSERT INTO skill_meta (name, created_by, state, created_at) VALUES (?, 'user', 'active', ?)",
      [name, Date.now()],
    )
  }
  await exec(api, "UPDATE skill_meta SET state = 'active' WHERE name = ?", [name])
  await writeFile(api, skillPath(name, String(row.path)), row.content)
  await recordHistory(api, name, String(row.path), row.content, 'restore', 'user')
}

export const SKILLS_LIST_SCHEMA = {
  name: 'skills_list',
  description: 'List available skills (name + description). Use skill_view(name) to load full content.',
  parameters: {
    type: 'object',
    properties: { category: { type: 'string', description: 'Optional category filter to narrow results' } },
    required: [],
  },
}

export const SKILL_VIEW_SCHEMA = {
  name: 'skill_view',
  description:
    "Load a skill's SKILL.md, or one of its linked references or templates. The first call returns SKILL.md plus a 'linked_files' dict; call again with file_path to read one.",
  parameters: {
    type: 'object',
    properties: {
      name: { type: 'string', description: 'The skill name (use skills_list to see available skills).' },
      file_path: {
        type: 'string',
        description:
          "OPTIONAL: Path to a linked file within the skill (e.g., 'references/api.md', 'templates/email.md'). Omit to get the main SKILL.md content.",
      },
    },
    required: ['name'],
  },
}

export const SKILL_MANAGE_SCHEMA = {
  name: 'skill_manage',
  description:
    'Create, update or delete skills: your procedural memory for recurring ' +
    'tasks. The operations apply atomically — any failure rolls ' +
    'every touched skill back. Ops: create (must precede that skill\'s other ' +
    'ops), patch (targeted old_string/new_string fix — preferred), ' +
    'write_file/remove_file (supporting files), delete (sole ' +
    `op only). Description: max ${SKILL_PROMPT_DESC_LIMIT} chars, 'Use when <trigger>. <behavior>.', never ` +
    'the category name (the index shows it). Write lessons, not logs: ' +
    'imperative rule + why, no PR numbers/dates/incident narration, one ' +
    'rule per lesson, references/ named by topic (extend before adding). ' +
    'SKILL.md format: "---\\nname: <name>\\ndescription: <one line>\\n---\\n" then a markdown body.',
  parameters: {
    type: 'object',
    properties: {
      operations: {
        type: 'array',
        description:
          'Ordered ops (a single edit is a list of one); each names its target skill (lowercase, hyphens/underscores, max 64 chars).',
        items: {
          type: 'object',
          properties: {
            action: { type: 'string', enum: ['create', 'patch', 'write_file', 'remove_file', 'delete'] },
            name: { type: 'string' },
            content: {
              type: 'string',
              description:
                'create: full SKILL.md text (YAML frontmatter + markdown body). patch: full rewrite (REPLACES the whole file; last resort — read it via skill_view() first).',
            },
            category: { type: 'string', description: "create only: optional category (e.g. 'cooking')." },
            old_string: { type: 'string', description: 'patch: text to find.' },
            new_string: { type: 'string', description: 'patch: replacement; empty string deletes the match.' },
            replace_all: { type: 'boolean', description: 'patch: replace all occurrences.' },
            file_path: {
              type: 'string',
              description:
                "write_file/remove_file (or patch of a supporting file): path RELATIVE to the skill, first segment references/ or templates/, e.g. 'references/api.md'.",
            },
            file_content: { type: 'string', description: 'write_file: full text of the supporting file.' },
            absorbed_into: {
              type: 'string',
              description: 'delete only: umbrella skill that absorbed this one (must exist).',
            },
          },
          required: ['action', 'name'],
        },
      },
    },
    required: ['operations'],
  },
}
