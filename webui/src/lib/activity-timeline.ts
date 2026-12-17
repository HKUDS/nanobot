import type { UIMessage } from "@/lib/types";

/** A turn is projected into ordered answer messages and collapsible activity
 * runs. Folding changes presentation only; it never changes semantic order. */
export type TurnUnit =
  | {
      type: "activity";
      messages: UIMessage[];
      /** Number of raw UI messages represented by this display unit. */
      sourceMessageCount: number;
      turnLatencyMs?: number;
      startedAtMs?: number;
    }
  | {
      type: "message";
      message: UIMessage;
      /** Projected message ids sharing this bubble when answer slices were folded. */
      answerIds?: string[];
      /** Number of raw UI messages represented by this display unit. */
      sourceMessageCount: number;
    };

export function isReasoningOnlyAssistant(message: UIMessage): boolean {
  if (message.role !== "assistant" || message.kind === "trace") return false;
  if (
    message.activityKind === "model"
    || message.content.trim().length > 0
    || !!message.media?.length
    || !!message.images?.length
  ) return false;
  return !!(message.reasoning?.trim() || message.reasoningStreaming);
}

function isAgentActivityMember(message: UIMessage): boolean {
  return isReasoningOnlyAssistant(message) || message.kind === "trace" || message.activityKind === "model";
}

/** Empty transport rows do not split an activity run at the history window boundary. */
export function isActivityWindowMember(message: UIMessage): boolean {
  return isAgentActivityMember(message) || isDisplayNoop(message);
}

/** Count transport rows before the first displayable row in a history window. */
export function leadingDisplayNoopCount(messages: UIMessage[]): number {
  const first = messages.findIndex((message) => !isDisplayNoop(message));
  return first < 0 ? messages.length : first;
}

function isPendingActivityMember(message: UIMessage): boolean {
  // An empty streamed answer can still indicate an unfinished turn on replay,
  // without representing a reasoning step in the visible timeline.
  return isAgentActivityMember(message) || (!!message.isStreaming && isDisplayNoop(message));
}

export function hasPendingAgentActivity(messages: UIMessage[]): boolean {
  const last = messages.at(-1);
  if (!last || !isPendingActivityMember(last)) return false;
  if (last.isStreaming || last.reasoningStreaming) return true;

  const lastTurnId = last.turnId;
  const previous = messages.at(-2);
  // A trace without a visible answer is an unfinished turn on replay. Once a
  // final assistant answer exists after it, the activity is simply history.
  return !previous
    || previous.role !== "assistant"
    || isPendingActivityMember(previous)
    || previous.turnId !== lastTurnId;
}

interface TimelineCacheEntry {
  messages: UIMessage[];
  units: TurnUnit[];
  userBoundaries: Array<{ msgIndex: number; unitIndex: number }>;
}

const TIMELINE_CACHE_LIMIT = 4;
const timelineCache: TimelineCacheEntry[] = [];
const singleAnswerCache = new WeakMap<UIMessage, UIMessage>();

/** Project gateway rows without changing their causal order.
 *
 * Messages use their first contributing sequence (legacy rows use ``turnSeq``)
 * when every row provides one, and stable arrival order otherwise. Only contiguous rows of the same
 * display class are combined: activity rows share a collapsible surface, and
 * adjacent answer slices share an answer bubble. A visible answer is always a
 * hard boundary between activity surfaces; empty transport frames have no
 * display semantics and therefore create no boundary, even during streaming.
 */
