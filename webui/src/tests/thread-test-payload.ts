import type {
  ThreadProjectionEvent,
  UIMessage,
  WebuiThreadPersistedPayload,
} from "@/lib/types";

// UI-focused tests can describe their expected rows compactly here, but this
// builder always feeds the application the canonical event protocol. The HTTP
// boundary separately verifies that message-projected payloads are rejected.
type MessageFixturePayload = Omit<
  Partial<WebuiThreadPersistedPayload>,
  "events" | "projection"
> & {
  schemaVersion: number;
  messages: UIMessage[];
  fork_boundary_message_count?: number;
};

function eventBase(message: UIMessage, suffix = "") {
  return {
    chat_id: "test-history",
    projection_id: `${message.id}${suffix}`,
    created_at_ms: message.createdAt,
    ...(message.turnId ? { turn_id: message.turnId } : {}),
    ...(message.turnPhase ? { turn_phase: message.turnPhase } : {}),
    ...(message.turnSeq !== undefined ? { turn_seq: message.turnSeq } : {}),
  };
}

function completionEvent(message: UIMessage): ThreadProjectionEvent | null {
  if (
    message.latencyMs === undefined
    && message.usage === undefined
    && message.roundUsages === undefined
    && message.contextWindowTokens === undefined
  ) return null;
  return {
    event: "turn_end",
    ...eventBase(message, ":complete"),
    ...(message.latencyMs !== undefined ? { latency_ms: message.latencyMs } : {}),
    ...(message.usage ? { usage: message.usage } : {}),
    ...(message.roundUsages ? { round_usages: message.roundUsages } : {}),
    ...(message.contextWindowTokens !== undefined
      ? { context_window_tokens: message.contextWindowTokens }
      : {}),
  };
}

function messageEvents(message: UIMessage): ThreadProjectionEvent[] {
  const base = eventBase(message);
  if (message.role === "user") {
    return [{
      event: "user_message",
      ...base,
      text: message.content,
      starts_turn: true,
      ...(message.media?.length ? { media_urls: message.media } : {}),
      ...(message.cliApps?.length ? { cli_apps: message.cliApps } : {}),
      ...(message.mcpPresets?.length ? { mcp_presets: message.mcpPresets } : {}),
      ...(message.sessionMentions?.length
        ? { session_mentions: message.sessionMentions }
        : {}),
    }];
  }
  if (message.kind === "compaction" && message.compaction) {
    return [{
      event: "context_compaction",
      reason: message.compaction.reason,
      ...base,
      compaction_id: message.compaction.id,
      phase: message.compaction.phase,
    }];
  }
  if (message.kind === "trace" || message.role === "tool") {
    const events: ThreadProjectionEvent[] = [];
    const traces = message.traceDetail
      ? [message.content]
      : message.traces?.length
        ? message.traces
        : message.content
          ? [message.content]
          : [];
    traces.forEach((text, index) => {
      events.push({
        event: "message",
        ...eventBase(message, traces.length === 1 ? "" : `:trace:${index}`),
        text,
        kind: "progress",
        ...(index === traces.length - 1 && message.toolEvents?.length
          ? { tool_events: message.toolEvents }
          : {}),
        ...(index === 0 && message.traceDetail
          ? { trace_detail: message.traceDetail }
          : {}),
      });
    });
    if (message.fileEdits?.length) {
      events.push({
        event: "file_edit",
        ...eventBase(message, ":files"),
        edits: message.fileEdits,
      });
    }
    return events;
  }

  const events: ThreadProjectionEvent[] = [];
  if (message.reasoning) {
    events.push({
      event: "reasoning_delta",
      ...eventBase(message, ":reasoning"),
      text: message.reasoning,
    });
    events.push({
      event: "reasoning_end",
      ...eventBase(message, ":reasoning-end"),
    });
  }
  const media = message.media?.map((attachment) => {
    if (attachment.url === undefined) {
      throw new Error("Assistant history media fixtures require a resolved URL");
    }
    return { ...attachment, url: attachment.url };
  });
  events.push({
    event: "message",
    ...base,
    text: message.content,
    ...(media?.length ? { media_urls: media } : {}),
    ...(message.latencyMs !== undefined ? { latency_ms: message.latencyMs } : {}),
  });
  const completion = completionEvent(message);
  if (completion) events.push(completion);
  return events;
}

export function canonicalThreadPayload(
  payload: WebuiThreadPersistedPayload | MessageFixturePayload,
): WebuiThreadPersistedPayload;
export function canonicalThreadPayload(
  payload: WebuiThreadPersistedPayload | MessageFixturePayload | null,
): WebuiThreadPersistedPayload | null;
export function canonicalThreadPayload(
  payload: WebuiThreadPersistedPayload | MessageFixturePayload | null,
): WebuiThreadPersistedPayload | null {
  if (payload === null || "events" in payload) return payload;
  const { messages, fork_boundary_message_count: boundary, ...rest } = payload;
  const events = messages.flatMap(messageEvents);
  const forkBoundaryEventIndex = typeof boundary === "number"
    ? messages.slice(0, boundary).flatMap(messageEvents).length
    : undefined;
  const completedTurnIds = rest.completed_turn_ids ?? (
    rest.has_pending_tool_calls === true
      ? []
      : Array.from(new Set(messages.flatMap((message) => (
          message.role === "assistant" && message.turnId && message.turnId !== rest.active_turn_id
            ? [message.turnId]
            : []
        ))))
  );
  return {
    ...rest,
    completed_turn_ids: completedTurnIds,
    projection: "events",
    events,
    ...(forkBoundaryEventIndex !== undefined
      ? { fork_boundary_event_index: forkBoundaryEventIndex }
      : {}),
  };
}
