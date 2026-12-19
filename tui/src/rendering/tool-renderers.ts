import type { ToolProgressEvent } from "../client"

interface ToolRenderOptions {
  workspace?: string
}

const PATH_DETAIL_LIMIT = 52

export function mergeToolEvent(
  previous: ToolProgressEvent | undefined,
  next: ToolProgressEvent,
): ToolProgressEvent {
  if (!previous) return next
  return {
    ...previous,
    ...next,
    arguments: next.arguments ?? previous.arguments,
    result: next.result ?? previous.result,
    error: next.error ?? previous.error,
    started_at_ms: next.started_at_ms ?? previous.started_at_ms,
    elapsed_ms: next.elapsed_ms ?? previous.elapsed_ms,
  }
}

export function renderToolEvent(
  event: ToolProgressEvent,
  options: ToolRenderOptions = {},
): string {
  const phase = event.phase || "start"
  const marker = phase === "error" ? "×" : phase === "end" ? "✓" : "›"
  const name = (event.name || "tool").trim()
  const args = record(event.arguments)
  const result = record(event.result)
  const detail = phase === "error"
    ? compact(event.error)
    : toolDetail(name, phase, args, result, event, options)
  return `  ${marker} ${toolLabel(name, phase, args, event.result)}${detail ? `  ${detail}` : ""}`
}

function toolLabel(
  name: string,
  phase: string,
  args: Record<string, unknown>,
  rawResult: unknown,
): string {
  if (name === "clock") {
    if (clockSleepSeconds(args) > 0) {
      if (phase === "end" && isClockInterrupted(rawResult)) return "Wait interrupted"
      return phase === "end" ? "Waited" : phase === "error" ? "Wait failed" : "Waiting"
    }
    return phase === "end" ? "Checked time" : phase === "error" ? "Check time failed" : "Checking time"
  }
  if (/^(?:exec|exec_command|shell|run_command)$/u.test(name)) {
    const command = compact(args.command ?? args.cmd)
    if (/(?:^|\s)(?:pytest|ruff|pyright|basedpyright|cargo\s+test|go\s+test|(?:bun|npm|pnpm|yarn)(?:\s+run)?\s+test)(?:\s|$)/iu.test(command)) {
      return "Testing"
    }
    return phase === "end" ? "Ran" : phase === "error" ? "Command failed" : "Running"
  }
  if (/^(?:read_file|read)$/u.test(name)) return "Read"
  if (/^(?:write_file|write)$/u.test(name)) return phase === "end" ? "Edited" : "Editing"
  if (/^(?:edit_file|apply_patch|edit)$/u.test(name)) return phase === "end" ? "Edited" : "Editing"
  if (/^(?:spawn|spawn_agent)$/u.test(name)) {
    return phase === "end" ? "Delegated" : phase === "error" ? "Delegation failed" : "Delegating"
  }
  if (name === "web_search") return "Search web"
  if (name === "rg") return phase === "end" ? "Searched files" : phase === "error" ? "Search failed" : "Searching files"
  if (name === "web_fetch") return "Fetch"
  return name
}

function toolDetail(
  name: string,
  phase: string,
  args: Record<string, unknown>,
  result: Record<string, unknown>,
  event: ToolProgressEvent,
  options: ToolRenderOptions,
): string {
  if (name === "clock") return formatClockDetail(phase, args, event)
  if (/^(?:exec|exec_command|shell|run_command)$/u.test(name)) {
    return compact(args.command ?? args.cmd ?? result.output)
  }
  if (/^(?:read_file|write_file|edit_file|apply_patch|read|write|edit)$/u.test(name)) {
    return compactPath(args.path ?? args.file_path ?? result.path, options.workspace)
  }
  if (/^(?:spawn|spawn_agent)$/u.test(name)) return compact(args.label ?? args.task, 56)
  if (name === "web_search") return compact(args.query ?? args.q)
  if (name === "rg" && Array.isArray(args.args)) {
    return compact(args.args.map((arg) =>
      typeof arg === "string" && arg && !/[\s"']/u.test(arg) ? arg : JSON.stringify(arg),
    ).join(" "))
  }
  if (name === "web_fetch") return compact(args.url)
  if (/session/u.test(name)) return compact(args.session_key ?? args.chat_id ?? args.query)
  if (Object.keys(args).length) return compact(args)
  return Object.keys(result).length ? compact(result) : ""
}

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {}
}

