import type { UIMessage } from "@/lib/types";

export type TurnUnit =
  | {
      type: "activity";
      messages: UIMessage[];
      sourceMessageCount: number;
      turnLatencyMs?: number;
      startedAtMs?: number;
    }
  | {
      type: "message";
      message: UIMessage;
      answerIds?: string[];
      sourceMessageCount: number;
    };

function isAssistantBody(row: UIMessage): boolean {
  return row.role === "assistant" && row.kind !== "trace" && row.activityKind !== "model";
}

function hasBody(row: UIMessage): boolean {
  return !!(row.content.trim() || row.media?.length || row.images?.length);
}

function hasReasoning(row: UIMessage): boolean {
  return !!(row.reasoningStreaming || row.reasoning?.trim());
}

export function isReasoningOnlyAssistant(row: UIMessage): boolean {
  return isAssistantBody(row) && !hasBody(row) && hasReasoning(row);
}

function isDisplayNoop(row: UIMessage): boolean {
  return isAssistantBody(row) && row.kind !== "compaction" && row.renderAs !== "text"
    && !hasReasoning(row) && !hasBody(row) && !row.traces?.some((line) => line.trim())
    && !row.toolEvents?.length && !row.fileEdits?.length && !row.sessionMessage;
}

function isAgentActivityMember(row: UIMessage): boolean {
  return row.kind === "trace" || row.activityKind === "model" || isReasoningOnlyAssistant(row);
}

export function isActivityWindowMember(row: UIMessage): boolean {
  return isAgentActivityMember(row) || isDisplayNoop(row);
}

export function leadingDisplayNoopCount(messages: UIMessage[]): number {
  const first = messages.findIndex((row) => !isDisplayNoop(row));
  return first < 0 ? messages.length : first;
}

function isPendingActivityMember(row: UIMessage): boolean {
  return isAgentActivityMember(row) || (!!row.isStreaming && isDisplayNoop(row));
}

export function hasPendingAgentActivity(messages: UIMessage[]): boolean {
  const last = messages.at(-1);
  if (!last || !isPendingActivityMember(last)) return false;
  const previous = messages.at(-2);
  return !!(last.isStreaming || last.reasoningStreaming) || previous?.role !== "assistant"
    || isPendingActivityMember(previous) || previous.turnId !== last.turnId;
}

interface TimelineCacheEntry {
  messages: UIMessage[];
  units: TurnUnit[];
  userBoundaries: Array<{ msgIndex: number; unitIndex: number }>;
}

const TIMELINE_CACHE_LIMIT = 4;
const timelineCache: TimelineCacheEntry[] = [];
const singleAnswerCache = new WeakMap<UIMessage, UIMessage>();

export function normalizeActivityTimeline(messages: UIMessage[]): TurnUnit[] {
  let best: TimelineCacheEntry | undefined;
  let prefix = 0;
  for (let i = timelineCache.length - 1; i >= 0; i--) {
    const entry = timelineCache[i];
    if (entry.messages === messages) return entry.units;
    const limit = Math.min(entry.messages.length, messages.length);
    if (!limit) continue;
    let matched = 0;
    while (matched < limit && entry.messages[matched] === messages[matched]) matched++;
    if (matched === messages.length && matched === entry.messages.length) return entry.units;
    if (matched > prefix) {
      prefix = matched;
      best = entry;
    }
  }

  // Only a user boundary is independent of how the next turn groups its rows.
  const boundaries = best?.userBoundaries ?? [];
  let resume = boundaries.length - 1;
  while (resume >= 0 && boundaries[resume].msgIndex > prefix) resume--;
  const boundary = boundaries[resume];
  const units = boundary && best ? best.units.slice(0, boundary.unitIndex) : [];
  const userBoundaries = boundaries.slice(0, Math.max(0, resume));
  let turn: UIMessage[] = [];
  let turnId: string | undefined;
  let startedAtMs: number | undefined;
  let leading = 0;

  const flushTurn = () => {
    if (turn.length) leading = appendTurn(units, turn, leading, startedAtMs);
    turn = [];
    turnId = undefined;
    startedAtMs = undefined;
  };
  for (let index = boundary?.msgIndex ?? 0; index < messages.length; index++) {
    const message = messages[index];
    if (message.role === "user" || (message.turnId && turnId && message.turnId !== turnId)) flushTurn();
    if (message.role === "user") {
      if (!leading) userBoundaries.push({ msgIndex: index, unitIndex: units.length });
      units.push({ type: "message", message, sourceMessageCount: 1 + leading });
      leading = 0;
      startedAtMs = Number.isFinite(message.createdAt) ? message.createdAt : undefined;
      turnId = message.turnId;
    } else {
      if (message.turnId) turnId = message.turnId;
      turn.push(message);
    }
  }
  flushTurn();
  if (best) timelineCache.splice(timelineCache.indexOf(best), 1);
  else if (timelineCache.length >= TIMELINE_CACHE_LIMIT) timelineCache.shift();
  timelineCache.push({ messages: messages.slice(), units, userBoundaries });
  return units;
}

