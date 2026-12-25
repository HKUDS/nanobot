import { m } from '#lib/paraglide/messages.js'
import type { Step, ToolStep } from '#lib/types/thread.js'

import { isString } from './guard.js'
import { fileName } from './path.js'
import { sayClock } from './wait.js'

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

type Say = () => string

/**
 * Reading the clock has words of its own.
 */
type Worded = Exclude<ToolKind, 'time'>

/**
 * What each did, what each is doing, and what each could not do.
 */
const VERBS: Record<Worded, [done: Say, doing: Say, failed: Say]> = {
  ask: [m.tool_ask_done, m.tool_ask_doing, m.tool_ask_failed],
  change: [m.tool_change_done, m.tool_change_doing, m.tool_change_failed],
  delegate: [
    m.tool_delegate_done,
    m.tool_delegate_doing,
    m.tool_delegate_failed,
  ],
  fetch: [m.tool_fetch_done, m.tool_fetch_doing, m.tool_fetch_failed],
  find: [m.tool_find_done, m.tool_find_doing, m.tool_find_failed],
  image: [m.tool_image_done, m.tool_image_doing, m.tool_image_failed],
  look: [m.tool_look_done, m.tool_look_doing, m.tool_look_failed],
  message: [
    m.tool_message_done,
    m.tool_message_doing,
    m.tool_message_failed,
  ],
  read: [m.tool_read_done, m.tool_read_doing, m.tool_read_failed],
  run: [m.tool_run_done, m.tool_run_doing, m.tool_run_failed],
  schedule: [
    m.tool_schedule_done,
    m.tool_schedule_doing,
    m.tool_schedule_failed,
  ],
  search: [m.tool_search_done, m.tool_search_doing, m.tool_search_failed],
  use: [m.tool_use_done, m.tool_use_doing, m.tool_use_failed],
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
  if (kind === 'time') return sayClock(step)
  const [done, doing, failed] = VERBS[kind]
  const target = targetOf(step)
  return {
    verb: { done, running: doing, failed }[step.state](),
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
 * What it is about can be told while it goes on, and is worth watching.
 */
const WATCHED = new Set<ToolKind>([
  'change',
  'fetch',
  'find',
  'look',
  'read',
  'run',
  'search',
])

export function isWatched(step: ToolStep): boolean {
  const kind = toolKind(step.name)
  return WATCHED.has(kind) && (kind === 'run' || hasOutcome(step))
}

function hasOutcome({ edits, result, error }: ToolStep): boolean {
  return edits.length > 0 || Boolean(result ?? error)
}

/**
 * Told to the model, and only to it.
 */
const ASIDE = /\n+\[Consider this result in the context[^\]]*\]\s*$/u

export function withoutAside(text: string): string {
  return text.replace(ASIDE, '')
}

const QUOTED_LENGTH = 800

/**
 * A step as it is quoted: what it was, and what came of it.
 */
export function quoteOf(step: Step): string {
  if ('text' in step) return step.text.slice(0, QUOTED_LENGTH)
  const { verb, subject = '' } = describe(step)
  const outcome = outcomeOf(step).slice(0, QUOTED_LENGTH)
  return `${verb} ${subject}\n${outcome}`.trim()
}

function outcomeOf(step: Step): string {
  if (step.type !== 'tool') return ''
  return withoutAside(step.error ?? step.result ?? '')
}

/**
 * The language a file is written in, as far as its name tells.
 */
export function languageOf(path: string): string {
  const name = fileName(path)
  return name.includes('.') ? (name.split('.').at(-1) ?? '') : name
}