function clockSleepSeconds(args: Record<string, unknown>): number {
  const value = args.sleep_seconds
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? Math.round(value) : 0
}

function isClockInterrupted(rawResult: unknown): boolean {
  return typeof rawResult === "string" && rawResult.trim().startsWith("Interrupted by pending input at ")
}

function formatClockDuration(seconds: number): string {
  const clamped = Math.max(0, Math.round(seconds))
  if (clamped < 60) return `${clamped}s`
  if (clamped < 3600) return clamped % 60 ? `${Math.floor(clamped / 60)}m ${clamped % 60}s` : `${Math.floor(clamped / 60)}m`
  const rem = Math.floor((clamped % 3600) / 60)
  return rem ? `${Math.floor(clamped / 3600)}h ${rem}m` : `${Math.floor(clamped / 3600)}h`
}

function formatClockDetail(phase: string, args: Record<string, unknown>, event: ToolProgressEvent): string {
  const sleep = clockSleepSeconds(args)
  if (sleep <= 0) {
    if (typeof event.result !== "string") return ""
    const match = /(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2}):(\d{2}) UTC$/u.exec(event.result.trim())
    if (!match) return ""
    const date = new Date(Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3]), Number(match[4]), Number(match[5]), Number(match[6])))
    return Number.isNaN(date.getTime())
      ? ""
      : [date.getHours(), date.getMinutes(), date.getSeconds()].map((n) => String(n).padStart(2, "0")).join(":")
  }
  if (phase === "end" && isClockInterrupted(event.result) && typeof event.elapsed_ms === "number") {
    const ms = Math.max(0, event.elapsed_ms)
    return ms > 0 && ms < 1000 ? `${Math.max(0.1, Math.round(ms / 100) / 10)}s` : formatClockDuration(ms / 1000)
  }
  return formatClockDuration(sleep)
}

function compact(value: unknown, limit = 88): string {
  if (value == null || value === "") return ""
  const serialized = typeof value === "string" ? value : JSON.stringify(value)
  const text = (serialized || String(value)).replace(/\s+/gu, " ").trim()
  return text.length > limit ? `${text.slice(0, limit - 1)}…` : text
}

function compactPath(value: unknown, workspace?: string): string {
  if (value == null || value === "") return ""
  const normalized = String(value).replace(/\\/gu, "/").replace(/\/+$/u, "")
  const relative = workspaceRelativePath(normalized, workspace)
  if (relative.length <= PATH_DETAIL_LIMIT) return relative

  const parts = relative.split("/").filter(Boolean)
  let tail = parts.pop() || relative
  if (tail.length + 1 >= PATH_DETAIL_LIMIT) {
    return `…${tail.slice(-(PATH_DETAIL_LIMIT - 1))}`
  }
  while (parts.length) {
    const candidate = `${parts.at(-1)}/${tail}`
    if (`…/${candidate}`.length > PATH_DETAIL_LIMIT) break
    tail = candidate
    parts.pop()
  }
  return `…/${tail}`
}

function workspaceRelativePath(path: string, workspace?: string): string {
  if (!workspace) return path
  const base = workspace.replace(/\\/gu, "/").replace(/\/+$/u, "")
  const caseInsensitive = /^[a-z]:\//iu.test(path) || /^[a-z]:\//iu.test(base)
  const comparedPath = caseInsensitive ? path.toLowerCase() : path
  const comparedBase = caseInsensitive ? base.toLowerCase() : base
  if (comparedPath === comparedBase) return path.split("/").at(-1) || path
  if (comparedPath.startsWith(`${comparedBase}/`)) return path.slice(base.length + 1)
  return path
}
