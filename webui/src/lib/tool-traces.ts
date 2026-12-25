import type { ToolProgressEvent } from "@/lib/types";

interface ToolCall {
  name?: unknown;
  arguments?: unknown;
  function?: { name?: unknown; arguments?: unknown };
}

export function formatToolCallTrace(call: unknown): string | null {
  if (!call || typeof call !== "object") return null;
  const item: ToolCall = call;
  const name = typeof item.function?.name === "string" ? item.function.name : item.name;
  if (typeof name !== "string" || !name) return null;
  const args = item.function?.arguments ?? item.arguments;
  if (typeof args === "string" && args.trim()) return `${name}(${args})`;
  if (args && typeof args === "object") {
    const serialized = JSON.stringify(args);
    if (serialized !== "{}" && serialized !== "[]") return `${name}(${serialized})`;
  }
  return `${name}()`;
}

const CANONICAL_TRACE_CACHE_LIMIT = 2048;
const canonicalTraceCache = new Map<string, string>();

export function canonicalToolTrace(line: string): string {
  const cached = canonicalTraceCache.get(line);
  if (cached !== undefined) return cached;
  const trimmed = line.trim();
  const match = /^([a-zA-Z0-9_.-]+)\((.*)\)$/.exec(trimmed);
  let result = trimmed;
  if (match) {
    const args = match[2].trim();
    try {
      result = `${match[1]}(${args ? JSON.stringify(JSON.parse(args)) : ""})`;
    } catch { /* Non-JSON arguments keep their literal form. */ }
  }
  if (canonicalTraceCache.size >= CANONICAL_TRACE_CACHE_LIMIT) {
    canonicalTraceCache.delete(canonicalTraceCache.keys().next().value!);
  }
  canonicalTraceCache.set(line, result);
  return result;
}

const PHASE_RANK: Record<string, number> = { start: 1, end: 2, error: 3 };

function isToolProgress(value: unknown): value is ToolProgressEvent {
  if (!value || typeof value !== "object") return false;
  const item: ToolCall & { phase?: unknown } = value;
  return typeof item.phase === "string" && Object.hasOwn(PHASE_RANK, item.phase)
    && ((typeof item.name === "string" && !!item.name)
      || (typeof item.function?.name === "string" && !!item.function.name));
}

export function normalizeToolProgressEvents(events: unknown): ToolProgressEvent[] {
  return Array.isArray(events) ? events.filter(isToolProgress) : [];
}

function toolEventKey(event: ToolProgressEvent): string {
  if (event.call_id) return `call:${event.call_id}`;
  return formatToolCallTrace(event) ?? JSON.stringify(event);
}

export function mergeToolProgressEvents(
  previous: ToolProgressEvent[] | undefined,
  incoming: ToolProgressEvent[],
): ToolProgressEvent[] {
  if (!previous?.length) return incoming;
  if (!incoming.length) return previous;
  const next = previous.slice();
  const positions = new Map(next.map((event, index) => [toolEventKey(event), index]));
  for (const event of incoming) {
    const key = toolEventKey(event);
    const index = positions.get(key) ?? next.length;
    const existing = next[index];
    if (!existing) positions.set(key, index);
    if (!existing || (PHASE_RANK[String(event.phase)] ?? 0) >= (PHASE_RANK[String(existing.phase)] ?? 0)) {
      next[index] = existing ? { ...existing, ...event } : event;
    }
  }
  return next;
}

export function toolTraceLinesFromEvents(events: unknown): string[] {
  if (!Array.isArray(events)) return [];
  const seen = new Set<string>();
  const lines: string[] = [];
  for (const event of events) {
    if (!isToolProgress(event)) continue;
    const id = event.call_id;
    if (id && typeof id === "string") {
      if (seen.has(id)) continue;
      seen.add(id);
    }
    const line = formatToolCallTrace(event);
    if (line) lines.push(line);
  }
  return lines;
}

export function mergeUniqueToolTraceLines(
  previousTraces: string[], lines: string[],
): { traces: string[]; added: boolean } {
  const seen = new Set(previousTraces.map(canonicalToolTrace));
  const traces = previousTraces.slice();
  for (const line of lines) {
    const key = canonicalToolTrace(line);
    if (seen.has(key)) continue;
    seen.add(key);
    traces.push(line);
  }
  return { traces, added: traces.length !== previousTraces.length };
}

// Rebuild structured lines from the same merged events the row will display.
export function mergeToolProgress(
  previousTraces: string[], previousEvents: ToolProgressEvent[] | undefined,
  incomingTraces: string[], incomingEvents: ToolProgressEvent[],
) {
  const toolEvents = mergeToolProgressEvents(previousEvents, incomingEvents);
  const candidates = mergeUniqueToolTraceLines(previousTraces, incomingTraces).traces;
  const keys = new Set([...toolTraceLinesFromEvents(previousEvents), ...toolTraceLinesFromEvents(incomingEvents)]
    .map(canonicalToolTrace));
  const other = candidates.filter((line) => !keys.has(canonicalToolTrace(line)));
  const { traces } = mergeUniqueToolTraceLines(other, toolTraceLinesFromEvents(toolEvents));
  return { toolEvents, traces };
}

export function mergeToolProgressTraceLines(
  previousTraces: string[], previousEvents: ToolProgressEvent[] | undefined,
  incomingTraces: string[], incomingEvents: ToolProgressEvent[],
): string[] {
  return mergeToolProgress(previousTraces, previousEvents, incomingTraces, incomingEvents).traces;
}