export function projectActivityTimeline(messages: UIMessage[]): TurnUnit[] {
  return normalizeActivityTimeline(messages);
}

function position(row: UIMessage): number | undefined {
  return row.projectionStartSeq ?? row.turnSeq;
}

function appendTurn(units: TurnUnit[], turn: UIMessage[], leading: number, startedAtMs?: number): number {
  // The turn buffer is private and sort is stable, including equal positions.
  if (turn.length > 1 && turn.every((row) => Number.isFinite(position(row)))) {
    turn.sort((a, b) => position(a)! - position(b)!);
  }
  const start = units.length;
  let lastActivity = -1;
  let kind: "activity" | "answer" | undefined;
  let group: UIMessage[] = [];
  let count = leading;
  const flush = () => {
    if (!kind) return;
    if (kind === "activity") {
      const previous = units.at(-1);
      if (previous?.type === "activity") {
        // A turn change without an intervening user can join two activities.
        units[units.length - 1] = {
          type: "activity", messages: [...previous.messages, ...group],
          sourceMessageCount: previous.sourceMessageCount + count,
          startedAtMs: previous.startedAtMs ?? startedAtMs, turnLatencyMs: previous.turnLatencyMs,
        };
      } else units.push({ type: "activity", messages: group, sourceMessageCount: count, startedAtMs });
      lastActivity = units.length - 1;
    } else {
      units.push({ type: "message", message: mergeAssistantAnswers(group), sourceMessageCount: count,
        ...(group.length > 1 && { answerIds: group.map((row) => row.id) }) });
    }
    kind = undefined;
    group = [];
    count = 0;
  };
  const append = (next: "activity" | "answer", row: UIMessage, weight = 1) => {
    if (kind !== next) flush();
    kind = next;
    group.push(row);
    count += weight;
  };

  for (const row of anchorTurnFileEdits(turn)) {
    if (row && (row.kind === "compaction" || row.kind === "turn_stopped" || row.renderAs === "text" || row.sideChannel)) {
      flush();
      units.push({ type: "message", message: row, sourceMessageCount: count + 1 });
      count = 0;
    } else if (!row || isDisplayNoop(row)) {
      if (!kind && units.length > start) units[units.length - 1].sourceMessageCount++;
      else count++;
    } else if (isAssistantBody(row) && row.turnPhase !== "reasoning" && row.turnPhase !== "activity"
      && (hasBody(row) || (row.turnPhase === "answer" && !hasReasoning(row)))) {
      if (hasReasoning(row)) append("activity", reasoningOnlyMessageFromAnswer(row), 0);
      append("answer", stripInlineReasoning(row));
    } else append("activity", row);
  }
  flush();
  const activity = units[lastActivity];
  if (activity?.type === "activity") {
    // Synthetic reasoning rows inherit their source latency. Include hidden edits too.
    for (let i = turn.length - 1; i >= 0; i--) {
      const latency = turn[i].latencyMs;
      if (latency !== undefined && Number.isFinite(latency) && latency >= 0) {
        activity.turnLatencyMs = latency;
        break;
      }
    }
  }
  if (count && units.length) {
    const last = units[units.length - 1];
    units[units.length - 1] = { ...last, sourceMessageCount: last.sourceMessageCount + count };
    return 0;
  }
  return count;
}

