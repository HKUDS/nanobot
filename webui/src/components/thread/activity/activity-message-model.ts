import { canonicalToolTrace, mergeToolProgress, mergeUniqueToolTraceLines } from "@/lib/tool-traces";
import type { UIMessage } from "@/lib/types";
import { traceLines } from "./tool-event-utils";

export function coalesceActivityMessages(messages: UIMessage[]): UIMessage[] {
  const normalized: UIMessage[] = [];
  // undefined tracks the latest call across all turns; "" tracks only calls without a turn.
  const calls = new Map<string, Map<string | undefined, number>>();
  for (const message of messages) {
    if (message.kind !== "trace") {
      normalized.push(message);
      continue;
    }
    let index = -1;
    const events = message.toolEvents ?? [];
    for (const { call_id } of events) {
      if (!call_id) continue;
      const byTurn = calls.get(call_id);
      if (!byTurn) continue;
      index = Math.max(index, byTurn.get(message.turnId || undefined) ?? -1, byTurn.get("") ?? -1);
    }
    if (index < 0) {
      index = normalized.length;
      if (canMergeAdjacentProgress(normalized.at(-1), message)) index--;
    }
    const previous = normalized[index];
    normalized[index] = previous ? mergeTraceMessages(previous, message) : message;
    const turn = normalized[index].turnId || "";
    for (const { call_id } of events) {
      if (!call_id) continue;
      const byTurn = calls.get(call_id) ?? new Map<string | undefined, number>();
      calls.set(call_id, byTurn);
      byTurn.set(undefined, Math.max(byTurn.get(undefined) ?? -1, index));
      byTurn.set(turn, Math.max(byTurn.get(turn) ?? -1, index));
    }
  }
  return normalized;
}

function canMergeAdjacentProgress(previous: UIMessage | undefined, incoming: UIMessage) {
  if (previous?.kind !== "trace" || (previous.turnId && incoming.turnId && previous.turnId !== incoming.turnId)) return false;
  if (previous.activitySegmentId && previous.activitySegmentId === incoming.activitySegmentId) return true;
  if (!previous.toolEvents?.some(event => event.phase === "start")) return false;
  if (!incoming.toolEvents?.some(event => event.phase === "end" || event.phase === "error")) return false;
  const known = new Set(traceLines(previous).map(canonicalToolTrace));
  return traceLines(incoming).some(trace => known.has(canonicalToolTrace(trace)));
}

function mergeTraceMessages(previous: UIMessage, incoming: UIMessage): UIMessage {
  const before = traceLines(previous);
  const next = traceLines(incoming);
  const { traces, toolEvents } = incoming.toolEvents?.length
    ? mergeToolProgress(before, previous.toolEvents, next, incoming.toolEvents)
    : { ...mergeUniqueToolTraceLines(before, next), toolEvents: previous.toolEvents };
  const fileEdits = [...(previous.fileEdits ?? []), ...(incoming.fileEdits ?? [])];
  const seen = new Set<string>();
  const media = [...(previous.media ?? []), ...(incoming.media ?? [])].filter(item => {
    const key = `${item.kind}:${item.url ?? ""}:${item.name ?? ""}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  return {
    ...previous,
    content: traces.at(-1) ?? incoming.content ?? previous.content,
    traces,
    toolEvents: toolEvents?.length ? toolEvents : undefined,
    fileEdits: fileEdits.length ? fileEdits : undefined,
    media: media.length ? media : undefined,
    isStreaming: incoming.isStreaming,
    turnPhase: incoming.turnPhase ?? previous.turnPhase,
    turnSeq: incoming.turnSeq ?? previous.turnSeq,
  };
}