export function normalizeActivityTimeline(
  messages: UIMessage[],
): TurnUnit[] {
  let bestEntry: TimelineCacheEntry | null = null;
  let bestMatchLen = 0;

  for (let c = timelineCache.length - 1; c >= 0; c -= 1) {
    const entry = timelineCache[c];
    if (entry.messages === messages) return entry.units;
    const limit = Math.min(entry.messages.length, messages.length);
    if (limit === 0 || entry.messages[0] !== messages[0]) continue;
    let matched = 1;
    while (matched < limit && entry.messages[matched] === messages[matched]) {
      matched += 1;
    }
    if (matched === messages.length && messages.length === entry.messages.length) {
      return entry.units;
    }
    if (matched > bestMatchLen) {
      bestMatchLen = matched;
      bestEntry = entry;
    }
  }

  let startMsgIndex = 0;
  let units: TurnUnit[] = [];
  let userBoundaries: Array<{ msgIndex: number; unitIndex: number }> = [];

  if (bestEntry && bestMatchLen > 0) {
    const boundaries = bestEntry.userBoundaries;
    let chosenIdx = -1;
    for (let b = boundaries.length - 1; b >= 0; b -= 1) {
      if (boundaries[b].msgIndex <= bestMatchLen) {
        chosenIdx = b;
        break;
      }
    }
    if (chosenIdx >= 0) {
      const boundary = boundaries[chosenIdx];
      startMsgIndex = boundary.msgIndex;
      units = bestEntry.units.slice(0, boundary.unitIndex);
      userBoundaries = boundaries.slice(0, chosenIdx);
    }
  }

  let turnMessages: UIMessage[] = [];
  let activeTurnId: string | undefined;
  let activeTurnStartedAtMs: number | undefined;
  let leadingNoopSourceMessageCount = 0;

  const flushTurn = () => {
    if (!turnMessages.length) {
      activeTurnId = undefined;
      activeTurnStartedAtMs = undefined;
      return;
    }

    const projected = projectOrderedTurn(
      orderMessagesByTurnSeq(turnMessages),
      activeTurnStartedAtMs,
    );
    if (projected.length) {
      projected[0].sourceMessageCount += leadingNoopSourceMessageCount;
      leadingNoopSourceMessageCount = 0;
      const previous = units.at(-1);
      if (previous?.type === "activity" && projected[0].type === "activity") {
        // Merge directly adjacent activity runs across turn boundaries (e.g.
        // interrupted + continued turns without an intermediate prompt/reply)
        // so the UI never stacks two adjacent activity shells.
        units[units.length - 1] = {
          type: "activity",
          messages: [...previous.messages, ...projected[0].messages],
          sourceMessageCount: previous.sourceMessageCount + projected[0].sourceMessageCount,
          startedAtMs: previous.startedAtMs ?? projected[0].startedAtMs,
          turnLatencyMs: projected[0].turnLatencyMs ?? previous.turnLatencyMs,
        };
        units.push(...projected.slice(1));
      } else {
        units.push(...projected);
      }
    } else if (units.length) {
      // A turn containing only transport placeholders has no display surface.
      // Keep its source count on the preceding prompt so
      // persisted fork-boundary offsets still map to a visible unit.
      const lastIndex = units.length - 1;
      const last = units[lastIndex];
      units[lastIndex] = {
        ...last,
        sourceMessageCount: last.sourceMessageCount + turnMessages.length,
      };
    } else {
      leadingNoopSourceMessageCount += turnMessages.length;
    }

    turnMessages = [];
    activeTurnId = undefined;
    activeTurnStartedAtMs = undefined;
  };

  for (let index = startMsgIndex; index < messages.length; index += 1) {
    const message = messages[index];
    if (message.role === "user") {
      flushTurn();
      if (leadingNoopSourceMessageCount === 0) {
        userBoundaries.push({ msgIndex: index, unitIndex: units.length });
      }
      units.push({ type: "message", message, sourceMessageCount: 1 + leadingNoopSourceMessageCount });
      leadingNoopSourceMessageCount = 0;
      activeTurnId = message.turnId;
      activeTurnStartedAtMs = validCreatedAtMs(message.createdAt);
      continue;
    }
    if (message.turnId && activeTurnId && message.turnId !== activeTurnId) flushTurn();
    if (message.turnId) activeTurnId = message.turnId;
    turnMessages.push(message);
  }

  flushTurn();

  const snapshot: TimelineCacheEntry = {
    messages: messages.slice(),
    units,
    userBoundaries,
  };
  if (bestEntry) {
    const idx = timelineCache.indexOf(bestEntry);
    if (idx >= 0) timelineCache.splice(idx, 1);
  } else if (timelineCache.length >= TIMELINE_CACHE_LIMIT) {
    timelineCache.shift();
  }
  timelineCache.push(snapshot);

  return units;
}

