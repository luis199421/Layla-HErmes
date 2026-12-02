// Port of tools/memory_tool.py + tools/memory_tool_store.py from Hermes Agent
// (MIT, Copyright (c) 2025 Nous Research).
//
// Two stores, MEMORY.md (agent notes, 2200 chars) and USER.md (user profile, 1375 chars),
// each a list of entries joined by "\n§\n". The system prompt gets a FROZEN snapshot taken
// at session start; writes during the session go to storage but never change the prompt.
// Writes are batches of add/patch/remove operations checked against the final char budget.
// Not ported: file locking, drift backups, approval staging and the injection scanner.
import { readFile, writeFile, type Api } from './db.ts'

export type Target = 'memory' | 'user'

export const ENTRY_DELIMITER = '\n§\n'
export const MEMORY_BLOCK_HEADERS: Record<Target, string> = {
  memory: 'MEMORY (your personal notes)',
  user: 'USER PROFILE (who the user is)',
}
const PATHS: Record<Target, string> = { memory: 'memories/MEMORY.md', user: 'memories/USER.md' }
export const DEFAULT_LIMITS: Record<Target, number> = { memory: 2200, user: 1375 }

const PATCH_DROP_HINT =
  "To drop text inside an entry, patch a longer span that contains it; 'remove' deletes the whole entry."

type Result = Record<string, unknown> & { success: boolean }

const err = (error: string, extra: Record<string, unknown> = {}): Result => ({ success: false, error, ...extra })

