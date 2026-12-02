// Tool registry for the Layla port (tools/registry.py + model_tools.py, reduced to the
// toolsets that make sense on a phone: memory, skills, session_search, todo, cronjob).
import type { Api } from './db.ts'
import { CRONJOB_SCHEMA, cronjobTool } from './cron.ts'
import { MEMORY_SCHEMA, memoryTool, type MemoryStore } from './memory.ts'
import { prompt } from './prompts.ts'
import { SESSION_SEARCH_SCHEMA, TODO_SCHEMA, sessionSearch, todoTool, type SessionState } from './sessions.ts'
import {
  SKILL_MANAGE_SCHEMA,
  SKILL_VIEW_SCHEMA,
  SKILLS_LIST_SCHEMA,
  skillManage,
  skillView,
  skillsList,
  type SkillContext,
} from './skills.ts'

interface Schema {
  name: string
  description: string
  parameters: Record<string, unknown>
}

const ALL_SCHEMAS: Schema[] = [
  { ...MEMORY_SCHEMA, description: prompt('MEMORY_TOOL_DESCRIPTION') || MEMORY_SCHEMA.description },
  SKILLS_LIST_SCHEMA,
  SKILL_VIEW_SCHEMA,
  SKILL_MANAGE_SCHEMA,
  SESSION_SEARCH_SCHEMA,
  { ...TODO_SCHEMA, description: prompt('TODO_TOOL_DESCRIPTION') || TODO_SCHEMA.description },
  CRONJOB_SCHEMA,
]

export const EMOJI: Record<string, string> = {
  memory: '🧠',
  skills_list: '📚',
  skill_view: '📖',
  skill_manage: '📝',
  session_search: '🔎',
  todo_list: '✅',
  cronjob_manage: '⏰',
}

/** The background review fork only gets the learning tools (background_review._review_tool_whitelist). */
export const REVIEW_TOOLS = ['memory', 'skills_list', 'skill_view', 'skill_manage']
export const ALL_TOOLS = ALL_SCHEMAS.map((s) => s.name)

export function toolDefinitions(names: string[] = ALL_TOOLS) {
  return ALL_SCHEMAS.filter((s) => names.includes(s.name)).map((s) => ({
    type: 'function' as const,
    function: { name: s.name, description: s.description, parameters: s.parameters },
  }))
}

export interface ToolRuntime {
  api: Api
  memory: MemoryStore
  state: SessionState
  sessionId: number | null
  skills: SkillContext
  allowed: string[]
}

export interface ToolOutcome {
  /** JSON text returned to the model. */
  content: string
  /** Short label for the chat UI. */
  summary: string
  success: boolean
}

function label(name: string, args: Record<string, unknown>, result: Record<string, unknown>): string {
  const icon = EMOJI[name] ?? '🔧'
  if (!result.success) return `${icon} ${name}: ${String(result.error ?? 'failed').slice(0, 120)}`
  switch (name) {
    case 'memory':
      return `${icon} Memory (${args.target === 'user' ? 'USER.md' : 'MEMORY.md'}): ${result.message ?? 'saved'}`
    case 'skill_view':
      return `${icon} Loaded skill ${args.name}${args.file_path ? `/${args.file_path}` : ''}`
    case 'skill_manage': {
      const ops = Array.isArray(args.operations) ? (args.operations as { action?: string; name?: string }[]) : [args as { action?: string; name?: string }]
      return `${icon} ${ops.map((o) => `${o.action} ${o.name ?? ''}`.trim()).join(', ')}`
    }
    case 'skills_list':
      return `${icon} Listed ${result.count ?? 0} skills`
    case 'session_search':
      return `${icon} Searched past sessions${args.query ? `: ${args.query}` : ''}`
    case 'todo_list':
      return `${icon} Todo list updated`
    case 'cronjob_manage':
      return `${icon} Cron ${args.action}${result.message ? `: ${result.message}` : ''}`
    default:
      return `${icon} ${name}`
  }
}

export async function runTool(name: string, rawArgs: string, rt: ToolRuntime): Promise<ToolOutcome> {
  let args: Record<string, unknown> = {}
  let result: Record<string, unknown>
  try {
    const parsed = JSON.parse(rawArgs || '{}')
    args = parsed && typeof parsed === 'object' ? parsed : {}
  } catch {
    result = { success: false, error: 'Arguments were not valid JSON. Retry with a valid JSON object.' }
    return { content: JSON.stringify(result), summary: label(name, args, result), success: false }
  }
  try {
    if (!rt.allowed.includes(name)) {
      result = { success: false, error: `Tool '${name}' is not available here. Available: ${rt.allowed.join(', ')}` }
    } else {
      switch (name) {
        case 'memory':
          result = await memoryTool(rt.memory, args)
          break
        case 'skills_list':
          result = await skillsList(rt.api, args.category as string | undefined)
          break
        case 'skill_view':
          result = await skillView(rt.api, String(args.name ?? ''), args.file_path as string | undefined, rt.skills)
          if (result.success && !rt.state.loadedSkills.includes(String(args.name))) rt.state.loadedSkills.push(String(args.name))
          break
        case 'skill_manage':
          result = await skillManage(rt.api, args, rt.skills)
          break
        case 'session_search':
          result = await sessionSearch(rt.api, args, rt.sessionId)
          break
        case 'todo_list':
          result = todoTool(rt.state, args)
          break
        case 'cronjob_manage':
          result = await cronjobTool(rt.api, args)
          break
        default:
          result = { success: false, error: `Unknown tool '${name}'.` }
      }
    }
  } catch (error) {
    result = { success: false, error: error instanceof Error ? error.message : String(error) }
  }
  return { content: JSON.stringify(result), summary: label(name, args, result), success: !!result.success }
}