export function projectActivityTimeline(
  messages: UIMessage[],
): TurnUnit[] {
  return normalizeActivityTimeline(messages);
}

function projectOrderedTurn(
  messages: UIMessage[],
  startedAtMs?: number,
): TurnUnit[] {
  const units: TurnUnit[] = [];
  let activity: UIMessage[] = [];
  let activitySourceMessageCount = 0;
  let answers: UIMessage[] = [];
  let answerSourceMessageCount = 0;
  let leadingNoopSourceMessageCount = 0;

  const flushActivity = () => {
    if (!activity.length) return;
    units.push({
      type: "activity",
      messages: activity,
      sourceMessageCount: activitySourceMessageCount,
      startedAtMs,
    });
    activity = [];
    activitySourceMessageCount = 0;
  };

  const flushAnswers = () => {
    if (!answers.length) return;
    units.push({
      type: "message",
      message: mergeAssistantAnswers(answers),
      ...(answers.length > 1 && { answerIds: answers.map((answer) => answer.id) }),
      sourceMessageCount: answerSourceMessageCount,
    });
    answers = [];
    answerSourceMessageCount = 0;
  };

  const claimLeadingNoops = () => {
    const count = leadingNoopSourceMessageCount;
    leadingNoopSourceMessageCount = 0;
    return count;
  };

  const appendActivity = (message: UIMessage, sourceMessageCount: number) => {
    flushAnswers();
    activity.push(message);
    activitySourceMessageCount += sourceMessageCount + claimLeadingNoops();
  };

  const absorbDisplayNoop = () => {
    if (activity.length) {
      activitySourceMessageCount += 1;
    } else if (answers.length) {
      answerSourceMessageCount += 1;
    } else if (units.length) {
      const lastIndex = units.length - 1;
      units[lastIndex] = { ...units[lastIndex], sourceMessageCount: units[lastIndex].sourceMessageCount + 1 };
    } else {
      leadingNoopSourceMessageCount += 1;
    }
  };

  for (const message of anchorTurnFileEdits(messages)) {
    if (!message) {
      absorbDisplayNoop();
      continue;
    }
    if (message.kind === "compaction" || message.kind === "turn_stopped" || message.renderAs === "text" || message.sideChannel) {
      flushActivity();
      flushAnswers();
      units.push({
        type: "message",
        message,
        sourceMessageCount: 1 + claimLeadingNoops(),
      });
      continue;
    }
    if (isDisplayNoop(message)) {
      absorbDisplayNoop();
      continue;
    }
    if (isAgentActivityMember(message)) {
      appendActivity(message, 1);
      continue;
    }
    if (isAssistantAnswer(message)) {
      if (message.reasoning?.trim() || message.reasoningStreaming) {
        // This raw message contributes one answer source plus a synthetic
        // reasoning row, so count it only on the answer unit.
        appendActivity(reasoningOnlyMessageFromAnswer(message), 0);
      }
      flushActivity();
      answerSourceMessageCount += claimLeadingNoops();
      answers.push(stripInlineReasoning(message));
      answerSourceMessageCount += 1;
      continue;
    }
    appendActivity(message, 1);
  }

  flushActivity();
  flushAnswers();

  let lastActivityIndex = -1;
  for (let index = units.length - 1; index >= 0; index -= 1) {
    if (units[index].type !== "activity") continue;
    lastActivityIndex = index;
    break;
  }
  if (lastActivityIndex >= 0) {
    const lastActivity = units[lastActivityIndex];
    if (lastActivity.type === "activity") {
      const turnLatencyMs = activityTurnLatencyMs(lastActivity.messages, messages);
      if (turnLatencyMs !== undefined) {
        units[lastActivityIndex] = { ...lastActivity, turnLatencyMs };
      }
    }
  }
  return units;
}

/** File rows span activity surfaces; answers, non-file traces and source counts
 * stay in sequence. Never mutate cached transcript messages or their arrays. */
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

