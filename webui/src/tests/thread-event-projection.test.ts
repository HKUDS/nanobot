import { describe, expect, it } from "vitest";

import { createThreadProjectionState, projectThreadEvent, projectThreadEvents } from "@/lib/thread-event-projection";
import { hasPendingAgentActivity, isReasoningOnlyAssistant, normalizeActivityTimeline } from "@/lib/activity-timeline";
import { ThreadProjectionIndex } from "@/lib/thread-projection-index";
import type { ThreadProjectionEvent, UIMessage } from "@/lib/types";
import projectionFixture from "./fixtures/live-replay-event-projection.json";

interface ProjectionFixtureCase {
  name: string;
  transcript: Array<Record<string, unknown>>;
  expected: Array<Record<string, unknown>>;
}

const cases = (
  projectionFixture as unknown as { cases: ProjectionFixtureCase[] }
).cases;

const SEMANTIC_MESSAGE_FIELDS = [
  "role",
  "content",
  "kind",
  "traces",
  "toolEvents",
  "traceDetail",
  "fileEdits",
  "images",
  "media",
  "cliApps",
  "mcpPresets",
  "sessionMentions",
  "reasoning",
  "latencyMs",
  "source",
  "responseSources",
  "turnId",
  "turnPhase",
  "turnSeq",
] as const satisfies ReadonlyArray<keyof UIMessage>;

function fixtureEvents(records: Array<Record<string, unknown>>): ThreadProjectionEvent[] {
  return records.flatMap((record, index) => {
    if (record.event === "user") {
      return [{
        ...record,
        event: "user_message" as const,
        starts_turn: true,
        projection_id: `fixture-${index}`,
      } as unknown as ThreadProjectionEvent];
    }
    return [{
      ...record,
      projection_id: `fixture-${index}`,
    } as unknown as ThreadProjectionEvent];
  });
}

function normalizeProjection(messages: UIMessage[]): Array<Record<string, unknown>> {
  const segmentAliases = new Map<string, string>();
  return messages.map((message) => {
    const row: Record<string, unknown> = {};
    for (const field of SEMANTIC_MESSAGE_FIELDS) {
      const value = message[field];
      if (value !== undefined && value !== null) row[field] = value;
    }
    if (message.activitySegmentId) {
      let alias = segmentAliases.get(message.activitySegmentId);
      if (!alias) {
        alias = `segment-${segmentAliases.size + 1}`;
        segmentAliases.set(message.activitySegmentId, alias);
      }
      row.activitySegmentId = alias;
    }
    return row;
  });
}

