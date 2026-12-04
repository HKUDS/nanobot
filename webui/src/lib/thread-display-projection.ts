import { projectActivityTimeline, type TurnUnit } from "@/lib/activity-timeline";
import { parseTriggerCommandResult } from "@/lib/command-result";
import { withoutSubagentCreateActivity } from "@/lib/subagent-create-activity";
import { isSystemCommandTurnId } from "@/lib/nanobot-client";
import { scrubSubagentUiMessages } from "@/lib/subagent-channel-display";
import type { UIMessage } from "@/lib/types";

interface PreparedMessage {
  message: UIMessage;
  hidden: boolean;
}

const preparedMessages = new WeakMap<UIMessage, PreparedMessage>();
const completionMessages = new WeakMap<UIMessage, { completedAt: number; message: UIMessage }>();

function prepareMessage(original: UIMessage): PreparedMessage {
  const cached = preparedMessages.get(original);
  if (cached) return cached;
  const message = scrubSubagentUiMessages([original])[0];
  const prepared = {
    message,
    hidden: isSystemCommandTurnId(message.turnId)
      || (message.role === "assistant" && parseTriggerCommandResult(message.commandResult) !== null),
  };
  preparedMessages.set(original, prepared);
  return prepared;
}

export function projectWebuiThreadMessages(messages: UIMessage[]): UIMessage[] {
  const visible: UIMessage[] = [];
  const starts = new Map<string, number>();
  let latestStart: number | undefined;
  for (const original of messages) {
    const prepared = prepareMessage(original);
    let message = prepared.message;
    if (prepared.hidden) continue;
    if (message.role === "user" && Number.isFinite(message.createdAt)) {
      latestStart = message.createdAt;
      if (message.turnId) starts.set(message.turnId, message.createdAt);
    }
    // Replay latency starts at the user prompt, not the first assistant output.
    if (message.role === "assistant" && message.kind !== "trace"
      && message.completedAt === undefined && message.latencyMs !== undefined
      && Number.isFinite(message.latencyMs) && message.latencyMs >= 0) {
      const start = message.turnId ? starts.get(message.turnId) : message.source ? undefined : latestStart;
      if (start !== undefined) {
        const completedAt = start + message.latencyMs;
        const cached = completionMessages.get(message);
        if (cached?.completedAt === completedAt) message = cached.message;
        else {
          const completed = { ...message, completedAt };
          completionMessages.set(message, { completedAt, message: completed });
          message = completed;
        }
      }
    }
    visible.push(message);
  }
  return visible;
}

const filteredActivityUnits = new WeakMap<
  Extract<TurnUnit, { type: "activity" }>,
  Extract<TurnUnit, { type: "activity" }>
>();
const filteredUnitLists = new WeakMap<TurnUnit[], TurnUnit[]>();

function filterActivityUnit(
  unit: Extract<TurnUnit, { type: "activity" }>,
): Extract<TurnUnit, { type: "activity" }> {
  const cached = filteredActivityUnits.get(unit);
  if (cached) return cached;
  let changed = false;
  const nextMessages: UIMessage[] = [];
  for (const message of unit.messages) {
    const visible = withoutSubagentCreateActivity(message);
    if (!visible) {
      changed = true;
      continue;
    }
    if (visible !== message) changed = true;
    nextMessages.push(visible);
  }
  const result = changed ? { ...unit, messages: nextMessages } : unit;
  filteredActivityUnits.set(unit, result);
  return result;
}

/** Keep empty activity units as source anchors, but remove their redundant task content. */
export function filterThreadDisplayUnits(units: TurnUnit[]): TurnUnit[] {
  const cached = filteredUnitLists.get(units);
  if (cached) return cached;
  let changed = false;
  const result = units.map((unit) => {
    if (unit.type !== "activity") return unit;
    const filtered = filterActivityUnit(unit);
    if (filtered !== unit) changed = true;
    return filtered;
  });
  const finalUnits = changed ? result : units;
  filteredUnitLists.set(units, finalUnits);
  return finalUnits;
}

/** Compare history admission, not replay identities, completion times or usage telemetry. */
export function historyContentSnapshot(messages: UIMessage[], forkBoundaryMessageCount: number | null) {
  return { forkBoundary: forkBoundaryMessageCount !== null && forkBoundaryMessageCount > 0,
    messages: filterThreadDisplayUnits(projectActivityTimeline(projectWebuiThreadMessages(messages)))
    .flatMap((unit) => unit.type === "message" ? [unit.message] : unit.messages)
    .map(({ role, kind, renderAs, sideChannel, activityKind, content, reasoning, images, media, traces,
      toolEvents, fileEdits, traceDetail, compaction, cliApps, mcpPresets, sessionMentions, sessionMessage }) =>
      ({ role, kind, renderAs, sideChannel, activityKind, content, reasoning, images, media, traces,
        toolEvents, fileEdits, traceDetail, compaction, cliApps, mcpPresets, sessionMentions, sessionMessage })) };
}

// Display payloads are JSON values. Shared tool results and media need no byte-by-byte serialization.
function sameContentValue(left: unknown, right: unknown): boolean {
  if (left === right) return true;
  if (left === null || right === null || typeof left !== "object" || typeof right !== "object") return false;
  if (Array.isArray(left)) {
    return Array.isArray(right) && left.length === right.length
      && left.every((value, index) => sameContentValue(value, right[index]));
  }
  if (Array.isArray(right)) return false;
  const previous = left as Record<string, unknown>;
  const next = right as Record<string, unknown>;
  const keys = Object.keys(previous).filter((key) => previous[key] !== undefined);
  return keys.length === Object.keys(next).filter((key) => next[key] !== undefined).length
    && keys.every((key) => Object.hasOwn(next, key) && sameContentValue(previous[key], next[key]));
}

export function sameHistoryContent(
  previous: ReturnType<typeof historyContentSnapshot>,
  next: ReturnType<typeof historyContentSnapshot>,
): boolean {
  return previous.forkBoundary === next.forkBoundary
    && previous.messages.length === next.messages.length
    && previous.messages.every((message, index) => sameContentValue(message, next.messages[index]));
}