/** A transport placeholder carries ordering/accounting metadata but no
 * user-visible semantics, so it cannot define a display boundary. */
function isDisplayNoop(message: UIMessage): boolean {
  return (
    message.role === "assistant"
    && message.kind !== "trace"
    && message.kind !== "compaction"
    && message.renderAs !== "text"
    && message.activityKind !== "model"
    && !message.reasoningStreaming
    && message.content.trim().length === 0
    && !message.reasoning?.trim()
    && !message.media?.length
    && !message.images?.length
    && !message.traces?.some((line) => line.trim().length > 0)
    && !message.toolEvents?.length
    && !message.fileEdits?.length
    && !message.sessionMessage
  );
}

function isAssistantAnswer(message: UIMessage): boolean {
  if (message.role !== "assistant" || message.kind === "trace" || message.activityKind === "model") {
    return false;
  }
  if (message.turnPhase === "reasoning" || message.turnPhase === "activity") return false;
  return (
    message.turnPhase === "answer"
    || message.content.trim().length > 0
    || !!message.media?.length
    || !!message.images?.length
  );
}

function orderMessagesByTurnSeq(messages: UIMessage[]): UIMessage[] {
  if (messages.length < 2 || !messages.every((message) => Number.isFinite(message.projectionStartSeq ?? message.turnSeq))) {
    return messages;
  }
  return messages
    .map((message, index) => ({ message, index }))
    .sort((left, right) => (
      (left.message.projectionStartSeq ?? left.message.turnSeq!) - (right.message.projectionStartSeq ?? right.message.turnSeq!)
    ) || (left.index - right.index))
    .map(({ message }) => message);
}

export function isAnswerClosed(message: UIMessage): boolean {
  return !message.isStreaming || message.answerClosed === true;
}

function mergeAssistantAnswers(answers: UIMessage[]): UIMessage {
  if (answers.length === 1) {
    const only = answers[0];
    const cached = singleAnswerCache.get(only);
    if (cached) return cached;
    const trimmedContent = only.content.trim();
    const isStreaming = Boolean(only.isStreaming);
    const hasEmptyMedia = only.media !== undefined && only.media.length === 0;
    const hasEmptyImages = only.images !== undefined && only.images.length === 0;
    if (
      only.content === trimmedContent
      && only.isStreaming === isStreaming
      && !hasEmptyMedia
      && !hasEmptyImages
    ) {
      singleAnswerCache.set(only, only);
      return only;
    }
    const merged: UIMessage = {
      ...only,
      content: trimmedContent,
      isStreaming,
    };
    if (hasEmptyMedia) delete merged.media;
    if (hasEmptyImages) delete merged.images;
    singleAnswerCache.set(only, merged);
    return merged;
  }
  const first = answers[0];
  const last = answers.at(-1)!;
  const media = answers.flatMap((message) => message.media ?? []);
  const images = answers.flatMap((message) => message.images ?? []);
  const merged: UIMessage = {
    ...first,
    ...last,
    id: first.id,
    content: answers.map((message) => message.content.trim()).filter(Boolean).join("\n\n"),
    createdAt: first.createdAt,
    isStreaming: answers.some((message) => message.isStreaming),
    answerClosed: answers.every(isAnswerClosed),
  };
  if (media.length) merged.media = media;
  else delete merged.media;
  if (images.length) merged.images = images;
  else delete merged.images;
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
  if (message.reasoning === undefined && message.reasoningStreaming === undefined) {
    return message;
  }
  const next = { ...message };
  delete next.reasoning;
  delete next.reasoningStreaming;
  return next;
}

function validCreatedAtMs(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function activityTurnLatencyMs(activityMessages: UIMessage[], allMessages: UIMessage[]): number | undefined {
  for (let index = allMessages.length - 1; index >= 0; index -= 1) {
    const latency = allMessages[index].latencyMs;
    if (isValidLatency(latency)) return latency;
  }
  for (let index = activityMessages.length - 1; index >= 0; index -= 1) {
    const latency = activityMessages[index].latencyMs;
    if (isValidLatency(latency)) return latency;
  }
  return undefined;
}

function isValidLatency(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}