// Typography a model re-types differently: quotes -> "'", dashes -> "-", whitespace runs -> one space.
function normalizeForMatch(text: string): string {
  return String(text)
    .replace(/\\n/g, ' ')
    .replace(/["`‘’‚‛“”„‟]/g, "'")
    .replace(/[‐-―−]/g, '-')
    .split(/\s+/)
    .filter(Boolean)
    .join(' ')
}

function substringMatches(entries: string[], oldText: string): number[] {
  const exact = entries.flatMap((e, i) => (e.includes(oldText) ? [i] : []))
  if (exact.length) return exact
  const needle = normalizeForMatch(oldText)
  if (!/[\p{L}\p{N}]/u.test(needle)) return []
  return entries.flatMap((e, i) => (normalizeForMatch(e).includes(needle) ? [i] : []))
}

function findUniqueMatch(entries: string[], oldText: string): { index: number | null; ambiguous: boolean } {
  const exact = entries.flatMap((e, i) => (e === oldText ? [i] : []))
  const matches = exact.length ? exact : substringMatches(entries, oldText)
  if (new Set(matches.map((i) => entries[i])).size > 1) return { index: null, ambiguous: true }
  return { index: matches.length ? matches[0] : null, ambiguous: false }
}

function noMatchError(entries: string[], oldText: string, verb: string): string {
  const words = (t: string) => new Set(t.toLowerCase().match(/[\p{L}\p{N}_]+/gu) ?? [])
  const w = words(oldText)
  const closest = w.size
    ? entries
        .map((e, i) => ({ i, score: [...words(e)].filter((x) => w.has(x)).length / w.size }))
        .filter((x) => x.score >= 0.3)
        .sort((a, b) => b.score - a.score || a.i - b.i)
        .slice(0, 3)
        .map((x) => entries[x.i])
    : []
  const hint = oldText.includes('§')
    ? " old_text must come from ONE entry ('§' separates entries); use one op per entry."
    : ''
  return (
    `No entry matched '${oldText}'.${hint} Retry the ${verb} with old_text copied verbatim ` +
    `from the intended entry` +
    (closest.length ? ` (closest entries: ${closest.map((c) => JSON.stringify(c)).join(', ')}).` : '.')
  )
}

function spanOccurrences(text: string, span: string): number {
  let count = 0
  for (let i = 0; i + span.length <= text.length; i++) if (text.startsWith(span, i)) count++
  return count
}

export class MemoryStore {
  private entries: Record<Target, string[]> = { memory: [], user: [] }
  private snapshot: Record<Target, string> = { memory: '', user: '' }
  readonly limits: Record<Target, number>
  private api: Api

  constructor(api: Api, limits: Partial<Record<Target, number>> = {}) {
    this.api = api
    this.limits = { ...DEFAULT_LIMITS, ...limits }
  }

  static parse(raw: string | null): string[] {
    if (!raw) return []
    return [...new Set(raw.split(ENTRY_DELIMITER).map((e) => e.trim()).filter(Boolean))]
  }

  /** Loads both stores and freezes the system-prompt snapshot (call at session start). */
  async load() {
    for (const target of ['memory', 'user'] as Target[]) {
      this.entries[target] = MemoryStore.parse(await readFile(this.api, PATHS[target]))
      this.snapshot[target] = this.renderBlock(target, this.entries[target])
    }
    return this
  }

  getEntries(target: Target): string[] {
    return [...this.entries[target]]
  }

  /** Frozen load-time snapshot for the system prompt; null if empty. */
  formatForSystemPrompt(target: Target): string | null {
    return this.snapshot[target] || null
  }

  private charCount(target: Target, entries = this.entries[target]) {
    return entries.join(ENTRY_DELIMITER).length
  }

  private usagePct(target: Target, current: number) {
    const limit = this.limits[target]
    const pct = limit > 0 ? Math.min(100, Math.floor((current / limit) * 100)) : 0
    return `${pct}% — ${current.toLocaleString('en-US')}/${limit.toLocaleString('en-US')} chars`
  }

  private renderBlock(target: Target, entries: string[]): string {
    if (!entries.length) return ''
    const content = entries.join(ENTRY_DELIMITER)
    const sep = '═'.repeat(46)
    return `${sep}\n${MEMORY_BLOCK_HEADERS[target]} [${this.usagePct(target, content.length)}]\n${sep}\n${content}`
  }

  private async persist(target: Target, entries: string[]) {
    this.entries[target] = entries
    await writeFile(this.api, PATHS[target], entries.join(ENTRY_DELIMITER))
  }

  private success(target: Target, message?: string, extra: Record<string, unknown> = {}): Result {
    return {
      success: true,
      done: true,
      target,
      usage: this.usagePct(target, this.charCount(target)),
      entry_count: this.entries[target].length,
      ...(message ? { message } : {}),
      ...extra,
      note: 'Write saved. This update is complete — do not repeat it.',
    }
  }

  /** Re-reads storage first so the background task and the UI never overwrite each other. */
  private async reload(target: Target) {
    this.entries[target] = MemoryStore.parse(await readFile(this.api, PATHS[target]))
  }

  async add(target: Target, content: string): Promise<Result> {
    return this.applyBatch(target, [{ action: 'add', content }])
  }

  async applyBatch(target: Target, operations: MemoryOp[]): Promise<Result> {
    if (target !== 'memory' && target !== 'user') return err("target must be 'memory' or 'user'.")
    if (!Array.isArray(operations) || operations.length === 0) return err('operations list is empty.')
    await this.reload(target)
    const entries = this.entries[target]
    const limit = this.limits[target]
    const working = [...entries]
    const removed: Record<number, string> = {}
    const patched: Record<number, string> = {}

    for (let i = 0; i < operations.length; i++) {
      const op = operations[i] ?? ({} as MemoryOp)
      const act = op.action
      const pos = `Operation ${i + 1} (${act || 'unknown'})`
      let content = String(op.content ?? op.new_text ?? '')
      let oldText = String(op.old_text ?? '')
      if (act !== 'patch') {
        content = content.trim()
        oldText = oldText.trim()
      }
      const fail = (message: string, extra: Record<string, unknown> = {}) =>
        err(`${pos}: ${message} No operations were applied (batch is all-or-nothing).`, {
          usage: `${this.charCount(target)}/${limit}`,
          ...extra,
        })

      if (act === 'add') {
        if (!content) return fail('content is required.')
        if (!working.includes(content)) working.push(content)
        continue
      }
      if (act === 'replace') {
        return err("action 'replace' was removed: use 'patch' to edit part of an entry, or 'remove' + 'add'.")
      }
      if (act !== 'patch' && act !== 'remove') return fail('unknown action. Use add, patch, or remove.')
      if (!oldText.trim()) return fail('old_text is required.')
      if (act === 'patch' && !content.trim())
        return fail(`content is required — set it to the new text for the old_text span. ${PATCH_DROP_HINT}`)

      const { index, ambiguous } = findUniqueMatch(working, oldText)
      if (ambiguous) return fail(`'${oldText}' matched multiple distinct entries -- be more specific.`)
      if (index === null) return fail(noMatchError(working, oldText, act))

      const previous = working[index]
      if (act === 'remove') {
        working.splice(index, 1)
        removed[i + 1] = previous
        continue
      }
      const count = spanOccurrences(previous, oldText)
      const span = count ? oldText : null
      if (count > 1)
        return fail(
          `'${oldText}' appears ${count} times in the matched entry, and patch edits one span. Include more surrounding text so old_text occurs once.`,
        )
      // The match may have been typography-folded; then replace the whole entry's folded span.
      const after = span
        ? previous.replace(span, content)
        : normalizeForMatch(previous).replace(normalizeForMatch(oldText), content)
      if (after === previous) return fail(`Patch is a no-op: '${oldText}' -> '${content}' leaves the entry unchanged.`)
      working[index] = after
      patched[i + 1] = previous
    }

    if (entries.length && !working.length && !(operations.length === 1 && operations[0]?.action === 'remove')) {
      return err(
        'Refusing to empty the store: this batch would remove every entry from a previously non-empty store. ' +
          'Keep at least one entry — merge overlapping entries into a shorter one instead of removing the last one. ' +
          'To delete the final entry deliberately, remove it alone in a one-item batch. No operations were applied.',
      )
    }

    const newTotal = this.charCount(target, working)
    const grows = !(
      operations.every((op) => op?.action === 'remove') ||
      (operations.length === 1 && working.length === entries.length && working.every((e, i) => e === entries[i]))
    )
    if (grows && newTotal > limit) {
      if (operations.length === 1 && operations[0]?.action === 'add') {
        const over = newTotal - limit
        return err(
          `Memory at ${this.charCount(target)}/${limit} chars; adding this entry would exceed the limit by ${over} chars. ` +
            `Retry as ONE 'operations' batch that removes or shortens (patch) stale entries from current_entries below to free at least ` +
            `${over} chars AND adds this entry — the limit is checked only on the batch result.`,
          { current_entries: entries, usage: `${this.charCount(target)}/${limit}` },
        )
      }
      return err(
        `Applying all ${operations.length} operations would put memory at ${newTotal}/${limit} chars: free at least ${
          newTotal - limit
        } chars more. Add removes or shortening patches of other stale entries to the same batch, then retry. No operations were applied.`,
      )
    }

    if (working.length === entries.length && working.every((e, i) => e === entries[i])) {
      return this.success(target, 'Entry already exists (no duplicate added).')
    }
    await this.persist(target, working)
    return this.success(target, `Applied ${operations.length} operation(s).`, {
      ...(Object.keys(removed).length ? { removed_entries: removed } : {}),
      ...(Object.keys(patched).length ? { patched_entries: patched } : {}),
    })
  }

  /** UI helpers (the user editing memory by hand). */
  async setEntries(target: Target, entries: string[]) {
    await this.persist(target, [...new Set(entries.map((e) => e.trim()).filter(Boolean))])
  }
}

export interface MemoryOp {
  action: 'add' | 'patch' | 'remove' | 'replace'
  content?: string
  new_text?: string
  old_text?: string
}

export const MEMORY_SCHEMA = {
  name: 'memory',
  description:
    'Save durable facts to persistent memory that survive across sessions. Memory is ' +
    'injected into every future turn, so keep entries compact and high-signal.\n\n' +
    "HOW: make ALL your changes to one target in ONE call via an 'operations' array (each " +
    'item: {action, content?, old_text?}). The batch applies atomically and the char limit is ' +
    'checked only on the FINAL result — so a single call can remove/patch stale entries ' +
    'to free room AND add new ones, even when an add alone would overflow. The response ' +
    'reports current/limit chars and confirms completion; one batch call finishes the ' +
    "update, so don't repeat it.\n\n" +
    'WHEN: only for facts that apply to EVERY session regardless of task: who the user ' +
    'is, stable environment facts, standing conventions with no task home. Anything ' +
    'learned while doing a task (procedures, pitfalls, and the user\'s preferences and ' +
    "corrections for that kind of work) belongs in the task's skill via skill_manage, " +
    'where it loads only when relevant; memory is injected into every turn and must ' +
    'stay small.\n\n' +
    'IF FULL: an add is rejected with the current entries shown. Reissue as ONE batch that ' +
    'removes or shortens enough stale entries and adds the new one together.\n\n' +
    "TARGETS: 'user' = who the user is (name, role, preferences, style). 'memory' = your " +
    'notes (environment, conventions, tool quirks, lessons).\n\n' +
    'SKIP: trivial/obvious info, easily re-discovered facts, raw data dumps, task progress, ' +
    'completed-work logs, temporary TODO state (use session_search for those). Reusable ' +
    'procedures belong in a skill, not memory.',
  parameters: {
    type: 'object',
    properties: {
      target: {
        type: 'string',
        enum: ['memory', 'user'],
        description: "Which memory store: 'memory' for personal notes, 'user' for user profile.",
      },
      operations: {
        type: 'array',
        description:
          'Changes applied atomically in one call against the final char budget; a single change is a one-item list.',
        items: {
          type: 'object',
          properties: {
            action: { type: 'string', enum: ['add', 'patch', 'remove'] },
            content: {
              type: 'string',
              description:
                "Required for 'add' and 'patch'. For 'add', the new entry. For 'patch', the text that replaces old_text; the rest of the entry is kept.",
            },
            old_text: {
              type: 'string',
              description:
                "REQUIRED for 'patch' and 'remove': text from one entry. 'patch' replaces exactly this span (it must occur once in the entry); 'remove' deletes the whole entry. Omit for 'add'.",
            },
          },
          required: ['action'],
        },
      },
    },
    required: ['target', 'operations'],
  },
}

/** Tool entry point; accepts the advertised batch shape and the legacy single-op shape. */
export async function memoryTool(store: MemoryStore, args: Record<string, unknown>): Promise<Result> {
  const target = (args.target as Target) ?? 'memory'
  let operations = args.operations as MemoryOp[] | undefined
  if (!operations && args.action) {
    operations = [
      {
        action: args.action as MemoryOp['action'],
        content: (args.content ?? args.new_text) as string | undefined,
        old_text: args.old_text as string | undefined,
      },
    ]
  }
  if (!operations) {
    return err(
      "Missing required parameter: 'operations', a list of {action: add/patch/remove, content?, old_text?} changes; a single change is a one-item list.",
    )
  }
  if (!Array.isArray(operations)) return err('operations must be a list of {action, content?, old_text?} objects.')
  return store.applyBatch(target, operations)
}