describe("canonical thread event projection", () => {
  it("routes late stream snapshots, empty answer placeholders, branch checkpoints, and identified reasoning with latency", () => {
    // Late snapshots routed by stream without moving same-text answers or stealing cursor.
    let lateState = createThreadProjectionState();
    const lateIndex = new ThreadProjectionIndex();
    const emitLate = (event: ThreadProjectionEvent) => {
      lateState = projectThreadEvent(lateState, event, { createId: () => `live-${lateState.messages.length}`, now: 100, index: lateIndex });
    };
    emitLate({ event: "delta", chat_id: "chat", turn_id: "turn", stream_id: "first", turn_seq: 1, text: "Same answer" });
    emitLate({ event: "stream_end", chat_id: "chat", turn_id: "turn", stream_id: "first", turn_seq: 2, resuming: true });
    emitLate({ event: "message", chat_id: "chat", turn_id: "turn", turn_seq: 3, kind: "tool_hint", text: "read_file(first)" });
    emitLate({ event: "delta", chat_id: "chat", turn_id: "turn", stream_id: "second", turn_seq: 4, text: "Same answer" });
    const source = { provider: "fixture", model: "fixture", preset: "fixture" };
    emitLate({ event: "stream_end", chat_id: "chat", turn_id: "turn", stream_id: "first", turn_seq: 5, text: "Same answer", response_sources: [source] });
    expect(lateState.activeAssistantId).toBe("live-2");
    emitLate({ event: "delta", chat_id: "chat", turn_id: "turn", stream_id: "second", turn_seq: 6, text: " continued" });
    emitLate({ event: "stream_end", chat_id: "chat", turn_id: "turn", stream_id: "empty", turn_seq: 7, response_sources: [] });
    expect(lateState.activeAssistantId).toBe("live-2");
    expect(normalizeActivityTimeline(lateState.messages).map((unit) => unit.type === "message"
      ? unit.message.content : unit.messages.map((message) => message.content).join("")))
      .toEqual(["Same answer", "read_file(first)", "Same answer continued"]);
    expect(lateState.messages[0]).toMatchObject({ projectionStartSeq: 1, turnSeq: 5, responseSources: [source] });
    expect(lateState.messages[2]).toMatchObject({ projectionStartSeq: 4, turnSeq: 6, streamId: "second" });

    // Keeps empty answer stream state without presenting it as reasoning.
    let emptyState = createThreadProjectionState();
    const emitEmpty = (event: ThreadProjectionEvent, persisted = false) => {
      emptyState = projectThreadEvent(emptyState, event, { createId: () => `live-${emptyState.messages.length}`, now: 100, persisted });
    };
    emitEmpty({ event: "user_message", chat_id: "chat", turn_id: "turn", turn_seq: 1, text: "Question", starts_turn: true }, true);
    emitEmpty({ event: "stream_end", chat_id: "chat", turn_id: "turn", turn_seq: 2, stream_id: "empty", text: "", resuming: true }, true);
    const placeholder = emptyState.messages[1];
    expect(placeholder).toMatchObject({ content: "", isStreaming: true, streamId: "empty" });
    expect(hasPendingAgentActivity(emptyState.messages)).toBe(true);
    expect(isReasoningOnlyAssistant(placeholder)).toBe(false);
    expect(normalizeActivityTimeline(emptyState.messages)).toMatchObject([
      { type: "message", message: { content: "Question" }, sourceMessageCount: 2 },
    ]);
    emitEmpty({ event: "delta", chat_id: "chat", turn_id: "turn", turn_seq: 3, stream_id: "empty", text: "Stale" });
    emitEmpty({ event: "message", chat_id: "chat", turn_id: "turn", turn_seq: 4, kind: "tool_hint", text: "read_file(first)" });
    expect(hasPendingAgentActivity(emptyState.messages)).toBe(true);
    emitEmpty({ event: "reasoning_delta", chat_id: "chat", turn_id: "turn", turn_seq: 5, stream_id: "thought", text: "Real thought" });
    emitEmpty({ event: "reasoning_end", chat_id: "chat", turn_id: "turn", turn_seq: 6, stream_id: "thought", text: "Real thought" });
    emitEmpty({ event: "delta", chat_id: "chat", turn_id: "turn", turn_seq: 7, stream_id: "answer", text: "Answer" });
    const units = normalizeActivityTimeline(emptyState.messages);
    expect(units.map((unit) => unit.type === "message" ? unit.message.content : unit.messages.map((row) => row.reasoning || row.content)))
      .toEqual(["Question", ["read_file(first)", "Real thought"], "Answer"]);

    // Can resume an earlier checkpoint after another branch closes the same stream.
    const branchIndex = new ThreadProjectionIndex();
    const options = { createId: () => "answer", now: 100, index: branchIndex };
    const initial = createThreadProjectionState();
    const open = projectThreadEvent(initial, {
      event: "delta", chat_id: "chat", turn_id: "turn", stream_id: "wire", text: "Prefix",
    }, options);
    const ended = projectThreadEvent(open, {
      event: "stream_end", chat_id: "chat", turn_id: "turn", stream_id: "wire", text: "Prefix final",
    }, options);
    expect(ended.closedAnswerStreamIds.size).toBe(1);
    expect(open.closedAnswerStreamIds.size).toBe(0);
    expect(open.closedAssistantIds.size).toBe(0);
    const resumed = projectThreadEvent(open, {
      event: "delta", chat_id: "chat", turn_id: "turn", stream_id: "wire", text: " continues",
    }, options);
    expect(initial.messages).toEqual([]);
    expect(open.messages.map((row) => row.content)).toEqual(["Prefix"]);
    expect(ended.messages.map((row) => row.content)).toEqual(["Prefix final"]);
    expect(resumed.messages.map((row) => row.content)).toEqual(["Prefix continues"]);

    // Updates an identified reasoning snapshot without duplicating or closing another phase.
    const reasoningMessages = projectThreadEvents([
      { event: "reasoning_delta", chat_id: "chat", turn_id: "turn", stream_id: "first", turn_seq: 1, text: "First thought" },
      { event: "reasoning_end", chat_id: "chat", turn_id: "turn", stream_id: "first", turn_seq: 2, text: "First thought" },
      { event: "delta", chat_id: "chat", turn_id: "turn", stream_id: "first", turn_seq: 3, text: "Answer" },
      { event: "stream_end", chat_id: "chat", turn_id: "turn", stream_id: "first", turn_seq: 4, resuming: true },
      { event: "reasoning_delta", chat_id: "chat", turn_id: "turn", turn_seq: 5, text: "Second thought" },
      { event: "reasoning_end", chat_id: "chat", turn_id: "turn", stream_id: "first", turn_seq: 6, text: "First thought revised" },
      { event: "reasoning_delta", chat_id: "chat", turn_id: "turn", turn_seq: 7, text: " continued" },
    ]);
    expect(reasoningMessages).toHaveLength(2);
    expect(reasoningMessages[0]).toMatchObject({
      content: "Answer", reasoning: "First thought revised", streamId: "first", reasoningStreamId: "first", projectionStartSeq: 1,
    });
    expect(reasoningMessages[1]).toMatchObject({ reasoning: "Second thought continued", projectionStartSeq: 5 });
    expect(normalizeActivityTimeline(reasoningMessages).some((unit) => unit.type === "message" && unit.message.content === "Answer")).toBe(true);

    // Retains completion latency for a live identified reasoning snapshot.
    const now = 1_700_000_000_000;
    let latencyState = projectThreadEvent(createThreadProjectionState(), {
      event: "reasoning_delta", chat_id: "chat", stream_id: "reasoning", text: "Thought",
    }, { createId: () => "live", now });
    latencyState = projectThreadEvent(latencyState, {
      event: "reasoning_end", chat_id: "chat", stream_id: "reasoning", text: "Thought",
    }, { createId: () => "end", now: now + 75 });
    expect(latencyState.messages).toHaveLength(1);
    expect(latencyState.messages[0]).toMatchObject({ reasoning: "Thought", reasoningStreaming: false, latencyMs: 75 });
  });

  it("keeps the final reply after progress and tools when earlier reasoning has no answer", () => {
    const turn = { chat_id: "chat", turn_id: "turn" };
    const messages = projectThreadEvents([
      { ...turn, event: "reasoning_end", text: "First step", created_at_ms: 100 },
      { ...turn, event: "reasoning_end", text: "Second step", created_at_ms: 200 },
      { ...turn, event: "stream_end", stream_id: "progress", text: "Checking", resuming: true },
      { ...turn, event: "message", kind: "tool_hint", text: "read_file(notes)" },
      { ...turn, event: "stream_end", stream_id: "final", text: "Done", created_at_ms: 500 },
      { ...turn, event: "turn_end" },
    ]);
    expect(messages.map((row) => row.content).filter(Boolean)).toEqual(["Checking", "read_file(notes)", "Done"]);
    expect(messages.at(-1)?.createdAt).toBe(500);
  });

  it("appends live text after a tool instead of filling a reasoning row before it", () => {
    const turn = { chat_id: "chat", turn_id: "turn" };
    const events: ThreadProjectionEvent[] = [
      { ...turn, event: "reasoning_end", text: "Check notes" },
      { ...turn, event: "message", kind: "tool_hint", text: "read_file(notes)" },
      { ...turn, event: "delta", text: "All " },
      { ...turn, event: "delta", text: "clear" },
    ];
    const state = events.reduce((prev, event, index) => projectThreadEvent(prev, event, {
      createId: () => `live-${index}`, now: index,
    }), createThreadProjectionState());
    expect(state.messages.map((row) => row.content).filter(Boolean)).toEqual(["read_file(notes)", "All clear"]);
  });

  it("handles cumulative merge_next replay, legacy tool contributions, and complete-message stream replacement", () => {
    const merged = projectThreadEvents([
      { event: "stream_end", chat_id: "chat", turn_id: "turn", stream_id: "answer", turn_seq: 2, text: "First ", resuming: true, merge_next: true, projection_id: "replay-one" },
      { event: "reasoning_end", chat_id: "chat", turn_id: "turn", stream_id: "answer", turn_seq: 3, text: "More reasoning", projection_id: "replay-reasoning" },
      { event: "stream_end", chat_id: "chat", turn_id: "turn", stream_id: "answer", turn_seq: 5, text: "First last", projection_id: "replay-two" },
      { event: "turn_end", chat_id: "chat", turn_id: "turn", turn_seq: 6 },
    ]);
    expect(merged).toHaveLength(1);
    expect(merged[0]).toMatchObject({
      id: "replay-one", content: "First last", reasoning: "More reasoning",
      streamId: "answer", reasoningStreamId: "answer", projectionStartSeq: 2, turnSeq: 5,
    });

    for (const prefix of ["First ", "![plot](/api/media/signature/immutable-plot.png)\n\n"]) {
      const messages = projectThreadEvents([
        { event: "stream_end", chat_id: "chat", turn_id: "turn", stream_id: "answer", turn_seq: 2, text: prefix, resuming: true, merge_next: true },
        { event: "message", chat_id: "chat", turn_id: "turn", turn_seq: 3, kind: "tool_hint", text: "web_search(query)" },
        { event: "stream_end", chat_id: "chat", turn_id: "turn", stream_id: "answer", turn_seq: 5, text: prefix + "After tool." },
        { event: "turn_end", chat_id: "chat", turn_id: "turn", turn_seq: 6 },
      ]);
      expect(normalizeActivityTimeline(messages).map((unit) => unit.type === "message"
        ? unit.message.content : unit.messages.map((message) => message.content).join("")), prefix)
        .toEqual([prefix.trim(), "web_search(query)", "After tool."]);
      expect(messages[0], prefix).toMatchObject({ content: prefix, projectionStartSeq: 2 });
      expect(messages[2], prefix).toMatchObject({ content: "After tool.", projectionStartSeq: 5 });
    }

    const replaced = projectThreadEvents([
      { event: "delta", chat_id: "chat", turn_id: "turn", stream_id: "answer", turn_seq: 1, text: "Partial" },
      { event: "message", chat_id: "chat", turn_id: "turn", turn_seq: 3, text: "Complete answer" },
      { event: "turn_end", chat_id: "chat", turn_id: "turn", turn_seq: 4 },
    ]);
    expect(replaced).toHaveLength(1);
    expect(replaced[0]).toMatchObject({ content: "Complete answer", projectionStartSeq: 1, turnSeq: 3 });
  });

  it("preserves and clears response metadata, keeps deferred activity rows addressable, and uses deterministic replay timestamps", () => {
    const source = { provider: "xai", model: "grok", preset: "saved backup", fallback: true };
    for (const event of ["message", "stream_end"] as const) {
      const messages = projectThreadEvents([
        { event, chat_id: "chat", text: "Recovered", response_sources: [source], response_input_ids: ["session-message:received"] },
        { event: "turn_end", chat_id: "chat" },
        { event: "message", chat_id: "chat", text: "Legacy response" },
      ]);
      expect(messages[0].responseSources, event).toEqual([source]);
      expect(messages[0].responseInputIds, event).toEqual(["session-message:received"]);
      expect(messages[1].responseSources, event).toBeUndefined();
    }

    const cleared = projectThreadEvents([
      { event: "delta", chat_id: "chat", text: "Mixed answer", response_sources: [{ provider: "xai", model: "grok", preset: "backup", fallback: true }] },
      { event: "stream_end", chat_id: "chat", response_sources: [] },
      { event: "turn_end", chat_id: "chat" },
    ]);
    expect(cleared[0].responseSources).toEqual([]);

    for (const summary of ["read_file(…)", ""]) {
      const firstDetail = { ref: "2.history-aaaaaaaaaaaaaaaaaaaa", bytes: 40_000, traceCount: 1 };
      const secondDetail = { ref: "2.history-bbbbbbbbbbbbbbbbbbbb", bytes: 41_000, traceCount: 1 };
      const messages = projectThreadEvents([
        {
          event: "message",
          chat_id: "chat-1",
          text: "exec(…)",
          kind: "progress",
          projection_id: "history-aaaaaaaaaaaaaaaaaaaa",
          trace_detail: firstDetail,
        },
        {
          event: "message",
          chat_id: "chat-1",
          text: summary,
          kind: "tool_hint",
          projection_id: "history-bbbbbbbbbbbbbbbbbbbb",
          trace_detail: secondDetail,
        },
      ]);
      expect(messages, summary).toHaveLength(2);
      expect(messages.map((message) => message.content), summary).toEqual(["exec(…)", summary]);
      expect(messages.map((message) => message.traceDetail), summary).toEqual([firstDetail, secondDetail]);
      expect(messages[0].activitySegmentId, summary).toBe(messages[1].activitySegmentId);
    }

    const replayEvents: ThreadProjectionEvent[] = [
      { event: "user_message", chat_id: "chat", text: "same", starts_turn: true, turn_id: "input-one", projection_id: "u1" },
      { event: "turn_end", chat_id: "chat", turn_id: "input-one" },
      { event: "user_message", chat_id: "chat", text: "same", starts_turn: true, turn_id: "input-two", projection_id: "u2" },
    ];
    const replayMessages = projectThreadEvents(replayEvents);
    expect(replayMessages.map((message) => message.id)).toEqual(["u1", "u2"]);
    expect(replayMessages.map((message) => message.createdAt)).toEqual([0, 0]);
    expect(projectThreadEvents(replayEvents)).toEqual(replayMessages);
  });

  it("projects all persisted live-replay fixture cases", () => {
    for (const fixtureCase of cases) {
      const messages = projectThreadEvents(fixtureEvents(fixtureCase.transcript));
      expect(normalizeProjection(messages), fixtureCase.name).toEqual(fixtureCase.expected);
    }
  });
});
