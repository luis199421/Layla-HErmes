// Light mode (Layla port addition): the same agent, tools and learning loop with much
// shorter instructions, for slow models such as Layla's Streaming MoE. Hermes Agent's full
// prompts and tool schemas are ~4,700 tokens per turn plus ~2,500 for a review; on a model
// streaming its experts from flash, processing that before the first word can take minutes.
// Here the same rules fit in roughly a third of that.

export const LITE_GUIDANCE =
  'You remember the user across sessions with the memory tool (short, lasting facts) and keep ' +
  'how-to knowledge as skills: before a task, load a matching skill with skill_view and follow it; ' +
  'after you work out a reusable procedure or the user corrects you, save it with skill_manage. ' +
  'Use session_search when the user refers to an earlier conversation.'

export const LITE_PLATFORM_HINT =
  "You run inside the Layla app on the user's phone. No terminal, no Python, no files here. " +
  'When asked for a program or game, write the full code in a fenced code block with its language and do not try ' +
  'to run it (execute_code is only for your own small JavaScript calculations). Layla has a Python Interpreter ' +
  'app (console only, no graphics) where the user can import saved .py files. Keep replies short: they are read on a phone.'

export function liteSkillsBlock(indexLines: string[]): string {
  if (!indexLines.length) return ''
  return `## Skills (load the relevant one with skill_view before the task)\n<available_skills>\n${indexLines.join('\n')}\n</available_skills>`
}

export const LITE_PLATFORM_HINT_SHELL =
  "You run inside the Layla app on the user's phone. terminal runs Bash in Layla (python3 = Python 3 stdlib, node = " +
  'QuickJS); web_search searches the web. The user confirms each run, so do a whole step in one command. When asked ' +
  "for a program, write it to a file (cat > x.py <<'EOF' ... EOF), run it if it ends by itself, fix errors, then show " +
  'the code in a fenced code block. No input(), graphics or endless loops. Keep replies short: they are read on a phone.'

/** One-line tool descriptions; parameter descriptions are dropped (types and enums stay). */
export const LITE_TOOL_DESCRIPTIONS: Record<string, string> = {
  memory:
    "Save lasting facts. target 'user' = who the user is; 'memory' = your notes. operations: [{action: add|patch|remove, content, old_text}]. Keep entries short.",
  skills_list: 'List your skills.',
  skill_view: "Load a skill's SKILL.md (or a file_path inside it) before doing that kind of task.",
  skill_manage:
    "Create or fix skills. operations: [{action: 'create', name, content: '---\\nname: x\\ndescription: Use when ...\\n---\\n1. step'}] or [{action: 'patch', name, old_string, new_string}] or write_file {name, file_path: 'scripts/x.js', file_content}. Description max 60 chars.",
  skills_install: 'Install skills from a GitHub link the user gave you.',
  skill_run_script: "Run a skill's scripts/<name>.js with optional input.",
  execute_code:
    'Run a short JavaScript snippet for your own calculation or API call; return the result. Never for programs the user asked you to write.',
  web_extract: 'Read web pages as text: {urls: [...]}.',
  terminal: 'Run a Bash command in Layla (python3, node, files): {command}. Returns its output.',
  web_search: 'Search the web: {query}.',
  session_search: 'Search past conversations: {query}, or read one with {session_id}.',
  todo_list: 'Task list for multi-step work: {todos: [{id, content, status}], merge}.',
  cronjob_manage:
    "Reminders and scheduled tasks. create {prompt, schedule: 'in 30m' | 'every 2h' | 'every day 9am' | 'every monday 9am', name}; list; update/pause/resume/remove/run {job_id}.",
}

/** Removes "description" fields from a JSON schema, keeping types, enums and required lists. */
export function stripDescriptions(schema: unknown): unknown {
  if (Array.isArray(schema)) return schema.map(stripDescriptions)
  if (!schema || typeof schema !== 'object') return schema
  const out: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(schema as Record<string, unknown>)) {
    if (key === 'description' && typeof value === 'string') continue
    if (key === 'properties' && value && typeof value === 'object') {
      out[key] = Object.fromEntries(Object.entries(value as Record<string, unknown>).map(([k, v]) => [k, stripDescriptions(v)]))
    } else out[key] = stripDescriptions(value)
  }
  return out
}

const LITE_MEMORY_PART =
  "- memory tool: lasting facts stated in the conversation — about the user (target 'user') or the environment " +
  "(target 'memory'). Never guess traits; one fact in one place.\n"
const LITE_SKILL_PART =
  '- skill_manage: if a reusable procedure, a user correction or preference for a kind of task, or a better way ' +
  'appeared, patch the skill that covers it (skill_view it first) or create one. Steps and pitfalls, no story.\n'

export const LITE_REVIEW = {
  combined: `Review the conversation above and save what is worth keeping, then stop:\n${LITE_MEMORY_PART}${LITE_SKILL_PART}If nothing is worth saving, reply 'Nothing to save.'`,
  memory: `Review the conversation above and save what is worth keeping, then stop:\n${LITE_MEMORY_PART}If nothing is worth saving, reply 'Nothing to save.'`,
  skills: `Review the conversation above and update your skills, then stop:\n${LITE_SKILL_PART}If nothing is worth saving, reply 'Nothing to save.'`,
}