function anchorTurnFileEdits(messages: UIMessage[]): (UIMessage | null)[] {
  const anchors = new Map<string, number>();
  const editsByIndex = new Map<number, NonNullable<UIMessage["fileEdits"]>>();
  const changed = new Set<number>();
  for (const [index, message] of messages.entries()) {
    if (message.kind !== "trace" || !message.fileEdits?.length) continue;
    editsByIndex.set(index, []);
    for (const edit of message.fileEdits) {
      const path = edit.absolute_path || edit.path;
      const anchor = anchors.get(path) ?? index;
      if (path) anchors.set(path, anchor);
      editsByIndex.get(anchor)!.push(edit);
      if (anchor !== index) { changed.add(anchor); changed.add(index); }
    }
  }
  if (!changed.size) return messages;
  return messages.map((message, index) => {
    if (!changed.has(index)) return message;
    const fileEdits = editsByIndex.get(index)!;
    if (fileEdits.length || message.content || message.traces?.length || message.toolEvents?.length || message.media?.length) {
      return { ...message, fileEdits };
    }
    return null;
  });
}

export function isAnswerClosed(message: UIMessage): boolean {
  return !message.isStreaming || message.answerClosed === true;
}

export function singleAnswer(row: UIMessage): UIMessage {
  const cached = singleAnswerCache.get(row);
  if (cached) return cached;
  const content = row.content.trim();
  const isStreaming = !!row.isStreaming;
  let answer = row;
  if (content !== row.content || isStreaming !== row.isStreaming || row.media?.length === 0 || row.images?.length === 0) {
    answer = { ...row, content, isStreaming };
    if (row.media?.length === 0) delete answer.media;
    if (row.images?.length === 0) delete answer.images;
  }
  answer = stripInlineReasoning(answer);
  singleAnswerCache.set(row, answer);
  return answer;
}

function mergeAssistantAnswers(answers: UIMessage[]): UIMessage {
  const first = answers[0];
  if (answers.length === 1) return singleAnswer(first);
  const merged: UIMessage = {
    ...first,
    ...answers.at(-1),
    id: first.id,
    content: answers.map((row) => row.content.trim()).filter(Boolean).join("\n\n"),
    createdAt: first.createdAt,
    isStreaming: answers.some((row) => row.isStreaming),
    answerClosed: answers.every(isAnswerClosed),
    media: answers.flatMap((row) => row.media ?? []),
    images: answers.flatMap((row) => row.images ?? []),
  };
  if (!merged.media?.length) delete merged.media;
  if (!merged.images?.length) delete merged.images;
  return merged;
}

function reasoningOnlyMessageFromAnswer(message: UIMessage): UIMessage {
  return {
    id: `${message.id}-reasoning`,
    role: "assistant",
    content: "",
    createdAt: message.createdAt,
    reasoning: message.reasoning,
    reasoningStreaming: message.reasoningStreaming,
    isStreaming: message.reasoningStreaming,
    activitySegmentId: message.activitySegmentId,
    latencyMs: message.latencyMs,
    turnId: message.turnId,
    turnPhase: "reasoning",
    turnSeq: message.turnSeq,
    projectionStartSeq: message.projectionStartSeq,
  };
}

function stripInlineReasoning(message: UIMessage): UIMessage {
  if (message.reasoning === undefined && message.reasoningStreaming === undefined) return message;
  const next = { ...message };
  delete next.reasoning;
  delete next.reasoningStreaming;
  return next;
}
