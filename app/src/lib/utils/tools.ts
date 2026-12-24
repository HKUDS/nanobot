import { m } from '#lib/paraglide/messages.js'
import type { Step, ToolStep } from '#lib/types/thread.js'

import { isString } from './guard.js'
import { fileName } from './path.js'

export type ToolKind =
  | 'ask'
  | 'change'
  | 'delegate'
  | 'fetch'
  | 'find'
  | 'image'
  | 'look'
  | 'message'
  | 'read'
  | 'run'
  | 'schedule'
  | 'search'
  | 'time'
  | 'use'

const KINDS: Record<string, ToolKind> = {
  apply_patch: 'change',
  clock: 'time',
  cron: 'schedule',
  edit_file: 'change',
  exec: 'run',
  exec_session: 'run',
  find_files: 'find',
  generate_image: 'image',
  grep: 'find',
  learn_about_runtime: 'ask',
  list_dir: 'look',
  list_exec_sessions: 'look',
  local_trigger: 'schedule',
  message: 'message',
  read_file: 'read',
  read_session: 'read',
  rg: 'find',
  run_cli_app: 'run',
  search_sessions: 'find',
  send_session_message: 'message',
  subagent: 'delegate',
  tool_search: 'find',
  web_fetch: 'fetch',
  web_search: 'search',
  write_file: 'change',
}

/**
 * What each did, and what each is doing.
 */
const VERBS: Record<ToolKind, [done: () => string, doing: () => string]> = {
  ask: [m.tool_ask_done, m.tool_ask_doing],
  change: [m.tool_change_done, m.tool_change_doing],
  delegate: [m.tool_delegate_done, m.tool_delegate_doing],
  fetch: [m.tool_fetch_done, m.tool_fetch_doing],
  find: [m.tool_find_done, m.tool_find_doing],
  image: [m.tool_image_done, m.tool_image_doing],
  look: [m.tool_look_done, m.tool_look_doing],
  message: [m.tool_message_done, m.tool_message_doing],
  read: [m.tool_read_done, m.tool_read_doing],
  run: [m.tool_run_done, m.tool_run_doing],
  schedule: [m.tool_schedule_done, m.tool_schedule_doing],
  search: [m.tool_search_done, m.tool_search_doing],
  time: [m.tool_time_done, m.tool_time_doing],
  use: [m.tool_use_done, m.tool_use_doing],
}

const SUBJECTS = [
  'command',
  'path',
  'file_path',
  'pattern',
  'query',
  'url',
  'prompt',
  'task',
  'name',
  'message',
  'content',
  'action',
]

export function toolKind(name: string): ToolKind {
  return KINDS[name] ?? 'use'
}

/**
 * The name of a tool from an MCP server, without what only machines need.
 */
function toolTitle(name: string): string {
  const [, server, tool] = /^mcp_{1,2}(.+?)__(.+)$/u.exec(name) ?? []
  return tool ? `${server} · ${tool}` : name
}

function targetOf({ name, args }: ToolStep): string | undefined {
  // `call_tool` stands for another one.
  if (name === 'call_tool' && isString(args.name)) {
    return toolTitle(args.name)
  }
  if (toolKind(name) === 'use') return toolTitle(name)
  const key = SUBJECTS.find((item) => isString(args[item]) && args[item])
  return key ? String(args[key]) : undefined
}

export interface Saying {
  verb: string
  subject?: string
}

function sayTool(step: ToolStep): Saying {
  const kind = toolKind(step.name)
  const [done, doing] = VERBS[kind]
  const target = targetOf(step)
  return {
    verb: step.state === 'running' ? doing() : done(),
    subject:
      kind === 'change' && target ? fileName(target) : firstLine(target),
  }
}

function firstLine(text = ''): string {
  return text.trim().split('\n')[0] ?? ''
}

const SAY: {
  [K in Step['type']]: (step: Extract<Step, { type: K }>) => Saying
} = {
  tool: sayTool,
  thought: ({ state }) => ({
    verb: state === 'running' ? m.agent_thinking() : m.tool_thought(),
  }),
  remark: ({ text }) => ({ verb: firstLine(text) }),
  withheld: ({ count }) => ({ verb: m.agent_withheld({ count }) }),
}

/**
 * A step in a few words, such as "Read" and the file it read.
 */
export function describe<T extends Step>(step: T): Saying {
  return (SAY[step.type] as (step: T) => Saying)(step)
}

/**
 * The language a file is written in, as far as its name tells.
 */
export function languageOf(path: string): string {
  const name = fileName(path)
  return name.includes('.') ? (name.split('.').at(-1) ?? '') : name
}
