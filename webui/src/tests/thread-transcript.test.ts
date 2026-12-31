import { beforeEach, describe, expect, it, vi, afterEach } from "vitest";
import { ThreadTranscript } from "@/lib/thread-transcript";
import * as eventProjection from "@/lib/thread-event-projection";
import { createThreadProjectionState, projectThreadEvent, projectThreadEvents, type ThreadProjectionEffects, type ThreadProjectionOptions } from "@/lib/thread-event-projection";
import type { ThreadProjectionEvent, UIMessage, WebuiThreadPersistedPayload, UIFileEdit } from "@/lib/types";
import { deriveTitle, visibleSessionPreview } from "@/lib/format";
import { historyContentSnapshot, projectWebuiThreadMessages, sameHistoryContent } from "@/lib/thread-display-projection";
import { deriveTemporaryChatTitle } from "@/lib/temporary-chat";
import { hasPendingAgentActivity, isReasoningOnlyAssistant, normalizeActivityTimeline } from "@/lib/activity-timeline";
import { ThreadProjectionIndex } from "@/lib/thread-projection-index";
import projectionFixture from "./fixtures/live-replay-event-projection.json";
import { copyThreadCheckpoint } from "@/lib/thread-checkpoint";
import { ThreadMessageCache } from "@/lib/thread-message-cache";
import { WebuiThreadCache } from "@/lib/webui-thread-cache";
import { fetchLatestWebuiThread } from "@/lib/latest-thread-request";
import { NanobotClient } from "@/lib/nanobot-client";
import { findLoadedMessage } from "@/lib/loaded-message-search";
import { formatQuotedUserMessage, parseQuotedUserMessage } from "@/lib/user-message-quote";
import { commandLabel, renderCommandResult } from "../../../packages/client-events/command-result";
import palette from "../../../nanobot/command/locales/palette.json";
import { commandPaletteLabel, loadCommandPaletteLocale } from "@/i18n/command-palette";
import { supportedLocales } from "@/i18n/config";
import { decodeNotification } from "../../../packages/client-events/notifications";
import { parseWebuiThreadPayload } from "@/lib/api";

describe("thread-transcript", () => {
  const NOW = 1_800_000_000_000;
  let nextId = 0;

  beforeEach(() => { nextId = 0; });

  function at(turn_id: string, turn_seq: number) {
    return { chat_id: "hydration-chat", turn_id, turn_seq };
  }

  function input(turnId: string, text: string): Extract<ThreadProjectionEvent, { event: "user_message" }> {
    return { ...at(turnId, 1), event: "user_message", text, starts_turn: true };
  }

  function history(
    events: ThreadProjectionEvent[],
    options: Partial<Omit<WebuiThreadPersistedPayload, "schemaVersion" | "projection" | "events">> = {},
  ): WebuiThreadPersistedPayload {
    return {
      schemaVersion: 3,
      projection: "events",
      events: events.map((event, index) => ({
        ...event,
        projection_id: event.projection_id
          ?? `canonical:${event.turn_id}:${"turn_seq" in event ? event.turn_seq : index}`,
      })),
      page: { before_cursor: null, has_more_before: false, user_message_offset: 0 },
      ...options,
    };
  }

  function receive(thread: ThreadTranscript, ...events: ThreadProjectionEvent[]): void {
    for (const event of events) thread.project(event, {
      createId: () => `received-${++nextId}`,
      now: NOW,
    });
  }

  describe("ThreadTranscript admission", () => {
    it("reuses unchanged fragment prefixes, replays completed attachments, updates live image URLs, and keeps unknown history boundaries through failures", () => {
      {
        nextId = 0;
        const thread = new ThreadTranscript();
        const events: ThreadProjectionEvent[] = [
          input("append", "Question"),
          { ...at("append", 2), event: "stream_end", stream_id: "first", text: "First", text_from_seq: 2 },
          { ...at("append", 3), event: "message", kind: "tool_hint", text: "Tool" },
          { ...at("append", 4), event: "stream_end", stream_id: "second", text: "Second", text_from_seq: 4 },
        ];
        const page = (start: number, end: number, values = events) => history(values.slice(start, end), {
          completed_turn_ids: [], has_pending_tool_calls: true,
          page: { record_range: { turn: 0, start, end }, history_generation: "append-generation",
            truncated_oversized_turn: true, before_cursor: start ? `before-${start}` : null,
            has_more_before: start > 0, user_message_offset: 0 },
        });
        expect(thread.accept(page(0, 3), thread.begin("initial"))).toBe(true);
        const saved = thread.save();
        const project = vi.spyOn(eventProjection, "projectThreadEvent");
        try {
          expect(thread.accept(page(2, 4), thread.begin("latest"))).toBe(true);
          expect(thread.messages.map((row) => row.content)).toEqual(["Question", "First", "Tool", "Second"]);
          expect(project).toHaveBeenCalledTimes(1);
          expect(project.mock.calls[0][1]).toMatchObject({ event: "stream_end", text: "Second" });
          project.mockClear();
          expect(thread.accept(page(2, 4), thread.begin("latest"))).toBe(true);
          expect(project).toHaveBeenCalledTimes(0);
          const revised = events.map((event) => event.event === "stream_end" && event.stream_id === "second"
            ? { ...event, text: "Corrected second" } : event);
          expect(thread.accept(page(2, 4, revised), thread.begin("latest"))).toBe(true);
          expect(thread.messages.map((row) => row.content)).toEqual(["Question", "First", "Tool", "Corrected second"]);
          const restored = new ThreadTranscript([], saved);
          expect(restored.accept(page(2, 4), restored.begin("latest"))).toBe(true);
          expect(restored.messages.map((row) => row.content)).toEqual(["Question", "First", "Tool", "Second"]);
        } finally {
          project.mockRestore();
        }
      }

      {
        nextId = 0;
        const thread = new ThreadTranscript();
        const media = { kind: "image" as const, url: "/api/media/route", name: "route.png" };
        const page = history([
          input("route", "Send the map and explain where to start."),
          { ...at("route", 2), event: "message", text: "Route map", media_urls: [media] },
          { ...at("route", 4), event: "stream_end", stream_id: "directions", text: "Start at the blue square.", text_from_seq: 3 },
          { ...at("route", 5), event: "turn_end" },
        ], { completed_turn_ids: ["route"] });
        expect(thread.accept(page, thread.begin("initial"))).toBe(true);
        expect(thread.messages.filter((row) => row.role === "assistant")).toMatchObject([
          { content: "Route map", media: [media] },
          { content: "Start at the blue square." },
        ]);
      }

      {
        nextId = 0;
        const thread = new ThreadTranscript();
        const first: ThreadProjectionEvent = { ...at("upload", 1), event: "user_message", text: "look", starts_turn: true,
          media_urls: [{ kind: "image", url: "data:image/png;base64,AAAA", name: "image.png" }] };
        receive(thread, first);
        receive(thread, { ...first, media_urls: [{ kind: "image", url: "/api/media/final", name: "image.png" }] });
        expect(thread.messages).toHaveLength(1);
        expect(thread.messages[0]).toMatchObject({ media: [{ url: "/api/media/final" }], images: [{ url: "/api/media/final" }] });
        const restored = new ThreadTranscript([], thread.save());
        expect(restored.messages[0].media?.[0].url).toBe("/api/media/final");
      }

      {
        nextId = 0;
        const thread = new ThreadTranscript();
        const read = thread.begin("initial");
        receive(thread, { ...at("turn-now", 5), event: "delta", stream_id: "answer-now", text: "Live tail" });
        expect(thread.paging).toMatchObject({ loading: true, hasMoreBefore: null });

        thread.finishRead(read, "History unavailable");
        expect(thread.paging).toMatchObject({ loading: false, error: "History unavailable", hasMoreBefore: null });
        const restored = new ThreadTranscript([], thread.save());
        expect(restored.paging.hasMoreBefore).toBeNull();
        const retry = restored.begin("latest");
        expect(restored.accept(history([
          input("turn-now", "Earlier question"),
          { ...at("turn-now", 6), event: "stream_end", stream_id: "answer-now", text: "Live tail", resuming: true, merge_next: true },
        ]), retry)).toBe(true);
        expect(restored.messages.map((row) => row.content)).toEqual(["Earlier question", "Live tail"]);
        expect(restored.paging).toMatchObject({ loading: false, error: null, hasMoreBefore: false });
      }
    });

    it("keeps one stop after partial output through redelivery, refresh and the next reply", () => {
      const thread = new ThreadTranscript();
      const first: ThreadProjectionEvent[] = [input("one", "Start"),
        { ...at("one", 2), event: "stream_end", text: "Partial reply" }];
      const stop: ThreadProjectionEvent = { ...at("one", 3), event: "turn_end", outcome: "cancelled" };
      receive(thread, ...first, input("two", "Continue"), stop, stop);
      expect(thread.messages.map((row) => row.content || row.kind)).toEqual(["Start", "Partial reply", "turn_stopped", "Continue"]);
      expect(thread.messages[2].announceStop).toBe(true);
      expect(new ThreadTranscript([], thread.save()).messages[2].announceStop).toBeUndefined();
      const page = history([...first, stop, input("two", "Continue"),
        { ...at("two", 2), event: "stream_end", text: "Done" },
        { ...at("two", 3), event: "turn_end", outcome: "completed" }]);
      for (const target of [thread, new ThreadTranscript()]) {
        expect(target.accept(page, target.begin("latest"))).toBe(true);
        expect(target.messages.map((row) => row.content || row.kind)).toEqual([
          "Start", "Partial reply", "turn_stopped", "Continue", "Done",
        ]);
        expect(target.messages[2].announceStop).toBeUndefined();
      }
    });

    it("reconciles idle compaction phases across live updates and preserves distinct native and idle compactions", () => {
      for (const phase of ["succeeded", "failed", "cancelled"] as const) {
        nextId = 0;
        const thread = new ThreadTranscript();
        const base = [
          input("turn-before-idle", "Question"),
          { ...at("turn-before-idle", 2), event: "stream_end" as const, stream_id: "answer-before-idle", text: "Answer" },
          { ...at("turn-before-idle", 3), event: "turn_end" as const },
        ];
        const completed = { completed_turn_ids: ["turn-before-idle"] };
        expect(thread.accept(history(base, completed), thread.begin("initial")), phase).toBe(true);
        const compaction = { event: "context_compaction" as const, chat_id: "hydration-chat", compaction_id: "idle-one" };
        receive(thread, { ...compaction, phase: "started" });
        const staleRead = thread.begin("latest");
        receive(thread, { ...compaction, phase });
        expect(thread.accept(history(base, completed), staleRead), phase).toBe(true);
        expect(thread.messages.map((row) => row.id).filter((id) => id === "compaction-idle-one"), phase).toHaveLength(1);
        expect(thread.messages.at(-1)?.compaction?.phase, phase).toBe(phase);

        const body = history([...base, { ...compaction, phase }], completed);
        expect(thread.accept(body, thread.begin("latest")), phase).toBe(true);
        expect(thread.messages.map((row) => row.content), phase).toEqual(["Question", "Answer", ""]);
        expect(thread.messages[2], phase).toMatchObject({ id: "compaction-idle-one", compaction: { phase } });
        const owners = thread.save().units.filter((unit) => unit.rows.has("compaction-idle-one"));
        expect(owners, phase).toHaveLength(1);
        expect(thread.accept(body, thread.begin("latest")), phase).toBe(true);
        const restored = new ThreadTranscript([], thread.save());
        receive(restored, { ...compaction, phase });
        expect(restored.accept(body, restored.begin("latest")), phase).toBe(true);
        expect(restored.messages.map((row) => row.id).filter((id) => id === "compaction-idle-one"), phase).toHaveLength(1);
      }

      {
        nextId = 0;
        const thread = new ThreadTranscript();
        const native: ThreadProjectionEvent = { ...at("turn-native", 2), event: "context_compaction", compaction_id: "native", phase: "succeeded" };
        const base: ThreadProjectionEvent[] = [
          input("turn-native", "Question"), native,
          { ...at("turn-native", 3), event: "stream_end", stream_id: "answer-native", text: "Answer" },
          { ...at("turn-native", 4), event: "turn_end" },
        ];
        const completed = { completed_turn_ids: ["turn-native"] };
        expect(thread.accept(history(base, completed), thread.begin("initial"))).toBe(true);
        const idle: ThreadProjectionEvent = { event: "context_compaction", chat_id: "hydration-chat", compaction_id: "idle", phase: "succeeded" };
        receive(thread, idle);
        expect(thread.accept(history([...base, idle], completed), thread.begin("latest"))).toBe(true);
        expect(thread.messages.map((row) => row.compaction?.id ?? row.content)).toEqual(["Question", "native", "Answer", "idle"]);
      }
    });

    it("installs older prefixes and same-text segments without redirecting foreground or reordering cumulative and mixed wires", () => {
      {
        nextId = 0;
        const thread = new ThreadTranscript();
        const read = thread.begin("initial");
        receive(thread,
          input("turn-now", "Current question"),
          { ...at("turn-now", 2), event: "delta", stream_id: "answer-now", text: "Live " },
        );
        const foregroundId = thread.messages.at(-1)?.id;

        expect(thread.accept(history([
          input("turn-before", "Earlier question"),
          { ...at("turn-before", 2), event: "message", text: "Earlier answer" },
          { ...at("turn-before", 3), event: "turn_end" },
          input("turn-now", "Current question"),
        ], { page: { before_cursor: "before-earlier", has_more_before: true, user_message_offset: 7 } }), read)).toBe(true);

        expect(thread.messages.map((row) => row.content)).toEqual([
          "Earlier question", "Earlier answer", "Current question", "Live ",
        ]);
        expect(thread.paging).toMatchObject({ beforeCursor: "before-earlier", hasMoreBefore: true, userMessageOffset: 7 });
        receive(thread, { ...at("turn-now", 3), event: "delta", stream_id: "answer-now", text: "continues" });
        expect(thread.messages.at(-1)).toMatchObject({ id: foregroundId, content: "Live continues" });
      }

      {
        nextId = 0;
        const thread = new ThreadTranscript();
        const read = thread.begin("initial");
        receive(thread,
          input("turn-active", "Continue"),
          { ...at("turn-active", 6), event: "delta", stream_id: "wire-C", text: "Current" },
          { ...at("turn-active", 7), event: "stream_end", stream_id: "wire-C", text: "Current", resuming: true, merge_next: true },
          { ...at("turn-active", 8), event: "delta", stream_id: "wire-C", text: " tail" },
        );
        const foregroundId = thread.messages.at(-1)?.id;

        expect(thread.accept(history([
          input("turn-active", "Continue"),
          { ...at("turn-active", 3), event: "stream_end", stream_id: "wire-A", text: "same" },
          { ...at("turn-active", 5), event: "stream_end", stream_id: "wire-B", text: "same" },
          { ...at("turn-active", 7), event: "stream_end", stream_id: "wire-C", text: "Current", resuming: true, merge_next: true },
        ]), read)).toBe(true);

        const answers = thread.messages.filter((row) => row.role === "assistant");
        expect(answers.map((row) => row.content)).toEqual(["same", "same", "Current tail"]);
        expect(answers[0].id).not.toBe(answers[1].id);
        expect(answers[2].id).toBe(foregroundId);
        receive(thread, { ...at("turn-active", 9), event: "delta", stream_id: "wire-C", text: " next" });
        expect(thread.messages.at(-1)).toMatchObject({ id: foregroundId, content: "Current tail next" });
      }

      {
        nextId = 0;
        const thread = new ThreadTranscript();
        const read = thread.begin("initial");
        receive(thread,
          input("turn-hosted", "Inspect"),
          { ...at("turn-hosted", 4), event: "delta", stream_id: "wire-hosted", text: "L1 " },
          { ...at("turn-hosted", 5), event: "message", kind: "progress", text: "Hosted search" },
          { ...at("turn-hosted", 6), event: "delta", stream_id: "wire-hosted", text: "L2" },
        );
        const leftId = thread.messages[1].id;
        const rightId = thread.messages[3].id;
        const aggregate: ThreadProjectionEvent = {
          ...at("turn-hosted", 7), event: "stream_end", stream_id: "wire-hosted",
          text: "L1 L2", resuming: true, merge_next: true,
        };

        expect(thread.accept(history([
          input("turn-hosted", "Inspect"),
          { ...at("turn-hosted", 3), event: "stream_end", stream_id: "wire-earlier", text: "Earlier independent segment" },
          { ...at("turn-hosted", 5), event: "message", kind: "progress", text: "Hosted search" },
          aggregate,
        ]), read)).toBe(true);

        expect(thread.messages.map((row) => row.content)).toEqual([
          "Inspect", "Earlier independent segment", "L1 ", "Hosted search", "L2",
        ]);
        expect(thread.messages[2].id).toBe(leftId);
        expect(thread.messages[4].id).toBe(rightId);
        receive(thread, aggregate,
          { ...at("turn-hosted", 8), event: "delta", stream_id: "wire-hosted", text: " continued" },
        );
        expect(thread.messages.at(-1)).toMatchObject({ id: rightId, content: "L1 L2 continued" });
        expect(thread.messages[2]).toMatchObject({ id: leftId, content: "L1 " });
        expect(thread.messages[3].content).toBe("Hosted search");
      }

      {
        nextId = 0;
        const thread = new ThreadTranscript();
        const read = thread.begin("initial");
        receive(thread,
          input("turn-mixed", "Explain"),
          { ...at("turn-mixed", 2), event: "reasoning_delta", stream_id: "reasoning-mixed", text: "Think." },
          { ...at("turn-mixed", 3), event: "reasoning_end", stream_id: "reasoning-mixed" },
          { ...at("turn-mixed", 4), event: "delta", stream_id: "answer-mixed", text: "Draft" },
          { ...at("turn-mixed", 5), event: "stream_end", stream_id: "answer-mixed", text: "Draft", resuming: true, merge_next: true },
          { ...at("turn-mixed", 6), event: "delta", stream_id: "answer-mixed", text: " live" },
        );
        const sharedId = thread.messages[1].id;

        expect(thread.accept(history([
          input("turn-mixed", "Explain"),
          { ...at("turn-mixed", 3), event: "reasoning_end", stream_id: "reasoning-mixed", text: "Think." },
          { ...at("turn-mixed", 5), event: "stream_end", stream_id: "answer-mixed", text: "Draft", resuming: true, merge_next: true },
        ]), read)).toBe(true);

        expect(thread.messages.filter((row) => row.role === "assistant")).toMatchObject([
          { id: sharedId, reasoning: "Think.", content: "Draft live" },
        ]);
        receive(thread, { ...at("turn-mixed", 7), event: "delta", stream_id: "answer-mixed", text: " more" });
        expect(thread.messages.at(-1)).toMatchObject({ id: sharedId, reasoning: "Think.", content: "Draft live more" });
      }
    });

    it("suppresses history-covered text, retains closed wires across truncated pages, and keeps missing-ID reasoning separate", () => {
      {
        nextId = 0;
        const thread = new ThreadTranscript();
        const installed: ThreadProjectionEvent = {
          ...at("turn-history-first", 4), event: "stream_end", stream_id: "answer-first",
          text: "Installed ", text_from_seq: 2, resuming: true, merge_next: true,
        };
        expect(thread.accept(history([input("turn-history-first", "Continue"), installed]), thread.begin("initial"))).toBe(true);
        const answerId = thread.messages[1].id;

        receive(thread,
          { ...at("turn-history-first", 2), event: "delta", stream_id: "answer-first", text: "Installed " },
          installed,
          { ...at("turn-history-first", 5), event: "delta", stream_id: "answer-first", text: "continuation" },
        );
        expect(thread.messages).toHaveLength(2);
        expect(thread.messages[1]).toMatchObject({ id: answerId, content: "Installed continuation" });

        receive(thread,
          { ...at("turn-history-first", 6), event: "stream_end", stream_id: "answer-first", text: "Installed continuation" },
          { ...at("turn-history-first", 7), event: "delta", stream_id: "answer-next", text: "Next segment" },
        );
        expect(thread.messages.filter((row) => row.role === "assistant").map((row) => row.content))
          .toEqual(["Installed continuation", "Next segment"]);
        expect(thread.messages[2].id).not.toBe(answerId);
      }

      for (const visibleSlice of [false, true]) {
        nextId = 0;
        const thread = new ThreadTranscript();
        expect(thread.accept(history([
          ...(visibleSlice ? [{ ...at("turn-capped", 3), event: "delta" as const, stream_id: "closed-wire", text: "Retained slice" }] : []),
          { ...at("turn-capped", 4), event: "stream_end", stream_id: "closed-wire", resuming: true },
          { ...at("turn-capped", 7), event: "stream_end", stream_id: "current-wire", text: "Current", resuming: true, merge_next: true },
        ], { page: { before_cursor: "earlier", has_more_before: true, user_message_offset: 0,
          truncated_oversized_turn: true } }), thread.begin("initial")), String(visibleSlice)).toBe(true);
        const restored = new ThreadTranscript([], thread.save());
        const contents = restored.messages.map((row) => row.content);
        receive(restored, { ...at("turn-capped", 2), event: "delta", stream_id: "closed-wire", text: "Late older chunk" });
        expect(restored.messages.map((row) => row.content), String(visibleSlice)).toEqual(contents);
        receive(restored, { ...at("turn-capped", 8), event: "delta", stream_id: "current-wire", text: " continues" });
        expect(restored.messages.at(-1)?.content, String(visibleSlice)).toBe("Current continues");
      }

      {
        nextId = 0;
        const thread = new ThreadTranscript();
        expect(thread.accept(history([
          input("turn-no-id", "Think in stages"),
          { ...at("turn-no-id", 3), event: "reasoning_end", text: "First thought", text_from_seq: 2 },
          { ...at("turn-no-id", 4), event: "message", kind: "progress", text: "Read a file" },
          { ...at("turn-no-id", 7), event: "reasoning_end", text: "Second thought", text_from_seq: 6 },
        ]), thread.begin("initial"))).toBe(true);

        receive(thread,
          { ...at("turn-no-id", 2), event: "reasoning_delta", text: "First thought" },
          { ...at("turn-no-id", 6), event: "reasoning_delta", text: "Second thought" },
          { ...at("turn-no-id", 3), event: "reasoning_end", text: "First thought" },
          { ...at("turn-no-id", 8), event: "reasoning_delta", text: "Third thought" },
          { ...at("turn-no-id", 9), event: "reasoning_end" },
          { ...at("turn-no-id", 10), event: "delta", stream_id: "answer-after-thoughts", text: "Fresh answer" },
        );

        expect(thread.messages.filter((row) => row.reasoning).map((row) => row.reasoning))
          .toEqual(["First thought", "Second thought", "Third thought"]);
        expect(thread.messages).toHaveLength(5);
        expect(thread.messages.at(-1)).toMatchObject({ reasoning: "Third thought", content: "Fresh answer" });
      }

      {
        nextId = 0;
        const thread = new ThreadTranscript();
        const read = thread.begin("initial");
        receive(thread,
          input("turn-reasoning-attach", "Think in stages"),
          { ...at("turn-reasoning-attach", 6), event: "reasoning_delta", text: "Second live" },
        );
        const foregroundId = thread.messages.at(-1)?.id;

        expect(thread.accept(history([
          input("turn-reasoning-attach", "Think in stages"),
          { ...at("turn-reasoning-attach", 3), event: "reasoning_end", text: "First thought" },
          { ...at("turn-reasoning-attach", 4), event: "message", kind: "progress", text: "Read a file" },
          { ...at("turn-reasoning-attach", 7), event: "reasoning_end", text: "Second snapshot" },
        ]), read)).toBe(true);

        expect(thread.messages.map((row) => row.reasoning || row.content)).toEqual([
          "Think in stages", "First thought", "Read a file", "Second live",
        ]);
        receive(thread, { ...at("turn-reasoning-attach", 8), event: "reasoning_delta", text: " continues" });
        expect(thread.messages.at(-1)).toMatchObject({ id: foregroundId, reasoning: "Second live continues" });
      }
    });

    it("honors summary receipts, blocks completion behind held sources, advances hidden-only older pages, and restores cached cursors", () => {
      {
        nextId = 0;
        const thread = new ThreadTranscript();
        const detail = { ref: "2.history-summary", bytes: 40_000, traceCount: 3 };
        expect(thread.accept(history([
          input("turn-unrelated", "Earlier question"),
          { ...at("turn-unrelated", 2), event: "message", text: "Earlier answer" },
          { ...at("turn-unrelated", 3), event: "turn_end" },
          input("turn-summary", "Run tools"),
          {
            ...at("turn-summary", 3), event: "message", kind: "progress", text: "Tools summary",
            trace_detail: detail,
            projection_receipts: [{ turn_id: "turn-summary", ranges: [[3, 4], [8, 8]] }],
          },
          { ...at("turn-summary", 10), event: "stream_end", stream_id: "answer-summary", text: "Foreground ", resuming: true, merge_next: true },
        ]), thread.begin("initial"))).toBe(true);
        const foregroundId = thread.messages.at(-1)?.id;

        receive(thread,
          { ...at("turn-summary", 4), event: "message", kind: "progress", text: "Already summarized member 4" },
          { ...at("turn-summary", 8), event: "message", kind: "progress", text: "Already summarized member 8" },
          { ...at("turn-summary", 11), event: "delta", stream_id: "answer-summary", text: "live" },
          { ...at("turn-summary", 6), event: "message", kind: "progress", text: "Delayed independent tool" },
          { ...at("turn-summary", 12), event: "delta", stream_id: "answer-summary", text: " continues" },
        );

        expect(thread.messages.map((row) => row.content)).toEqual([
          "Earlier question", "Earlier answer", "Run tools", "Tools summary", "Delayed independent tool", "Foreground live continues",
        ]);
        expect(thread.messages[3].traceDetail).toEqual(detail);
        expect(thread.messages.at(-1)).toMatchObject({ id: foregroundId, isStreaming: true });
      }

      {
        nextId = 0;
        const thread = new ThreadTranscript();
        const read = thread.begin("initial");
        receive(thread,
          input("turn-held", "Current question"),
          { ...at("turn-held", 2), event: "delta", stream_id: "answer-held", text: "Current live" },
        );
        expect(thread.accept(history([
          input("turn-held", "Current question"),
          { ...at("turn-held", 3), event: "stream_end", stream_id: "answer-held", text: "Current snapshot", resuming: true, merge_next: true },
          input("turn-later", "Later question"),
          { ...at("turn-later", 2), event: "message", text: "Later canonical answer" },
          { ...at("turn-later", 3), event: "turn_end", latency_ms: 250 },
        ]), read)).toBe(true);
        expect(thread.messages.map((row) => row.content)).toEqual(["Current question", "Current live"]);

        receive(thread,
          input("turn-later", "Later question"),
          { ...at("turn-later", 2), event: "delta", stream_id: "answer-later", text: "Later received answer" },
          { ...at("turn-later", 3), event: "turn_end", latency_ms: 250 },
        );
        expect(thread.messages.at(-1)).toMatchObject({ content: "Later received answer", isStreaming: false, latencyMs: 250 });
      }

      {
        nextId = 0;
        const thread = new ThreadTranscript();
        expect(thread.accept(history([
          input("turn-visible", "Visible question"),
          { ...at("turn-visible", 3), event: "stream_end", stream_id: "answer-visible", text: "Visible answer" },
          { ...at("turn-visible", 4), event: "turn_end" },
        ], { page: { before_cursor: "before-visible", has_more_before: true, user_message_offset: 6 } }), thread.begin("initial"))).toBe(true);
        const visible = thread.messages;
        const version = thread.paging.version;

        expect(thread.accept(history([], {
          page: { before_cursor: "before-hidden", has_more_before: true, user_message_offset: 4 },
        }), thread.begin("older"))).toBe(true);

        expect(thread.messages).toEqual(visible);
        expect(thread.paging).toMatchObject({
          beforeCursor: "before-hidden", hasMoreBefore: true, userMessageOffset: 4,
          loadingOlder: false, olderError: null,
        });
        expect(thread.paging.version).toBe(version);
      }

      {
        nextId = 0;
        const original = new ThreadTranscript();
        expect(original.accept(history([
          input("turn-cached", "Continue after returning"),
          { ...at("turn-cached", 3), event: "reasoning_end", text: "Plan.", text_from_seq: 2 },
          { ...at("turn-cached", 5), event: "stream_end", stream_id: "answer-cached", text: "First", text_from_seq: 4, resuming: true, merge_next: true },
        ]), original.begin("initial"))).toBe(true);
        const sharedId = original.messages[1].id;
        expect(original.accept(history([
          input("turn-cached-older", "Earlier cached question"),
          { ...at("turn-cached-older", 2), event: "message", text: "Earlier cached answer" },
          { ...at("turn-cached-older", 3), event: "turn_end" },
        ], { page: { before_cursor: "before-cached-older", has_more_before: true, user_message_offset: 3 } }), original.begin("older"))).toBe(true);
        const saved = original.save();
        receive(original, input("turn-other", "Another visit"));
        const restored = new ThreadTranscript([], saved);

        receive(restored,
          { ...at("turn-cached", 4), event: "delta", stream_id: "answer-cached", text: "First" },
          { ...at("turn-cached", 6), event: "reasoning_delta", text: "Continue." },
          { ...at("turn-cached", 7), event: "reasoning_end" },
          { ...at("turn-cached", 8), event: "delta", stream_id: "answer-cached", text: " second" },
        );

        expect(restored.messages).toHaveLength(4);
        expect(restored.messages.slice(0, 2).map((row) => row.content)).toEqual(["Earlier cached question", "Earlier cached answer"]);
        expect(restored.paging).toMatchObject({ beforeCursor: "before-cached-older", hasMoreBefore: true, userMessageOffset: 3 });
        expect(restored.messages.at(-1)).toMatchObject({
          id: sharedId, content: "First second", reasoning: "Plan.\n\nContinue.",
        });
        expect(restored.messages.some((row) => row.turnId === "turn-other")).toBe(false);
      }
    });

    it("adopts the first page cursor without counting buffered prompts twice", () => {
      const thread = new ThreadTranscript();
      const previous = input("previous", "Previous question");
      const current = input("current", "Current question");
      receive(thread, previous, current);
      const latest = history([current], {
        page: { before_cursor: "before-current", has_more_before: true, user_message_offset: 2 },
      });
      expect(thread.accept(latest, thread.begin("initial"))).toBe(true);
      expect(thread.paging).toMatchObject({ beforeCursor: "before-current", hasMoreBefore: true, userMessageOffset: 1 });

      const older = history([input("first", "First question"), previous]);
      expect(thread.accept(older, thread.begin("older"))).toBe(true);
      expect(thread.accept(latest, thread.begin("latest"))).toBe(true);
      expect(thread.paging).toMatchObject({ beforeCursor: null, hasMoreBefore: false, userMessageOffset: 0 });
      expect(thread.messages.map((row) => row.content)).toEqual(["First question", "Previous question", "Current question"]);
    });

    it("preserves older pagination frontiers, rejects stale reset tickets, reports stalled cursors, and retains post-request tails", () => {
      {
        nextId = 0;
        const thread = new ThreadTranscript();
        const latest = [
          input("turn-second", "Second question"),
          { ...at("turn-second", 2), event: "message", text: "Second answer" },
          { ...at("turn-second", 3), event: "turn_end" },
        ] satisfies ThreadProjectionEvent[];
        expect(thread.accept(history(latest, {
          page: { before_cursor: "before-second", has_more_before: true, user_message_offset: 1 },
        }), thread.begin("initial"))).toBe(true);
        expect(thread.accept(history([
          input("turn-first", "First question"),
          { ...at("turn-first", 2), event: "message", text: "First answer" },
          { ...at("turn-first", 3), event: "turn_end" },
        ], { page: { before_cursor: "before-first", has_more_before: false, user_message_offset: 0 } }), thread.begin("older"))).toBe(true);

        expect(thread.accept(history(latest, {
          page: { before_cursor: "before-second", has_more_before: true, user_message_offset: 1 },
        }), thread.begin("latest"))).toBe(true);

        expect(thread.messages.map((row) => row.content)).toEqual([
          "First question", "First answer", "Second question", "Second answer",
        ]);
        expect(thread.paging).toMatchObject({ beforeCursor: "before-first", hasMoreBefore: false, userMessageOffset: 0 });
      }

      {
        nextId = 0;
        const thread = new ThreadTranscript();
        expect(thread.accept(history([
          input("turn-canonical-old", "Old window"),
          { ...at("turn-canonical-old", 2), event: "message", text: "Old answer" },
          { ...at("turn-canonical-old", 3), event: "turn_end" },
        ], { page: { before_cursor: "before-old", has_more_before: true, user_message_offset: 4 } }), thread.begin("initial"))).toBe(true);
        const older = thread.begin("older");
        const refresh = thread.begin("latest");
        expect(thread.accept(history([
          input("turn-canonical-new", "New window"),
          { ...at("turn-canonical-new", 2), event: "message", text: "New answer" },
          { ...at("turn-canonical-new", 3), event: "turn_end" },
        ], { page: { before_cursor: "before-reset", has_more_before: true, user_message_offset: 9 } }), refresh)).toBe(true);
        const accepted = thread.messages;

        expect(thread.accept(history([
          input("turn-too-old", "Stale older question"),
          { ...at("turn-too-old", 2), event: "message", text: "Stale older answer" },
        ], { page: { before_cursor: "before-stale", has_more_before: false, user_message_offset: 0 } }), older)).toBe(false);

        expect(thread.messages).toEqual(accepted);
        expect(thread.paging).toMatchObject({ beforeCursor: "before-reset", hasMoreBefore: true, userMessageOffset: 9 });
      }

      {
        nextId = 0;
        const thread = new ThreadTranscript();
        const events = [
          input("turn-stalled", "Question"),
          { ...at("turn-stalled", 2), event: "message", text: "Answer" },
          { ...at("turn-stalled", 3), event: "turn_end" },
        ] satisfies ThreadProjectionEvent[];
        expect(thread.accept(history(events, {
          page: { before_cursor: "same-cursor", has_more_before: true, user_message_offset: 6 },
        }), thread.begin("initial"))).toBe(true);
        const accepted = thread.messages;

        expect(thread.accept(history(events, {
          page: { before_cursor: "same-cursor", has_more_before: true, user_message_offset: 4 },
        }), thread.begin("older"))).toBe(false);

        expect(thread.messages).toEqual(accepted);
        expect(thread.paging).toMatchObject({
          beforeCursor: "same-cursor", hasMoreBefore: true, userMessageOffset: 6, loadingOlder: false,
        });
        expect(thread.paging.olderError).toEqual(expect.any(String));
        expect(thread.paging.olderError).not.toBe("");
      }

      {
        nextId = 0;
        const thread = new ThreadTranscript();
        const old = history([
          input("turn-settled", "Settled question"),
          { ...at("turn-settled", 2), event: "message", text: "Settled answer" },
          { ...at("turn-settled", 3), event: "turn_end" },
        ]);
        expect(thread.accept(old, thread.begin("initial"))).toBe(true);
        const refresh = thread.begin("latest");
        receive(thread,
          input("turn-new-input", "New question"),
          { ...at("turn-new-input", 2), event: "delta", stream_id: "answer-new-input", text: "New live" },
        );
        const foregroundId = thread.messages.at(-1)?.id;

        expect(thread.accept(old, refresh)).toBe(true);
        expect(thread.messages.map((row) => row.content)).toEqual([
          "Settled question", "Settled answer", "New question", "New live",
        ]);
        receive(thread, { ...at("turn-new-input", 3), event: "delta", stream_id: "answer-new-input", text: " tail" });
        expect(thread.messages.at(-1)).toMatchObject({ id: foregroundId, content: "New live tail" });
      }

      {
        nextId = 0;
        const thread = new ThreadTranscript();
        expect(thread.accept(history([input("turn-fork-first", "First question")]), thread.begin("initial"))).toBe(true);
        receive(thread,
          { ...at("turn-fork-first", 2), event: "message", text: "First live answer" },
          input("turn-fork-second", "Second question"),
        );

        expect(thread.accept(history([
          input("turn-fork-first", "First question"),
          input("turn-fork-second", "Second question"),
        ]), thread.begin("latest"))).toBe(true);
        expect(thread.messages.map((row) => row.content)).toEqual([
          "First question", "First live answer", "Second question",
        ]);
      }
    });

    it("guards disjoint window resets, retires old window metadata, and rejects unauthorized continuations", () => {
      {
        nextId = 0;
        const thread = new ThreadTranscript();
        expect(thread.accept(history([
          { chat_id: "hydration-chat", event: "message", projection_id: "old-canonical", text: "Old canonical row" },
        ]), thread.begin("initial"))).toBe(true);
        const refresh = thread.begin("latest");
        receive(thread, { ...at("turn-unanchored-tail", 2), event: "message", text: "Received durable tail" });

        expect(thread.accept(history([
          { chat_id: "hydration-chat", event: "message", projection_id: "disjoint-canonical", text: "Disjoint canonical row" },
        ]), refresh)).toBe(false);
        expect(thread.messages.map((row) => row.content)).toEqual(["Old canonical row", "Received durable tail"]);
      }

      {
        nextId = 0;
        const thread = new ThreadTranscript();
        expect(thread.accept(history([
          input("turn-retired", "Old cached window"),
          { ...at("turn-retired", 2), event: "stream_end", stream_id: "answer-retired", text: "Old answer" },
          { ...at("turn-retired", 3), event: "turn_end" },
        ], { page: { before_cursor: "before-retired", has_more_before: true, user_message_offset: 4 } }), thread.begin("initial"))).toBe(true);
        const older = thread.begin("older");
        const refresh = thread.begin("latest");
        receive(thread,
          input("turn-post-request", "New input"),
          { ...at("turn-post-request", 2), event: "delta", stream_id: "answer-post-request", text: "Live" },
        );
        const foregroundId = thread.messages.at(-1)?.id;

        expect(thread.accept(history([
          input("turn-revalidated", "New canonical window"),
          { ...at("turn-revalidated", 2), event: "message", text: "Canonical answer" },
          { ...at("turn-revalidated", 3), event: "turn_end" },
        ], { page: { before_cursor: "before-revalidated", has_more_before: true, user_message_offset: 9 } }), refresh)).toBe(true);
        expect(thread.messages.map((row) => row.content)).toEqual([
          "New canonical window", "Canonical answer", "New input", "Live",
        ]);
        expect(thread.paging).toMatchObject({ beforeCursor: "before-revalidated", hasMoreBefore: true, userMessageOffset: 9 });
        receive(thread, { ...at("turn-post-request", 3), event: "delta", stream_id: "answer-post-request", text: " tail" });
        expect(thread.messages.at(-1)).toMatchObject({ id: foregroundId, content: "Live tail" });
        expect(thread.accept(history([], { page: { before_cursor: null, has_more_before: false } }), older)).toBe(false);

        const saved = thread.save();
        expect(Array.from(saved.boundaries.keys())).not.toContain(JSON.stringify(["turn-retired", "answer", "answer-retired"]));
        expect(Array.from(saved.knownTurns).sort()).toEqual(["turn-post-request", "turn-revalidated"]);
        expect(Array.from(saved.installed.keys())).toEqual(["turn-revalidated"]);
        expect(saved.units.every((unit) => !unit.members.has("turn-retired"))).toBe(true);
        const restored = new ThreadTranscript([], saved);
        receive(restored, { ...at("turn-post-request", 4), event: "delta", stream_id: "answer-post-request", text: " restored" });
        expect(restored.messages.at(-1)).toMatchObject({ id: foregroundId, content: "Live tail restored" });
      }

      {
        nextId = 0;
        const thread = new ThreadTranscript();
        expect(thread.accept(history([
          input("turn-before-request", "Question"),
          { ...at("turn-before-request", 3), event: "stream_end", stream_id: "answer-before-request", text: "Installed", resuming: true, merge_next: true },
        ]), thread.begin("initial"))).toBe(true);
        const foregroundId = thread.messages.at(-1)?.id;
        const refresh = thread.begin("latest");
        receive(thread, { ...at("turn-before-request", 4), event: "delta", stream_id: "answer-before-request", text: " live" });

        expect(thread.accept(history([
          input("turn-disjoint", "Disjoint question"),
          { ...at("turn-disjoint", 2), event: "message", text: "Disjoint answer" },
        ]), refresh)).toBe(false);
        expect(thread.messages.map((row) => row.content)).toEqual(["Question", "Installed live"]);
        receive(thread, { ...at("turn-before-request", 5), event: "delta", stream_id: "answer-before-request", text: " continues" });
        expect(thread.messages.at(-1)).toMatchObject({ id: foregroundId, content: "Installed live continues" });
      }

      {
        nextId = 0;
        const thread = new ThreadTranscript();
        for (let index = 0; index < 4; index++) {
          const turn = `turn-window-${index}`;
          expect(thread.accept(history([
            input(turn, "Question"),
            { ...at(turn, 2), event: "stream_end", stream_id: `answer-${index}`, text: "Answer" },
            { ...at(turn, 3), event: "turn_end" },
          ], { completed_turn_ids: [turn] }), thread.begin(index === 0 ? "initial" : "latest"))).toBe(true);
        }

        expect(thread.messages).toHaveLength(2);
        const saved = thread.save();
        expect(Array.from(saved.projection.closedTurnIds)).toEqual(["turn-window-3"]);
        expect(Array.from(saved.knownTurns)).toEqual(["turn-window-3"]);
        expect(Array.from(saved.installed.keys())).toEqual(["turn-window-3"]);
        expect(saved.units.every((unit) => Array.from(unit.members.keys()).every((turn) => turn === "turn-window-3"))).toBe(true);
      }
    });

    it("pages across multi-page fragment gaps and loads missing prefixes before adopting conflicting snapshots or canonical messages", () => {
      {
        nextId = 0;
        const events: ThreadProjectionEvent[] = [
          input("growing", "Question"),
          ...["B", "C", "D", "E", "F"].map((text, index) => ({
            ...at("growing", index + 2), event: "message" as const, text,
          })),
        ];
        const fragment = (start: number, end: number) => history(events.slice(start, end), {
          active_turn_id: "growing",
          page: { history_generation: "generation", record_range: { turn: 0, start, end },
            before_cursor: start ? `before-${start}` : null, has_more_before: start > 0, truncated_oversized_turn: true },
        });
        const initial = new ThreadTranscript();
        expect(initial.accept(fragment(1, 3), initial.begin("initial"))).toBe(true);
        const thread = new ThreadTranscript([], initial.save());
        const staleOlder = thread.begin("older");
        expect(thread.accept(fragment(4, 6), thread.begin("initial"))).toBe(true);
        expect(thread.messages.map((row) => row.content)).toEqual(["E", "F"]);
        expect(thread.hasPendingFragmentGap).toBe(false);
        expect(thread.paging).toMatchObject({ beforeCursor: "before-4", hasMoreBefore: true });
        expect(thread.accept(fragment(0, 1), staleOlder)).toBe(false);
        expect(thread.paging.beforeCursor).toBe("before-4");

        expect(thread.accept(fragment(2, 4), thread.begin("older"))).toBe(true);
        expect(thread.messages.map((row) => row.content)).toEqual(["B", "C", "D", "E", "F"]);
        expect(thread.paging.beforeCursor).toBe("before-1");
        expect(thread.accept(fragment(0, 1), thread.begin("older"))).toBe(true);
        expect(thread.messages.map((row) => row.content)).toEqual(["Question", "B", "C", "D", "E", "F"]);
        expect(thread.paging.hasMoreBefore).toBe(false);
      }

      {
        nextId = 0;
        const events: ThreadProjectionEvent[] = [
          input("gap-live", "Question"),
          ...[[2, "B"], [3, "C"], [5, "E"], [6, "F"], [7, "G"], [8, "H"], [9, "I"]].map(([seq, text]) => ({
            ...at("gap-live", seq as number), event: "delta" as const, stream_id: "wire", text: text as string,
          })),
        ];
        const fragment = (start: number, end: number) => history(events.slice(start, end), {
          active_turn_id: "gap-live",
          page: { history_generation: "generation", record_range: { turn: 0, start, end },
            before_cursor: start ? `before-${start}` : null, has_more_before: start > 0, truncated_oversized_turn: true },
        });
        const thread = new ThreadTranscript();
        expect(thread.accept(fragment(1, 3), thread.begin("initial"))).toBe(true);
        receive(thread, { ...at("gap-live", 4), event: "delta", stream_id: "wire", text: "D" });
        const staleOlder = thread.begin("older");
        const staleLatest = thread.begin("latest");
        expect(thread.accept(fragment(6, 8), thread.begin("latest"))).toBe(true);
        expect(thread.messages.map((row) => row.content)).toEqual(["BCD"]);
        expect(thread.hasPendingFragmentGap).toBe(true);
        expect(thread.paging).toMatchObject({ beforeCursor: "before-6", hasMoreBefore: true, error: null });
        expect(thread.accept(fragment(0, 1), staleOlder)).toBe(false);
        expect(thread.accept(fragment(1, 3), staleLatest)).toBe(false);
        expect(thread.accept(fragment(4, 6), thread.begin("older"))).toBe(true);
        expect(thread.messages.map((row) => row.content)).toEqual(["BCD"]);
        expect(thread.paging.beforeCursor).toBe("before-4");

        const restored = new ThreadTranscript([], thread.save());
        expect(restored.hasPendingFragmentGap).toBe(true);
        expect(restored.accept(fragment(2, 4), restored.begin("older"))).toBe(true);
        expect(restored.hasPendingFragmentGap).toBe(false);
        expect(restored.messages.map((row) => row.content)).toEqual(["BCDEFGHI"]);
        expect(restored.accept(fragment(0, 2), restored.begin("older"))).toBe(true);
        expect(restored.messages.map((row) => row.content)).toEqual(["Question", "BCDEFGHI"]);
        receive(restored, { ...at("gap-live", 10), event: "delta", stream_id: "wire", text: "J" });
        expect(restored.messages.at(-1)?.content).toBe("BCDEFGHIJ");
      }

      {
        nextId = 0;
        const turn = "gap-snapshot-conflict";
        const chunk = (seq: number, text: string): ThreadProjectionEvent => ({ ...at(turn, seq), event: "delta", text });
        const fragment = (start: number, end: number, events: ThreadProjectionEvent[], completed = false) => history(events, {
          active_turn_id: completed ? null : turn,
          completed_turn_ids: completed ? [turn] : [],
          page: { history_generation: "generation", record_range: { turn: 0, start, end },
            before_cursor: start ? `before-${start}` : null, has_more_before: start > 0, truncated_oversized_turn: true },
        });
        const thread = new ThreadTranscript();
        expect(thread.accept(fragment(1, 3, [chunk(2, "B"), chunk(3, "C")]), thread.begin("initial"))).toBe(true);
        receive(thread, chunk(4, "![image](images/photo.png)"));
        expect(thread.accept(fragment(6, 8, [
          { ...at(turn, 8), event: "stream_end", text: "BC![image](/api/media/signed.png)EFG" },
          { ...at(turn, 9), event: "turn_end" },
        ], true), thread.begin("latest"))).toBe(true);
        receive(thread, chunk(5, "E"));

        expect(thread.accept(fragment(3, 6, [chunk(5, "E"), chunk(6, "F"), chunk(7, "G")]), thread.begin("older"))).toBe(true);
        expect(thread.paging.olderError).toBeNull();
        expect(thread.paging.beforeCursor).toBe("before-1");
        expect(thread.hasPendingFragmentGap).toBe(true);
        expect(thread.messages.map((row) => row.content)).toEqual(["BC![image](images/photo.png)E"]);
        expect(thread.save().live.map(({ event }) => event.turn_seq)).toEqual([4, 5]);
        expect(thread.accept(fragment(0, 1, [input(turn, "Question")]), thread.begin("older"))).toBe(true);
        expect(thread.messages.map((row) => row.content)).toEqual(["Question", "BC![image](/api/media/signed.png)EFG"]);
        expect(thread.hasPendingFragmentGap).toBe(false);
        expect(thread.save().live).toEqual([]);
      }

      {
        nextId = 0;
        const turn = "gap-message-conflict";
        const chunk = (seq: number, text: string): ThreadProjectionEvent => ({ ...at(turn, seq), event: "delta", stream_id: "wire", text });
        const fragment = (start: number, end: number, events: ThreadProjectionEvent[], completed = false) => history(events, {
          active_turn_id: completed ? null : turn,
          completed_turn_ids: completed ? [turn] : [],
          page: { history_generation: "generation", record_range: { turn: 0, start, end },
            before_cursor: start ? `before-${start}` : null, has_more_before: start > 0, truncated_oversized_turn: true },
        });
        const thread = new ThreadTranscript();
        expect(thread.accept(fragment(1, 3, [chunk(2, "B"), chunk(3, "C")]), thread.begin("initial"))).toBe(true);
        receive(thread, chunk(4, "D"));
        expect(thread.accept(fragment(6, 8, [
          { ...at(turn, 8), event: "message", text: "Canonical answer" },
          { ...at(turn, 9), event: "turn_end" },
        ], true), thread.begin("latest"))).toBe(true);
        receive(thread, chunk(5, "E"));

        expect(thread.accept(fragment(3, 6, [chunk(5, "E"), chunk(6, "F"), chunk(7, "G")]), thread.begin("older"))).toBe(true);
        expect(thread.paging.olderError).toBeNull();
        expect(thread.hasPendingFragmentGap).toBe(true);
        expect(thread.messages.map((row) => row.content)).toEqual(["BCDE"]);
        expect(thread.save().live.map(({ event }) => event.turn_seq)).toEqual([4, 5]);
        expect(thread.accept(fragment(0, 1, [input(turn, "Question")]), thread.begin("older"))).toBe(true);
        expect(thread.messages.map((row) => row.content)).toEqual(["Question", "Canonical answer"]);
        expect(thread.hasPendingFragmentGap).toBe(false);
        expect(thread.save().live).toEqual([]);
      }
    });

    it("orders injected session inputs, keeps late unpersisted tools, deduplicates sliding pages, and withdraws recovered answers", () => {
      for (const order of ["before", "after"] as const) {
        nextId = 0;
        const thread = new ThreadTranscript();
        const turn = "injected-fragment";
        const prefix: ThreadProjectionEvent[] = [input(turn, "Question"),
          { ...at(turn, 2), event: "message", kind: "progress", text: "Working" }];
        const provenance = { message_id: "injected", session: { id: "handle_0123456789abcdef0123456789abcdef", name: "mira" } };
        const injected: ThreadProjectionEvent = { chat_id: "hydration-chat", event: "user_message", starts_turn: false,
          text: "Please review", provenance: { session_message: provenance }, projection_id: "injected-record" };
        const fragment = (events: ThreadProjectionEvent[], end: number) => history(events, { active_turn_id: turn,
          page: { record_range: { turn: 0, start: 0, end }, truncated_oversized_turn: true } });
        expect(thread.accept(fragment(prefix, 2), thread.begin("initial")), order).toBe(true);
        const admit = () => {
          const row: UIMessage = { id: "session-message:injected", role: "user", content: "Please review", createdAt: NOW, sessionMessage: provenance };
          thread.projection = { ...thread.projection, messages: [...thread.messages, row] };
          thread.registerInput(row);
        };
        const output = () => receive(thread,
          { ...at(turn, 3), event: "model_request", request_id: "new-request", run_id: turn, sequence: 2, phase: "started" },
          { ...at(turn, 4), event: "delta", stream_id: "new-wire", text: "Answer" });
        if (order === "before") { admit(); output(); } else { output(); admit(); }
        expect(thread.accept(fragment([...prefix, injected], 3), thread.begin("latest")), order).toBe(true);
        const body = thread.messages.filter((message) => message.role === "user" || message.kind !== "trace").map((message) => message.content);
        expect(body, order).toEqual(order === "before" ? ["Question", "Please review", "Answer"] : ["Question", "Answer", "Please review"]);
        if (order === "before") {
          receive(thread, { ...at(turn, 5), event: "delta", stream_id: "new-wire", text: " continued" });
          expect(thread.messages.at(-1)?.content, order).toBe("Answer continued");
        }
      }

      {
        nextId = 0;
        const thread = new ThreadTranscript();
        const turn = "late-history-tool";
        const answer: ThreadProjectionEvent = { ...at(turn, 5), event: "stream_end", stream_id: "wire", text: "Answer" };
        expect(thread.accept(history([answer,
          { ...at(turn, 6), event: "turn_end" }], { completed_turn_ids: [turn],
          page: { record_range: { turn: 0, start: 3, end: 5 }, before_cursor: "before", has_more_before: true } }), thread.begin("initial"))).toBe(true);
        receive(thread, { ...at(turn, 4), event: "message", kind: "tool_hint", text: "read_file()" });
        const tool = thread.messages.find((message) => message.kind === "trace")!;
        expect(tool.turnId).toBe(turn);
        expect(thread.messages.indexOf(tool)).toBeLessThan(thread.messages.findIndex((message) => message.content === "Answer"));
        expect(thread.messages.at(-1)?.content).toBe("Answer");
        expect(thread.projection.closedTurnIds.has(turn)).toBe(true);
      }

      {
        nextId = 0;
        const records = Array.from({ length: 28 }, (_, position): ThreadProjectionEvent | null =>
          position % 7 === 0 ? null : { chat_id: "hydration-chat", event: "message",
            projection_id: `raw-record-${position}`, text: position % 2 ? "same" : "other" });
        const fragment = (start: number) => history(records.slice(start, start + 5).filter((event): event is ThreadProjectionEvent => !!event), {
          page: { history_generation: "generation", record_range: { turn: 0, start, end: start + 5 },
            before_cursor: `before-${start}`, has_more_before: true, truncated_oversized_turn: true },
        });
        const thread = new ThreadTranscript();
        for (let start = 1; start <= 23; start++) {
          expect(thread.accept(fragment(start), thread.begin(start === 1 ? "initial" : "latest"))).toBe(true);
        }
        const expected = records.slice(1, 28).filter((event): event is ThreadProjectionEvent => !!event);
        expect(thread.messages.map((row) => row.content)).toEqual(expected.map((event) => "text" in event ? event.text : ""));
        const stored = thread.save().fragments.flatMap((page) => page.events.map((event) => event.projection_id));
        expect(stored).toEqual(expected.map((event) => event.projection_id));
        expect(new Set(stored).size).toBe(stored.length);
      }

      for (const { position, gap } of [{ position: 1, gap: false }, { position: 2, gap: false }, { position: 2, gap: true }]) {
        nextId = 0;
        const label = JSON.stringify({ position, gap });
        const thread = new ThreadTranscript();
        const partial: ThreadProjectionEvent = { ...at("recovery", position + 1), event: "stream_end", stream_id: "old-answer", text: "Partial answer" };
        const reasoning: ThreadProjectionEvent = { ...at("recovery", 4), event: "reasoning_end", text: "Retained reasoning" };
        const tool: ThreadProjectionEvent = { ...at("recovery", 5), event: "message", kind: "tool_hint", text: "read_file()" };
        const active = history([partial, reasoning, tool], { active_turn_id: "recovery",
          page: { history_generation: "generation", record_range: { turn: 0, start: 1, end: 4001 },
            before_cursor: "before-1", has_more_before: true, truncated_oversized_turn: true } });
        const recovered = history([...(gap ? [] : [reasoning, tool]),
          { chat_id: "hydration-chat", turn_id: "recovery", event: "message", text: "Correct final answer", projection_id: "canonical-recovery" },
          { ...at("recovery", gap ? 12000 : 4002), event: "turn_end" },
        ], { completed_turn_ids: ["recovery"],
          page: { history_generation: "generation", record_range: { turn: 0, start: gap ? 6002 : 2, end: gap ? 10002 : 4002 }, recovered_answers: true,
            before_cursor: gap ? "before-6002" : "before-2", has_more_before: true, truncated_oversized_turn: true } });
        expect(thread.accept(active, thread.begin("initial")), label).toBe(true);
        if (gap) receive(thread, { ...at("recovery", 9000), event: "delta", stream_id: "unpersisted", text: "Unconfirmed live tail" });
        let restored = new ThreadTranscript([], thread.save());
        expect(restored.accept(recovered, restored.begin("latest")), label).toBe(true);
        if (gap) {
          restored = new ThreadTranscript([], restored.save());
          expect(restored.accept(history([], {
            page: { history_generation: "generation", record_range: { turn: 0, start: 4001, end: 6002 }, before_cursor: "before-4001", has_more_before: true },
          }), restored.begin("older")), label).toBe(true);
        }
        const reopened = new ThreadTranscript();
        expect(reopened.accept(recovered, reopened.begin("initial")), label).toBe(true);
        const answers = (owner: ThreadTranscript) => owner.messages.filter((row) => row.role === "assistant" && row.kind !== "trace" && row.content).map((row) => row.content);
        const expected = [...(gap ? ["Unconfirmed live tail"] : []), ...answers(reopened)];
        expect(answers(reopened), label).toEqual(["Correct final answer"]);
        expect(answers(restored), label).toEqual(expected);
        expect(restored.messages.filter((row) => row.reasoning).map((row) => row.reasoning), label).toEqual(["Retained reasoning"]);
        expect(restored.messages.filter((row) => row.kind === "trace").map((row) => row.content), label).toEqual(["read_file()"]);
        expect(restored.accept(history([input("recovery", "Question")], {
          page: { history_generation: "generation", record_range: { turn: 0, start: 0, end: 2 }, before_cursor: null, has_more_before: false },
        }), restored.begin("older")), label).toBe(true);
        expect(answers(restored), label).toEqual(expected);
        expect(restored.messages.filter((row) => row.role === "user").map((row) => row.content), label).toEqual(["Question"]);
      }
    });

    it("reprojects adjacent turn pages, orders tool fragments, prunes persisted live records, and projects temporary output without a journal", () => {
      {
        nextId = 0;
        const events: ThreadProjectionEvent[] = [
          input("long-turn", "Question"),
          { ...at("long-turn", 2), event: "reasoning_end", text: "Earlier reasoning" },
          { ...at("long-turn", 3), event: "stream_end", stream_id: "long-answer", text: "First", resuming: true, merge_next: true },
          { ...at("long-turn", 4), event: "message", kind: "progress", text: "tool()" },
          { ...at("long-turn", 5), event: "stream_end", stream_id: "long-answer", text: "First second" },
          { ...at("long-turn", 6), event: "turn_end" },
        ];
        const complete = new ThreadTranscript();
        expect(complete.accept(history(events, { completed_turn_ids: ["long-turn"] }), complete.begin("initial"))).toBe(true);

        const thread = new ThreadTranscript();
        expect(thread.accept(history(events.slice(3), {
          completed_turn_ids: ["long-turn"],
          page: { before_cursor: "inside-turn", has_more_before: true, truncated_oversized_turn: true,
            record_range: { turn: 0, start: 3, end: 6 } },
        }), thread.begin("initial"))).toBe(true);
        expect(thread.accept(history(events.slice(0, 3), {
          page: { before_cursor: null, has_more_before: false, truncated_oversized_turn: true,
            record_range: { turn: 0, start: 0, end: 3 } },
        }), thread.begin("older"))).toBe(true);

        const visible = (value: ThreadTranscript) => value.messages.map((row) => ({
          role: row.role, kind: row.kind, content: row.content, reasoning: row.reasoning, traces: row.traces,
        }));
        expect(visible(thread)).toEqual(visible(complete));
        expect(thread.paging.hasMoreBefore).toBe(false);
      }

      {
        nextId = 0;
        const thread = new ThreadTranscript();
        const question = input("long-tool", "Question");
        const a: ThreadProjectionEvent = { ...at("long-tool", 2), event: "delta", stream_id: "wire", text: "A" };
        const b: ThreadProjectionEvent = { ...at("long-tool", 3), event: "delta", stream_id: "wire", text: "B" };
        const tool: ThreadProjectionEvent = { ...at("long-tool", 4), event: "message", kind: "progress", text: "tool()" };
        const c: ThreadProjectionEvent = { ...at("long-tool", 5), event: "delta", stream_id: "wire", text: "C" };
        expect(thread.accept(history([b], { active_turn_id: "long-tool", has_pending_tool_calls: true,
          page: { before_cursor: "inside", has_more_before: true, truncated_oversized_turn: true,
            record_range: { turn: 0, start: 2, end: 3 } } }), thread.begin("initial"))).toBe(true);
        const read = thread.begin("older");
        receive(thread, tool, c);
        expect(thread.accept(history([question, a], {
          page: { before_cursor: null, has_more_before: false, truncated_oversized_turn: true,
            record_range: { turn: 0, start: 0, end: 2 } } }), read)).toBe(true);
        const expected = new ThreadTranscript();
        expect(expected.accept(history([question, a, b, tool, c], { active_turn_id: "long-tool", has_pending_tool_calls: true }),
          expected.begin("initial"))).toBe(true);
        const visible = (value: ThreadTranscript) => value.messages.map((row) => ({
          role: row.role, kind: row.kind, content: row.content, reasoning: row.reasoning, traces: row.traces,
        }));
        expect(visible(thread)).toEqual(visible(expected));
        receive(thread, { ...at("long-tool", 6), event: "delta", stream_id: "wire", text: "D" });
        expect(thread.messages.at(-1)?.content).toBe("CD");
      }

      {
        nextId = 0;
        const thread = new ThreadTranscript();
        const delta = (seq: number): ThreadProjectionEvent => ({
          ...at("journal", seq), event: "delta", stream_id: "wire", text: String(seq),
        });
        const fragment = (end: number) => history(Array.from({ length: end - 1 }, (_, index) => delta(index + 2)), {
          active_turn_id: "journal",
          page: { history_generation: "generation", record_range: { turn: 0, start: 1, end },
            before_cursor: "before-1", has_more_before: true, truncated_oversized_turn: true },
        });
        expect(thread.accept(fragment(2), thread.begin("initial"))).toBe(true);
        receive(thread, delta(3));
        for (let seq = 3; seq <= 12; seq++) {
          receive(thread, delta(seq + 1));
          expect(thread.accept(fragment(seq), thread.begin("latest"))).toBe(true);
          expect(thread.save().live.map(({ event }) => event.turn_seq)).toEqual([seq + 1]);
          expect(thread.messages.at(-1)?.content).toBe(Array.from({ length: seq }, (_, index) => String(index + 2)).join(""));
        }
      }

      {
        nextId = 0;
        const thread = new ThreadTranscript([], undefined, { recordLiveContributions: false });
        for (let seq = 1; seq <= 200; seq++) {
          receive(thread, { ...at("temporary", seq), event: "delta", stream_id: "wire", text: "x" });
        }
        expect(thread.messages.at(-1)?.content).toBe("x".repeat(200));
        expect(thread.save().live).toHaveLength(0);
        const restored = new ThreadTranscript([], thread.save(), { recordLiveContributions: false });
        receive(restored, { ...at("temporary", 201), event: "delta", stream_id: "wire", text: "y" });
        expect(restored.messages.at(-1)?.content).toBe(`${"x".repeat(200)}y`);
        expect(restored.save().live).toHaveLength(0);
      }
    });

    it("retires covered live chunks across completed turns, cumulative snapshots, legacy text, partial coverage, and live batches", () => {
      {
        nextId = 0;
        const thread = new ThreadTranscript();
        const persisted: ThreadProjectionEvent[] = [];
        const completed: string[] = [];
        for (let index = 0; index < 6; index++) {
          const turn = `ordinary-${index}`;
          const stream_id = `ordinary-wire-${index}`;
          const question = input(turn, `Question ${index}`);
          const a: ThreadProjectionEvent = { ...at(turn, 2), event: "delta", stream_id, text: "First " };
          const b: ThreadProjectionEvent = { ...at(turn, 3), event: "delta", stream_id, text: "second" };
          const end: ThreadProjectionEvent = { ...at(turn, 4), event: "stream_end", stream_id };
          const done: ThreadProjectionEvent = { ...at(turn, 5), event: "turn_end" };
          const read = thread.begin(index ? "latest" : "initial");
          receive(thread, question, a, b, end, done);
          persisted.push(question, { ...end, text: "First second" }, done);
          completed.push(turn);
          expect(thread.accept(history(persisted, { completed_turn_ids: [...completed] }), read)).toBe(true);
          expect(thread.save().live).toHaveLength(0);
        }
        expect(thread.messages.filter((row) => row.role === "assistant").map((row) => row.content))
          .toEqual(Array(6).fill("First second"));
      }

      {
        nextId = 0;
        const thread = new ThreadTranscript();
        const question = input("attach", "Question");
        const read = thread.begin("initial");
        const snapshot = { ...at("attach", 4), event: "delta" as const, stream_id: "wire", text_from_seq: 2, text: "ABC" };
        const tail = { ...at("attach", 5), event: "delta" as const, stream_id: "wire", text: "D" };
        receive(thread, { ...snapshot, turn_seq: 3, text: "AB" }, snapshot, tail);
        expect(thread.accept(history([question], { active_turn_id: "attach" }), read)).toBe(true);
        expect(thread.messages.map((row) => row.content)).toEqual(["Question", "ABCD"]);
        expect(thread.messages.at(-1)?.projectionStartSeq).toBe(2);
        expect(thread.save().live.map(({ event }) => event.turn_seq)).toEqual([4, 5]);
        const end = { ...at("attach", 6), event: "stream_end" as const, stream_id: "wire", text_from_seq: 2, text: "ABCD" };
        expect(thread.accept(history([question, end]), thread.begin("latest"))).toBe(true);
        receive(thread, snapshot);
        expect(thread.messages.map((row) => row.content)).toEqual(["Question", "ABCD"]);
        expect(thread.save().live).toHaveLength(0);
      }

      {
        nextId = 0;
        const thread = new ThreadTranscript();
        const question = input("ordinary-resume", "Question");
        const a: ThreadProjectionEvent = { ...at("ordinary-resume", 2), event: "delta", stream_id: "wire", text: "A" };
        const first: ThreadProjectionEvent = { ...at("ordinary-resume", 3), event: "stream_end", stream_id: "wire",
          text_from_seq: 2, resuming: true, merge_next: true };
        receive(thread, question, a, first);
        expect(thread.accept(history([question, { ...first, text: "A" }]), thread.begin("initial"))).toBe(true);
        expect(thread.save().live).toHaveLength(0);
        const b: ThreadProjectionEvent = { ...at("ordinary-resume", 4), event: "delta", stream_id: "wire", text: "B" };
        const last: ThreadProjectionEvent = { ...at("ordinary-resume", 5), event: "stream_end", stream_id: "wire", text_from_seq: 2 };
        const done: ThreadProjectionEvent = { ...at("ordinary-resume", 6), event: "turn_end" };
        receive(thread, b, last, done);
        expect(thread.accept(history([question, { ...first, text: "A" }, { ...last, text: "AB" }, done], {
          completed_turn_ids: ["ordinary-resume"],
        }), thread.begin("latest"))).toBe(true);
        expect(thread.messages.at(-1)?.content).toBe("AB");
        expect(thread.save().live).toHaveLength(0);
      }

      {
        nextId = 0;
        const thread = new ThreadTranscript();
        const question = input("ordinary-tool", "Question");
        const a: ThreadProjectionEvent = { ...at("ordinary-tool", 2), event: "delta", stream_id: "wire", text: "A" };
        const tool: ThreadProjectionEvent = { ...at("ordinary-tool", 3), event: "message", kind: "progress", text: "tool()" };
        const b: ThreadProjectionEvent = { ...at("ordinary-tool", 4), event: "delta", stream_id: "wire", text: "B" };
        const end: ThreadProjectionEvent = { ...at("ordinary-tool", 5), event: "stream_end", stream_id: "wire" };
        const done: ThreadProjectionEvent = { ...at("ordinary-tool", 6), event: "turn_end" };
        const read = thread.begin("initial");
        receive(thread, question, a, tool, b, end, done);
        expect(thread.accept(history([question, tool, { ...end, text: "AB" }, done], {
          completed_turn_ids: ["ordinary-tool"],
        }), read)).toBe(true);
        expect(thread.messages.map((row) => row.content)).toEqual(["Question", "tool()", "AB"]);
        expect(thread.save().live).toEqual([]);
      }

      {
        nextId = 0;
        const thread = new ThreadTranscript();
        const turn = "explicit-coverage";
        receive(thread,
          input(turn, "Question"),
          { ...at(turn, 2), event: "reasoning_delta", stream_id: "wire", text: "Unpersisted reasoning" },
          { ...at(turn, 3), event: "delta", stream_id: "wire", text: "![image](local.png)" },
          { ...at(turn, 4), event: "message", kind: "progress", text: "Unpersisted tool" },
          { ...at(turn, 5), event: "delta", stream_id: "other", text: "Other stream" },
        );
        const read = thread.begin("initial");
        receive(thread, { ...at(turn, 7), event: "delta", stream_id: "wire", text: " fresh tail" });
        expect(thread.accept(history([
          { ...at(turn, 6), event: "stream_end", stream_id: "wire", text_from_seq: 3,
            text: "![image](/api/media/signed)", resuming: true, merge_next: true },
        ], { active_turn_id: turn, page: { record_range: { turn: 0, start: 5, end: 6 },
          truncated_oversized_turn: true, has_more_before: true, before_cursor: "older" } }), read)).toBe(true);
        expect(thread.messages.filter((row) => row.streamId === "wire").map((row) => row.content))
          .toEqual(["![image](/api/media/signed) fresh tail"]);
        expect(thread.messages.some((row) => row.reasoning === "Unpersisted reasoning")).toBe(true);
        expect(thread.messages.some((row) => row.content === "Unpersisted tool")).toBe(true);
        expect(thread.messages.some((row) => row.content === "Other stream")).toBe(true);
        expect(thread.save().live.map(({ event }) => event.turn_seq)).toEqual([1, 2, 4, 5, 7]);
        expect(thread.hasPendingFragmentGap).toBe(false);
        expect(thread.paging).toMatchObject({ beforeCursor: "older", hasMoreBefore: true });
      }

      {
        nextId = 0;
        const thread = new ThreadTranscript();
        const events: ThreadProjectionEvent[] = [input("journal-snapshots", "Question")];
        const fragment = () => history(events, {
          active_turn_id: "journal-snapshots",
          page: { history_generation: "generation", record_range: { turn: 1, start: 0, end: events.length },
            before_cursor: "before-turn", has_more_before: true, truncated_oversized_turn: true },
        });
        expect(thread.accept(fragment(), thread.begin("initial"))).toBe(true);
        for (let index = 0; index < 8; index++) {
          const stream_id = `wire-${index}`;
          const text = `piece-${index}`;
          const delta: ThreadProjectionEvent = { ...at("journal-snapshots", index * 2 + 2), event: "delta", stream_id, text };
          const end: ThreadProjectionEvent = { ...at("journal-snapshots", index * 2 + 3), event: "stream_end", stream_id,
            text_from_seq: delta.turn_seq };
          receive(thread, delta, end);
          events.push({ ...end, text });
          expect(thread.accept(fragment(), thread.begin("latest"))).toBe(true);
          expect(thread.save().live).toHaveLength(0);
        }
        expect(thread.messages.filter((row) => row.role === "assistant").map((row) => row.content))
          .toEqual(Array.from({ length: 8 }, (_, index) => `piece-${index}`));
      }

      {
        nextId = 0;
        const thread = new ThreadTranscript();
        const question = input("journal-hole", "Question");
        const c: ThreadProjectionEvent = { ...at("journal-hole", 3), event: "reasoning_delta", text: "C" };
        const end: ThreadProjectionEvent = { ...at("journal-hole", 4), event: "reasoning_end", text: "Earlier C" };
        const e: ThreadProjectionEvent = { ...at("journal-hole", 5), event: "delta", stream_id: "wire", text: "E" };
        const fragment = (events: ThreadProjectionEvent[], endPosition: number) => history(events, {
          active_turn_id: "journal-hole",
          page: { history_generation: "generation", record_range: { turn: 1, start: 0, end: endPosition },
            before_cursor: "before-turn", has_more_before: true, truncated_oversized_turn: true },
        });
        expect(thread.accept(fragment([question], 1), thread.begin("initial"))).toBe(true);
        receive(thread, c, e);
        expect(thread.accept(fragment([question, end], 2), thread.begin("latest"))).toBe(true);
        expect(thread.messages.at(-1)).toMatchObject({ content: "E", reasoning: "C" });
        expect(thread.save().live.map(({ event }) => event.turn_seq)).toEqual([3, 5]);
        const restored = new ThreadTranscript([], thread.save());
        expect(restored.accept(fragment([question, end], 2), restored.begin("latest"))).toBe(true);
        expect(restored.messages.at(-1)).toMatchObject({ content: "E", reasoning: "C" });
        expect(restored.save().live.map(({ event }) => event.turn_seq)).toEqual([3, 5]);
      }

      {
        nextId = 0;
        const thread = new ThreadTranscript();
        const b: ThreadProjectionEvent = { ...at("long-cache", 3), event: "delta", stream_id: "wire", text: "B" };
        const c: ThreadProjectionEvent = { ...at("long-cache", 4), event: "delta", stream_id: "wire", text: "C" };
        const d: ThreadProjectionEvent = { ...at("long-cache", 5), event: "delta", stream_id: "wire", text: "D" };
        const fragment = (events: ThreadProjectionEvent[], start: number, end: number, before: string | null) => history(events, {
          page: { before_cursor: before, has_more_before: before !== null, truncated_oversized_turn: true,
            record_range: { turn: 0, start, end } },
        });
        expect(thread.accept(fragment([b], 2, 3, "inside"), thread.begin("initial"))).toBe(true);
        thread.project({ ...d, text: "CD", projection_receipts: [{ turn_id: "long-cache", ranges: [[4, 5]] }] }, {
          createId: () => "live-batch", now: NOW, startSeq: 4, contributions: [c, d],
        });
        const restored = new ThreadTranscript([], thread.save());
        expect(restored.accept(fragment([b, c], 2, 4, "inside"), restored.begin("latest"))).toBe(true);
        expect(restored.messages.map((row) => row.content)).toEqual(["BCD"]);
        expect(restored.accept(fragment([
          input("long-cache", "Question"),
          { ...at("long-cache", 2), event: "delta", stream_id: "wire", text: "A" },
        ], 0, 2, null), restored.begin("older"))).toBe(true);
        expect(restored.messages.map((row) => row.content)).toEqual(["Question", "ABCD"]);
        receive(restored, { ...at("long-cache", 6), event: "delta", stream_id: "wire", text: "E" });
        expect(restored.messages.at(-1)?.content).toBe("ABCDE");
      }
    });

    it("isolates recreated sessions, respects truncated boundaries, and reconciles signed markdown images and canonical completions", () => {
      for (const delivery of ["history", "live-user", "live-session-input"] as const) {
        nextId = 0;
        const fragment = (generation: string, events: ThreadProjectionEvent[], start: number, end: number, before: string | null) => history(events, {
          page: { history_generation: generation, before_cursor: before, has_more_before: before !== null,
            truncated_oversized_turn: true, record_range: { turn: 0, start, end } },
        });
        const thread = new ThreadTranscript();
        expect(thread.accept(fragment("old", [
          { ...at("same-turn", 3), event: "message", text: "Old tail" },
          { ...at("same-turn", 4), event: "turn_end" },
        ], 2, 4, "old-prefix"), thread.begin("initial")), delivery).toBe(true);
        const question: ThreadProjectionEvent = { ...input("same-turn", "Old question"), input_id: "user:old",
          ...(delivery === "live-session-input" ? { input_id: "session-message:old", provenance: { session_message: {
            message_id: "old", session: { id: "handle_0123456789abcdef0123456789abcdef", name: "mira" },
          } } } : {}) };
        if (delivery !== "history") receive(thread, { ...question, turn_seq: undefined });
        expect(thread.accept(fragment("old", [question,
          { ...at("same-turn", 2), event: "message", text: "Old middle" }], 0, 2, null), thread.begin("older")), delivery).toBe(true);
        expect(thread.accept(fragment("new", [
          { ...at("same-turn", 3), event: "message", text: "New tail" },
          { ...at("same-turn", 4), event: "turn_end" },
        ], 2, 4, "new-prefix"), thread.begin("latest")), delivery).toBe(true);
        expect(thread.messages.map((row) => row.content), delivery).toEqual(["New tail"]);
        expect(thread.accept(fragment("new", [input("same-turn", "New question"),
          { ...at("same-turn", 2), event: "message", text: "New middle" }], 0, 2, null), thread.begin("older")), delivery).toBe(true);
        expect(thread.messages.map((row) => row.content), delivery).toEqual(["New question", "New middle", "New tail"]);
        if (delivery !== "history") {
          receive(thread, { ...question, turn_id: "pending-turn", turn_seq: undefined, input_id: "pending-input", text: "Pending question",
            ...(question.provenance ? { provenance: { session_message: { ...question.provenance.session_message!, message_id: "pending-message" } } } : {}) });
          expect(thread.accept(fragment("third", [input("third-turn", "Replacement")], 0, 1, null), thread.begin("latest")), delivery).toBe(false);
          expect(thread.messages.at(-1)?.content, delivery).toBe("Pending question");
        }
      }

      {
        nextId = 0;
        const thread = new ThreadTranscript();
        expect(thread.accept(history([
          { ...at("turn-unknown-left", 5), event: "reasoning_end", text: "Truncated thought" },
        ], { page: { before_cursor: "before-unknown", has_more_before: true, truncated_oversized_turn: true } }), thread.begin("initial"))).toBe(true);

        receive(thread,
          { ...at("turn-unknown-left", 3), event: "reasoning_delta", text: "Earlier uncovered thought" },
          { ...at("turn-unknown-left", 6), event: "reasoning_delta", text: "Fresh thought" },
          { ...at("turn-unknown-left", 7), event: "reasoning_end" },
          { ...at("turn-unknown-left", 8), event: "delta", stream_id: "answer-unknown-left", text: "Fresh answer" },
        );
        expect(thread.messages.map((row) => row.reasoning)).toEqual([
          "Earlier uncovered thought", "Truncated thought", "Fresh thought",
        ]);
        expect(thread.messages.at(-1)).toMatchObject({ reasoning: "Fresh thought", content: "Fresh answer" });
      }

      {
        nextId = 0;
        const thread = new ThreadTranscript();
        const read = thread.begin("initial");
        receive(thread,
          input("turn-truncated", "Long question"),
          { ...at("turn-truncated", 2), event: "delta", stream_id: "answer-truncated", text: "Received" },
        );
        const receivedId = thread.messages[1].id;

        expect(thread.accept(history([
          input("turn-truncated", "Long question"),
          { ...at("turn-truncated", 4), event: "stream_end", stream_id: "answer-truncated", text: "Received full answer" },
          { ...at("turn-truncated", 5), event: "turn_end" },
        ], {
          completed_turn_ids: ["turn-truncated"],
          page: { before_cursor: "before-oversized", has_more_before: true, truncated_oversized_turn: true },
        }), read)).toBe(true);

        expect(thread.messages.filter((row) => row.role === "assistant")).toMatchObject([
          { id: receivedId, content: "Received" },
        ]);
        expect(thread.paging.truncated).toBe(true);
      }

      {
        nextId = 0;
        const thread = new ThreadTranscript();
        const turn = "signed-image-fragment";
        const question = input(turn, "Question");
        const request: ThreadProjectionEvent = { ...at(turn, 2), event: "model_request", request_id: "request",
          run_id: "run", sequence: 1, phase: "started", projection_id: "request" };
        const answer: ThreadProjectionEvent = { ...at(turn, 4), event: "stream_end", stream_id: "wire",
          text: "![image](/api/media/signed.png)", projection_id: "answer" };
        const done: ThreadProjectionEvent = { ...at(turn, 5), event: "turn_end", projection_id: "done" };
        const fragment = (events: ThreadProjectionEvent[], start: number, end: number, before: string | null) => history(events, {
          completed_turn_ids: end === 4 ? [turn] : [],
          page: { history_generation: "generation", record_range: { turn: 0, start, end },
            before_cursor: before, has_more_before: before !== null, truncated_oversized_turn: true },
        });
        expect(thread.accept(fragment([request], 1, 2, "inside"), thread.begin("initial"))).toBe(true);
        receive(thread, { ...at(turn, 3), event: "delta", stream_id: "wire", text: "![image](images/photo.png)" });
        expect(thread.accept(fragment([request, answer, done], 1, 4, "inside"), thread.begin("latest"))).toBe(true);
        expect(thread.accept(fragment([question], 0, 1, null), thread.begin("older"))).toBe(true);
        expect(thread.messages.map((row) => row.content)).toEqual(["Question", "![image](/api/media/signed.png)"]);
        expect(thread.paging.hasMoreBefore).toBe(false);
      }

      {
        nextId = 0;
        const thread = new ThreadTranscript();
        const read = thread.begin("initial");
        const question = input("turn-completed-conflict", "Question");
        const live: ThreadProjectionEvent = { ...at("turn-completed-conflict", 2), event: "delta", stream_id: "wire",
          text: "![image](images/photo.png)" };
        receive(thread, question, live);
        const complete = history([
          question,
          { ...at("turn-completed-conflict", 4), event: "stream_end", stream_id: "wire",
            text: "![image](/api/media/signed.png) tail" },
          { ...at("turn-completed-conflict", 5), event: "turn_end" },
        ], { completed_turn_ids: ["turn-completed-conflict"] });
        expect(thread.accept(complete, read)).toBe(true);
        expect(thread.messages.map((row) => row.content)).toEqual(["Question", "![image](/api/media/signed.png) tail"]);

        const restored = new ThreadTranscript([], thread.save());
        receive(restored, { ...at("turn-completed-conflict", 3), event: "delta", stream_id: "wire", text: " tail" });
        expect(restored.messages.map((row) => row.content)).toEqual(["Question", "![image](/api/media/signed.png) tail"]);
        expect(restored.accept(complete, restored.begin("latest"))).toBe(true);
        expect(restored.messages.map((row) => row.content)).toEqual(["Question", "![image](/api/media/signed.png) tail"]);
      }

      {
        nextId = 0;
        const thread = new ThreadTranscript();
        const question = input("turn-prefix-conflict", "Question");
        const first: ThreadProjectionEvent = { ...at("turn-prefix-conflict", 2), event: "delta", stream_id: "wire", text: "See " };
        const complete = history([
          question,
          { ...at("turn-prefix-conflict", 4), event: "stream_end", stream_id: "wire",
            text: "See ![image](/api/media/signed.png)" },
          { ...at("turn-prefix-conflict", 5), event: "turn_end" },
        ], { completed_turn_ids: ["turn-prefix-conflict"] });
        const read = thread.begin("initial");
        receive(thread, question, first);
        expect(thread.accept(complete, read)).toBe(true);

        const restored = new ThreadTranscript([], thread.save());
        receive(restored, { ...at("turn-prefix-conflict", 3), event: "delta", stream_id: "wire",
          text: "![image](images/photo.png)" });
        expect(restored.messages.map((row) => row.content)).toEqual(["Question", "See ![image](/api/media/signed.png)"]);
        expect(restored.accept(complete, restored.begin("latest"))).toBe(true);
        expect(restored.messages.map((row) => row.content)).toEqual(["Question", "See ![image](/api/media/signed.png)"]);
      }

      {
        nextId = 0;
        const thread = new ThreadTranscript();
        const read = thread.begin("initial");
        receive(thread,
          input("turn-complete", "Question"),
          { ...at("turn-complete", 2), event: "delta", stream_id: "answer-complete", text: "Received" },
        );
        const receivedId = thread.messages[1].id;

        expect(thread.accept(history([
          input("turn-complete", "Question"),
          { ...at("turn-complete", 4), event: "stream_end", stream_id: "answer-complete", text: "Received full answer" },
          { ...at("turn-complete", 5), event: "turn_end" },
        ], { completed_turn_ids: ["turn-complete"] }), read)).toBe(true);

        expect(thread.messages.filter((row) => row.role === "assistant")).toMatchObject([
          { content: "Received full answer", isStreaming: false },
        ]);
        expect(thread.messages[1].id).not.toBe(receivedId);
      }
    });
  });
});

describe("thread-display-projection", () => {
  const STARTED_AT = Date.UTC(2026, 6, 25, 12, 34, 0);

  function message(
    role: UIMessage["role"],
    overrides: Partial<Omit<UIMessage, "role">> = {},
  ): UIMessage {
    return {
      id: role,
      role,
      content: role,
      createdAt: STARTED_AT,
      ...overrides,
    };
  }

  describe("title derivation and command projection", () => {
    it("derives titles cleanly across grapheme boundaries, greetings, commands, and previews", () => {
      const prefix = "甲".repeat(56);
      for (const derive of [deriveTitle, deriveTemporaryChatTitle]) {
        for (const character of ["𠮷", "🚀", "👩‍💻", "e\u0301"]) {
          expect(derive(`${prefix}${character}继续讨论下去`, "Chat"), `${derive.name} ${character}`).toBe(`${prefix}…`);
        }
        expect(derive(`${prefix}🚀OK`, "Chat"), derive.name).toBe(`${prefix}🚀OK`);
      }
      expect(deriveTitle("你好！", "新建会话")).toBe("你好！");
      expect(deriveTitle("/model fast", "New chat")).toBe("/model fast");
      expect(deriveTitle("  ", "New chat")).toBe("New chat");
      expect(visibleSessionPreview("Switched model preset to `fast`.")).toBe("Switched model preset to `fast`.");
      expect(deriveTitle("## Model\n- Current model: `gpt-5.5`", "New chat")).toBe("## Model - Current model: `gpt-5.5`");
    });
  });

  describe("projectWebuiThreadMessages", () => {
    it("reuses historical rows, filters silent commands, and preserves compact command replies", () => {
      const prompt: UIMessage = { id: "u", role: "user", content: "hello", createdAt: 100 };
      const answer: UIMessage = { id: "a", role: "assistant", content: "world", latencyMs: 50, createdAt: 120 };
      const first = projectWebuiThreadMessages([prompt, answer]);
      const second = projectWebuiThreadMessages([prompt, answer, { id: "next", role: "user", content: "next", createdAt: 200 }]);
      expect(second[1]).toBe(first[1]);
      expect(projectWebuiThreadMessages([{ ...prompt, createdAt: 200 }, answer])[1].completedAt).toBe(250);

      const commandVisible = projectWebuiThreadMessages([
        message("user", { id: "model", content: "/model fast", turnId: "model-turn" }),
        message("assistant", {
          id: "model-reply",
          content: "Switched model preset to fast.",
          turnId: "model-turn",
        }),
        message("user", { id: "silent", content: "/restart", turnId: "webui-system:restart" }),
        message("assistant", {
          id: "reply",
          content: "This unrelated reply stays visible.",
          turnId: "other-turn",
        }),
      ]);
      expect(commandVisible.map(({ content }) => content)).toEqual([
        "/model fast", "Switched model preset to fast.", "This unrelated reply stays visible.",
      ]);

      const compactRows = [
        message("user", { content: " /COMPACT ", turnId: "compact" }),
        message("assistant", { content: "Nothing to compact.", turnId: "compact" }),
        message("assistant", {
          content: "Unable to compact context. Check the logs and try again.", turnId: "compact",
        }),
        message("assistant", { content: "Nothing to compact.", turnId: "unrelated" }),
        message("assistant", { content: "Nothing to compact." }),
        message("assistant", { content: "Nothing to compact.", turnId: "compact", isStreaming: true }),
        message("assistant", { content: "Quoted: Nothing to compact.", turnId: "compact" }),
      ];
      const projected = projectWebuiThreadMessages(compactRows);
      expect(projected.map(({ content }) => content)).toEqual(compactRows.map(({ content }) => content));
      expect(projectWebuiThreadMessages(projected)).toEqual(projected);
    });

    it("derives or preserves completion timestamps according to turn and proactive metadata", () => {
      const firstOutputAt = STARTED_AT + 5_000;
      const latencyMs = 13_000;

      const matched = projectWebuiThreadMessages([
        message("user", { turnId: "turn-1" }),
        message("assistant", { turnId: "turn-1", createdAt: firstOutputAt, latencyMs }),
      ]);
      expect(matched[1]?.completedAt).toBe(STARTED_AT + latencyMs);
      expect(matched[1]?.completedAt).not.toBe(firstOutputAt + latencyMs);

      const completedAt = STARTED_AT + 13_000;
      const live = projectWebuiThreadMessages([
        message("user", { turnId: "turn-1" }),
        message("assistant", { turnId: "turn-1", latencyMs, completedAt, createdAt: firstOutputAt }),
      ]);
      expect(live[1]?.completedAt).toBe(completedAt);

      const mismatched = projectWebuiThreadMessages([
        message("user", { turnId: "turn-1" }),
        message("assistant", { turnId: "turn-2", latencyMs, createdAt: STARTED_AT + 60_000 }),
      ]);
      expect(mismatched[1]?.completedAt).toBeUndefined();

      const nearest = projectWebuiThreadMessages([
        message("user"),
        message("assistant", { latencyMs, createdAt: firstOutputAt }),
      ]);
      expect(nearest[1]?.completedAt).toBe(STARTED_AT + latencyMs);

      const proactive = projectWebuiThreadMessages([
        message("user"),
        message("assistant", { source: { kind: "cron" }, latencyMs, createdAt: STARTED_AT + 26 * 60_000 }),
      ]);
      expect(proactive[1]?.completedAt).toBeUndefined();
    });
  });

  describe("history content admission", () => {
    it("compares visible content, hidden placeholders, fork boundaries, tool payloads, and media", () => {
      const beforeAnswer = historyContentSnapshot([message("assistant", { content: "First\n\nSecond" })], null);
      const afterAnswer = historyContentSnapshot([
        message("assistant", { id: "slice-1", content: "First", turnId: "turn-1", turnSeq: 1 }),
        message("assistant", { id: "slice-2", content: "Second", turnId: "turn-1", turnSeq: 2,
          completedAt: STARTED_AT + 1000, latencyMs: 1000, usage: { total_tokens: 42 } }),
      ], null);
      expect(sameHistoryContent(beforeAnswer, afterAnswer)).toBe(true);
      expect(sameHistoryContent(afterAnswer, historyContentSnapshot([
        message("assistant", { content: "First\n\nSecond\n\nThird" }),
      ], null))).toBe(false);

      const prompt = message("user");
      const beforePlaceholder = historyContentSnapshot([prompt], null);
      const afterPlaceholder = historyContentSnapshot([prompt,
        message("assistant", { content: "", completedAt: STARTED_AT + 1000 }),
      ], null);
      expect(sameHistoryContent(beforePlaceholder, afterPlaceholder)).toBe(true);
      const withToolTrace = historyContentSnapshot([prompt,
        message("assistant", { content: 'read_file({"path":"notes.md"})', kind: "trace",
          toolEvents: [{ name: "read_file", phase: "end", arguments: { path: "notes.md" } }] }),
      ], null);
      expect(sameHistoryContent(beforePlaceholder, withToolTrace)).toBe(false);

      const rows = [message("user"), message("assistant")];
      const beforeFork = historyContentSnapshot(rows, null);
      expect(sameHistoryContent(beforeFork, historyContentSnapshot(rows, 0))).toBe(true);
      expect(sameHistoryContent(beforeFork, historyContentSnapshot(rows, 1))).toBe(false);

      const tool = { name: "read_file", phase: "end", arguments: { path: "test.txt" },
        result: { lines: ["first", "second"], truncated: false } };
      const trace = message("assistant", { content: "read_file(test.txt)", kind: "trace", toolEvents: [tool] });
      const beforeTool = historyContentSnapshot([trace], null);
      const replay = { ...trace, id: "replayed", toolEvents: [{ ...tool,
        arguments: { path: "test.txt" }, result: { truncated: false, lines: ["first", "second"] } }] };
      expect(sameHistoryContent(beforeTool, historyContentSnapshot([replay], null))).toBe(true);
      for (const changed of [
        { ...tool, result: { lines: ["first", "changed"], truncated: false } },
        { ...tool, result: { lines: ["first"], truncated: false } },
        { ...tool, result: null, error: "Not found" },
        { ...tool, files: [{ name: "test.txt", url: "/files/test.txt" }] },
      ]) {
        expect(sameHistoryContent(beforeTool, historyContentSnapshot([{ ...trace, toolEvents: [changed] }], null))).toBe(false);
      }

      const original = message("user", { images: [{ name: "picture.png" }] });
      const beforeMedia = historyContentSnapshot([original], null);
      expect(sameHistoryContent(beforeMedia, historyContentSnapshot([
        { ...original, images: [{ name: "picture.png", url: undefined }] },
      ], null))).toBe(true);
      expect(sameHistoryContent(beforeMedia, historyContentSnapshot([
        { ...original, images: [{ name: "picture.png", url: "/files/picture.png" }] },
      ], null))).toBe(false);
    });
  });
});

describe("thread-event-projection", () => {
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
});

describe("thread-projection-effects", () => {
  function createProjector(state = createThreadProjectionState()) {
    let nextId = 0;
    return (
      event: ThreadProjectionEvent,
      options: Pick<ThreadProjectionOptions, "sideChannel" | "persisted" | "startSeq"> = {},
    ) => {
      const effects: ThreadProjectionEffects = {
        bodyWrites: new Set(),
        consumed: new Set(),
      };
      state = projectThreadEvent(state, event, {
        createId: () => `row-${++nextId}`,
        now: 1_800_000_000_000,
        ...options,
        effects,
      });
      return { state, effects };
    };
  }

  const turn = { chat_id: "chat", turn_id: "turn" };

  function fileEdit(overrides: Partial<UIFileEdit> = {}): UIFileEdit {
    return {
      call_id: "write-1",
      tool: "write_file",
      path: "notes.md",
      added: 1,
      deleted: 0,
      status: "editing",
      phase: "start",
      ...overrides,
    };
  }

  describe("thread projection content effects", () => {
    it("reports reasoning/answer body writes, identified reasoning snapshots, and late answer snapshot targets without textless closures", () => {
      {
        const project = createProjector();
        const reasoning = project({
          ...turn, event: "reasoning_delta", text: "First thought", projection_id: "shared",
        });
        expect(reasoning.effects.bodyWrites).toEqual(new Set(["shared"]));

        const reasoningEnd = project({ ...turn, event: "reasoning_end", text: "." });
        expect(reasoningEnd.effects.bodyWrites).toEqual(new Set(["shared"]));
        expect(reasoningEnd.state.messages[0].reasoning).toBe("First thought.");

        const answer = project({ ...turn, event: "delta", text: "Answer" });
        expect(answer.effects.bodyWrites).toEqual(new Set(["shared"]));
        const end = project({
          ...turn, event: "stream_end", text: "Final answer", resuming: true, merge_next: true,
        });
        expect(end.effects.bodyWrites).toEqual(new Set(["shared"]));

        const continuation = project({ ...turn, event: "reasoning_delta", text: "More thought" });
        expect(continuation.effects.bodyWrites).toEqual(new Set(["shared"]));
        expect(continuation.effects.consumed.size).toBe(0);
        expect(continuation.state.messages[0]).toMatchObject({
          id: "shared", content: "Final answer", reasoning: "First thought.\n\nMore thought",
        });
        const closure = project({ ...turn, event: "reasoning_end" });
        expect(closure.effects.bodyWrites.size).toBe(0);
        expect(closure.effects.consumed.size).toBe(0);
      }

      {
        const project = createProjector();
        project({ ...turn, event: "reasoning_delta", stream_id: "first", text: "Thought", projection_id: "thought" });
        project({ ...turn, event: "reasoning_end", stream_id: "first" });
        project({ ...turn, event: "delta", stream_id: "first", text: "Answer" });
        project({ ...turn, event: "stream_end", stream_id: "first" });
        project({ ...turn, event: "reasoning_delta", stream_id: "second", text: "Next thought", projection_id: "next" });

        const snapshot = project({ ...turn, event: "reasoning_end", stream_id: "first", text: "Revised thought" });
        expect(snapshot.effects.bodyWrites).toEqual(new Set(["thought"]));
        expect(snapshot.effects.consumed.size).toBe(0);
        expect(snapshot.state.messages[0].reasoning).toBe("Revised thought");
        expect(snapshot.state.messages[1]).toMatchObject({ id: "next", reasoningStreaming: true });

        const ignored = project({ ...turn, event: "reasoning_delta", stream_id: "first", text: "Late" });
        expect(ignored.effects.bodyWrites.size).toBe(0);
        expect(ignored.effects.consumed.size).toBe(0);
      }

      {
        const project = createProjector();
        project({ ...turn, event: "delta", stream_id: "first", text: "Draft", projection_id: "first" });
        project({ ...turn, event: "stream_end", stream_id: "first" });
        project({ ...turn, event: "message", kind: "tool_hint", text: "Tool", projection_id: "tool" });
        project({ ...turn, event: "delta", stream_id: "second", text: "Current", projection_id: "second" });

        const snapshot = project({ ...turn, event: "stream_end", stream_id: "first", text: "Final" });
        expect(snapshot.effects.bodyWrites).toEqual(new Set(["first"]));
        expect(snapshot.effects.consumed.size).toBe(0);
        expect(snapshot.state.activeAssistantId).toBe("second");
        for (const streamId of ["first", "empty"]) {
          const metadata = project({ ...turn, event: "stream_end", stream_id: streamId, response_sources: [] });
          expect(metadata.effects.bodyWrites.size).toBe(0);
          expect(metadata.effects.consumed.size).toBe(0);
          expect(metadata.state.activeAssistantId).toBe("second");
          expect(metadata.state.messages).toHaveLength(3);
        }
        const cleared = project({ ...turn, event: "stream_end", stream_id: "first", text: "" });
        expect(cleared.effects.bodyWrites).toEqual(new Set(["first"]));
        expect(cleared.state.messages[0].content).toBe("");
        expect(cleared.state.activeAssistantId).toBe("second");
      }
    });

    it("reports legacy cumulative HTTP snapshot slices and merge_next checkpoint continuations with closed wire fences", () => {
      {
        const project = createProjector();
        project({
          ...turn, event: "stream_end", stream_id: "answer", turn_seq: 2, text: "Before ",
          resuming: true, merge_next: true, projection_id: "before",
        }, { persisted: true });
        project({
          ...turn, event: "message", kind: "tool_hint", turn_seq: 3, text: "Tool", projection_id: "tool",
        }, { persisted: true });
        const after = project({
          ...turn, event: "stream_end", stream_id: "answer", turn_seq: 5,
          text: "Before after", projection_id: "after",
        }, { persisted: true });
        expect(after.effects.bodyWrites).toEqual(new Set(["after"]));
        expect(after.effects.consumed.size).toBe(0);
        expect(after.state.messages.map((message) => message.content)).toEqual(["Before ", "Tool", "after"]);

        const revised = project({
          ...turn, event: "stream_end", stream_id: "answer", turn_seq: 6, text: "Before revised",
        }, { persisted: true });
        expect(revised.effects.bodyWrites).toEqual(new Set(["after"]));
        expect(revised.state.messages[2]).toMatchObject({ content: "revised", projectionStartSeq: 5, turnSeq: 6 });
      }

      {
        const project = createProjector();
        project({ ...turn, event: "delta", stream_id: "first", text: "First", turn_seq: 2, projection_id: "first" }, { startSeq: 1 });
        project({ ...turn, event: "stream_end", stream_id: "first", turn_seq: 3 });
        project({ ...turn, event: "message", kind: "tool_hint", text: "Tool", turn_seq: 4, projection_id: "tool" });
        project({ ...turn, event: "delta", stream_id: "second", text: "Next ", turn_seq: 6, projection_id: "second" }, { startSeq: 5 });
        project({ ...turn, event: "stream_end", stream_id: "second", text: "Next ", turn_seq: 7, resuming: true, merge_next: true });
        const queued = project({ ...turn, event: "reasoning_delta", stream_id: "second", text: "Queued ", turn_seq: 8 });
        const checkpoint = copyThreadCheckpoint({ projection: queued.state, sideChannelTurnIds: new Set(["command"]) });
        const restored = createProjector(copyThreadCheckpoint(checkpoint).projection);

        const ignored = restored({ ...turn, event: "delta", stream_id: "first", text: "Late", turn_seq: 9 });
        expect(ignored.effects.bodyWrites.size).toBe(0);
        const reasoning = restored({ ...turn, event: "reasoning_delta", stream_id: "second", text: "continued", turn_seq: 10 });
        expect(reasoning.effects.bodyWrites).toEqual(new Set(["second"]));
        const closure = restored({ ...turn, event: "reasoning_end", stream_id: "second", turn_seq: 11 });
        expect(closure.effects.bodyWrites.size).toBe(0);
        restored({ ...turn, event: "delta", stream_id: "second", text: "last", turn_seq: 12 });
        const completed = restored({ ...turn, event: "stream_end", stream_id: "second", text: "Next last", turn_seq: 13 });
        expect(completed.effects.bodyWrites).toEqual(new Set(["second"]));
        expect(completed.effects.consumed.size).toBe(0);
        expect(completed.state.messages[0]).toMatchObject({ content: "First", projectionStartSeq: 1 });
        expect(completed.state.messages[2]).toMatchObject({
          content: "Next last", reasoning: "Queued continued", projectionStartSeq: 5, turnSeq: 13,
        });
        expect(checkpoint.projection.messages[2]).toMatchObject({ content: "Next ", reasoning: "Queued " });
        expect(checkpoint.projection.closedAnswerStreamIds.size).toBe(1);
        expect(completed.state.closedAnswerStreamIds.size).toBe(2);
      }
    });

    it("reports tool trace merges, stripped file_edit hints, assistant replacement transfer, and reasoning absorption", () => {
      {
        const project = createProjector();
        project({ ...turn, event: "delta", text: "Working", projection_id: "answer" });
        const activity = project({
          ...turn,
          event: "message",
          kind: "tool_hint",
          text: "Running command",
          projection_id: "tool",
          tool_events: [{ call_id: "exec-1", name: "exec", phase: "start" }],
        });
        expect(activity.state.closedAssistantIds.has("answer")).toBe(true);
        expect(activity.effects.bodyWrites).toEqual(new Set(["tool"]));
        expect(activity.effects.consumed.size).toBe(0);

        const merged = project({
          ...turn,
          event: "message",
          kind: "progress",
          text: "Command finished",
          tool_events: [{ call_id: "exec-1", name: "exec", phase: "end", result: "done" }],
        });
        expect(merged.effects.bodyWrites).toEqual(new Set(["tool"]));
        expect(merged.state.messages.find((message) => message.id === "tool")?.toolEvents)
          .toEqual([{ call_id: "exec-1", name: "exec", phase: "end", result: "done" }]);
      }

      {
        const project = createProjector();
        const write = { call_id: "write-1", name: "write_file", arguments: { path: "notes.md" } };
        project({
          ...turn, event: "message", kind: "tool_hint", text: "Writing", projection_id: "removed-hint",
          tool_events: [{ ...write, phase: "start" }],
        });
        project({ ...turn, event: "delta", text: "Saving notes", projection_id: "answer" });
        project({
          ...turn, event: "message", kind: "progress", text: "Written", projection_id: "kept-hint",
          tool_events: [
            { ...write, phase: "end" },
            { call_id: "exec-1", name: "exec", phase: "end" },
          ],
        });

        const edit = project({
          ...turn, event: "file_edit", edits: [fileEdit()], projection_id: "edits",
        });
        expect(edit.effects.bodyWrites).toEqual(new Set(["removed-hint", "kept-hint", "edits"]));
        expect(edit.effects.consumed).toEqual(new Set(["removed-hint"]));
        expect(edit.state.messages.find((message) => message.id === "removed-hint")).toBeUndefined();
        expect(edit.state.messages.find((message) => message.id === "kept-hint")?.toolEvents)
          .toEqual([{ call_id: "exec-1", name: "exec", phase: "end" }]);
        expect(edit.state.messages.find((message) => message.id === "edits")?.fileEdits)
          .toEqual([fileEdit()]);

        const completed = project({
          ...turn, event: "file_edit", edits: [fileEdit({ status: "done", phase: "end", added: 2 })],
        });
        expect(completed.effects.bodyWrites).toEqual(new Set(["edits"]));
        expect(completed.effects.consumed.size).toBe(0);
      }

      {
        const project = createProjector();
        project({ ...turn, event: "delta", text: "Draft", projection_id: "draft" });
        const replacement = project({
          ...turn, event: "message", text: "Final reply", projection_id: "final",
        });
        expect(replacement.effects.bodyWrites).toEqual(new Set(["final"]));
        expect(replacement.effects.consumed).toEqual(new Set(["draft"]));
        expect(replacement.state.messages.find((message) => message.id === "final")?.content)
          .toBe("Final reply");
      }

      for (const sideChannel of [false, true]) {
        const project = createProjector();
        project({
          ...turn, event: "message", kind: "reasoning", text: "Thinking", projection_id: "reasoning",
        });
        const absorbed = project({
          ...turn, event: "message", text: "Explained", projection_id: "unused-reply-id",
        }, { sideChannel });
        expect(absorbed.effects.bodyWrites, `sideChannel=${sideChannel}`).toEqual(new Set(["reasoning"]));
        expect(absorbed.effects.consumed, `sideChannel=${sideChannel}`).toEqual(new Set(["reasoning"]));
        expect(absorbed.state.messages[0]).toMatchObject({
          id: "reasoning", content: "Explained", reasoning: "Thinking",
        });
      }
    });

    it("reports input/stream-end/compaction bodies without lifecycle flags and matches unreported projection state", () => {
      {
        const project = createProjector();
        const input = project({
          ...turn, event: "user_message", text: "Prompt", starts_turn: true, projection_id: "input",
        });
        expect(input.effects.bodyWrites).toEqual(new Set(["input"]));
        const answer = project({ ...turn, event: "stream_end", text: "Reply", projection_id: "answer" });
        expect(answer.effects.bodyWrites).toEqual(new Set(["answer"]));
        const started = project({
          ...turn, event: "context_compaction", compaction_id: "compact", phase: "started",
        });
        expect(started.effects.bodyWrites).toEqual(new Set(["compaction-compact"]));
        const finished = project({
          ...turn, event: "context_compaction", compaction_id: "compact", phase: "succeeded",
        });
        expect(finished.effects.bodyWrites).toEqual(new Set(["compaction-compact"]));

        for (const event of [
          { ...turn, event: "reasoning_end" },
          { ...turn, event: "stream_end" },
          { ...turn, event: "turn_end", latency_ms: 120, context_window_tokens: 4096 },
        ] satisfies ThreadProjectionEvent[]) {
          const closure = project(event);
          expect(closure.effects.bodyWrites.size).toBe(0);
          expect(closure.effects.consumed.size).toBe(0);
        }
      }

      {
        const events: ThreadProjectionEvent[] = [
          { ...turn, event: "user_message", text: "Prompt", starts_turn: true },
          { ...turn, event: "reasoning_delta", text: "Thinking" },
          { ...turn, event: "reasoning_end" },
          { ...turn, event: "delta", text: "Draft" },
          { ...turn, event: "message", kind: "tool_hint", text: "Writing",
            tool_events: [{ call_id: "write-1", name: "write_file", phase: "start" }] },
          { ...turn, event: "file_edit", edits: [fileEdit()] },
          { ...turn, event: "stream_end", text: "Final reply" },
          { ...turn, event: "message", text: "Replacement" },
          { ...turn, event: "context_compaction", compaction_id: "compact", phase: "succeeded" },
          { ...turn, event: "turn_end", latency_ms: 100 },
        ];
        let reported = createThreadProjectionState();
        let unreported = createThreadProjectionState();
        events.forEach((event, index) => {
          const options = { createId: () => `row-${index}`, now: 1_800_000_000_000 };
          const effects: ThreadProjectionEffects = { bodyWrites: new Set(), consumed: new Set() };
          reported = projectThreadEvent(reported, event, { ...options, effects });
          unreported = projectThreadEvent(unreported, event, options);
          expect(reported).toEqual(unreported);
        });
      }
    });
  });
});

describe("thread-message-cache", () => {
  const rows: UIMessage[] = [{ id: "u", role: "user", content: "hello", createdAt: 1 }];
  const snapshot = new ThreadTranscript(rows).save();

  it("keeps recently visited chats within the entry budget", () => {
    const cache = new ThreadMessageCache(() => false, 10000, 2);
    cache.set("a", snapshot); cache.set("b", snapshot);
    expect(cache.get("a")?.projection.messages).toBe(rows);
    cache.set("c", snapshot);
    expect([cache.get("a")?.projection.messages, cache.get("b"), cache.get("c")?.projection.messages])
      .toEqual([rows, undefined, rows]);
  });

  it("bounds large replay snapshots without charging temporary chats to the reusable budget", () => {
    const cache = new ThreadMessageCache((key) => key === "temporary", 4096, 2);
    cache.set("ordinary-a", snapshot);
    cache.set("ordinary-b", snapshot);
    const large = new ThreadTranscript([{ ...rows[0], content: "x".repeat(4096) }]).save();
    cache.set("large", large);
    expect(cache.get("large")).toBeUndefined();
    expect(cache.peek("ordinary-a")).toBe(snapshot);
    expect(cache.peek("ordinary-b")).toBe(snapshot);

    cache.set("temporary", large);
    expect(cache.get("temporary")).toBe(large);
    expect(cache.get("ordinary-a")).toBe(snapshot);
    expect(cache.peek("ordinary-b")).toBe(snapshot);

    cache.set("small", snapshot);
    expect(cache.peek("ordinary-a")).toBe(snapshot);
    expect(cache.peek("ordinary-b")).toBeUndefined();
    expect(cache.get("small")).toBe(snapshot);
    cache.delete("temporary");
    expect(cache.get("small")).toBe(snapshot);
  });
});

describe("webui-thread-cache", () => {
  function payload(id: string): WebuiThreadPersistedPayload {
    return {
      schemaVersion: 3,
      revision: `rev-${id}`,
      projection: "events",
      events: [{ event: "message", chat_id: id, text: id }],
    };
  }

  describe("WebuiThreadCache", () => {
    it("evicts the least recently used session", () => {
      const cache = new WebuiThreadCache(undefined, 10_000, 2);
      cache.set("a", payload("a"));
      cache.set("b", payload("b"));
      expect(cache.get("a")).toBeDefined();

      cache.set("c", payload("c"));

      expect(cache.get("a")?.revision).toBe("rev-a");
      expect(cache.get("b")).toBeUndefined();
      expect(cache.get("c")?.revision).toBe("rev-c");
    });

    it("publishes payloads to mounted threads even when they exceed the byte budget", () => {
      const cache = new WebuiThreadCache(undefined, 64, 2);
      const published: WebuiThreadPersistedPayload[] = [];
      const unsubscribe = cache.subscribe("large", (body) => published.push(body));
      const large = payload("x".repeat(100));
      cache.set("large", large);

      expect(cache.get("large")).toBeUndefined();
      expect(published).toEqual([large]);
      unsubscribe();
      cache.set("large", large);
      expect(published).toHaveLength(1);
    });
  });
});

describe("latest-thread-request", () => {
  const CHAT_ID = "shared";
  const KEY = `websocket:${CHAT_ID}`;

  function connectedClient(url: string): NanobotClient {
    const socket = { readyState: 1, onopen: null as (() => void) | null, send() {}, close() {} };
    const client = new NanobotClient({ url, reconnect: false, socketFactory: () => socket as unknown as WebSocket });
    client.connect();
    socket.onopen?.();
    return client;
  }

  function cachedThread(revision = "cached"): WebuiThreadPersistedPayload {
    return { schemaVersion: 1, projection: "events", events: [], revision };
  }

  function deferredResponse() {
    let resolve!: (response: Response) => void;
    const promise = new Promise<Response>((finish) => { resolve = finish; });
    return { promise, resolve };
  }

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  describe("shared latest thread requests", () => {
    it("shares a conditional read and lets one consumer cancel while another receives the owning 304 body", async () => {
      const client = connectedClient("ws://host");
      const body = cachedThread();
      client.threadCache.set(KEY, body);
      const read = deferredResponse();
      const fetchMock = vi.fn().mockReturnValue(read.promise);
      vi.stubGlobal("fetch", fetchMock);
      const mounted = new AbortController();
      const first = fetchLatestWebuiThread(client, "token", KEY, CHAT_ID, mounted.signal);
      const surviving = fetchLatestWebuiThread(client, "token", KEY, CHAT_ID);
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(fetchMock).toHaveBeenCalledWith(
        "/api/sessions/websocket%3Ashared/webui-thread?limit=40&direction=latest&include_model_requests=1&context_graph_encoding=references-v1",
        expect.objectContaining({ headers: { Authorization: "Bearer token", "If-None-Match": '"cached"' } }),
      );
      const rejected = expect(first).rejects.toMatchObject({ name: "AbortError" });
      mounted.abort();
      await rejected;
      expect(fetchMock.mock.calls[0][1].signal.aborted).toBe(false);
      read.resolve(new Response(null, { status: 304 }));
      await expect(surviving).resolves.toBe(body);
    });

    it("aborts the network after its final consumer cancels and starts a new read for recovery", async () => {
      const client = connectedClient("ws://host");
      const reads = [deferredResponse(), deferredResponse()];
      const fetchMock = vi.fn().mockReturnValueOnce(reads[0].promise).mockReturnValueOnce(reads[1].promise);
      vi.stubGlobal("fetch", fetchMock);
      const controller = new AbortController();
      const cancelled = fetchLatestWebuiThread(client, "token", KEY, CHAT_ID, controller.signal);
      const rejected = expect(cancelled).rejects.toMatchObject({ name: "AbortError" });
      controller.abort();
      await rejected;
      expect(fetchMock.mock.calls[0][1].signal.aborted).toBe(true);
      const recovered = fetchLatestWebuiThread(client, "token", KEY, CHAT_ID);
      expect(fetchMock).toHaveBeenCalledTimes(2);
      const body = cachedThread("new");
      for (const read of reads) read.resolve(new Response(JSON.stringify(body), { status: 200 }));
      await expect(recovered).resolves.toEqual(body);
    });

    it.each([
      { invalidation: "thread update", key: KEY, chatId: CHAT_ID },
      { invalidation: "turn end", key: KEY, chatId: CHAT_ID },
      { invalidation: "history invalidation", key: KEY, chatId: CHAT_ID },
      { invalidation: "thread update", key: "telegram:123:topic:5", chatId: "channel.dGVsZWdyYW06MTIzOnRvcGljOjU" },
    ])("replaces surviving reads only for $key's $invalidation", async ({ invalidation, key, chatId }) => {
      const socket = {
        readyState: 1, onopen: null as (() => void) | null,
        onmessage: null as ((event: MessageEvent) => void) | null, send() {}, close() {},
      };
      const client = new NanobotClient({ url: "ws://host", reconnect: false, socketFactory: () => socket as unknown as WebSocket });
      client.connect();
      socket.onopen?.();
      const reads = [deferredResponse(), deferredResponse()];
      const fetchMock = vi.fn().mockReturnValueOnce(reads[0].promise).mockReturnValueOnce(reads[1].promise);
      vi.stubGlobal("fetch", fetchMock);
      client.threadCache.set(key, cachedThread("previous"));
      const first = fetchLatestWebuiThread(client, "token", key, chatId);
      const surviving = fetchLatestWebuiThread(client, "token", key, chatId);
      const receive = (chatId: string, scope: string) => socket.onmessage?.({
        data: JSON.stringify({ event: "session_updated", chat_id: chatId, scope }),
      } as MessageEvent);
      receive(chatId, "metadata");
      receive("123:topic:5", "thread");
      receive("channel.dGVsZWdyYW06MTIzOnRvcGljOjY", "thread");
      expect(fetchMock.mock.calls[0][1].signal.aborted).toBe(false);
      if (invalidation === "thread update") receive(chatId, "thread");
      else if (invalidation === "history invalidation") socket.onmessage?.({
        data: JSON.stringify({ event: "history_invalidated", chat_id: chatId }),
      } as MessageEvent);
      else socket.onmessage?.({
        data: JSON.stringify({ event: "turn_end", chat_id: chatId, turn_id: "turn-shared" }),
      } as MessageEvent);
      const fresh = fetchLatestWebuiThread(client, "token", key, chatId);
      expect(fetchMock).toHaveBeenCalledTimes(2);
      if (invalidation === "history invalidation") expect(fetchMock.mock.calls[1][1].headers).not.toHaveProperty("If-None-Match");
      const body = cachedThread("complete");
      reads[0].resolve(new Response(JSON.stringify(cachedThread("stale")), { status: 200 }));
      reads[1].resolve(new Response(JSON.stringify(body), { status: 200 }));
      await Promise.all([first, surviving, fresh].map((read) => expect(read).resolves.toEqual(body)));
    });

    it("keeps host clients and renewed credentials in separate reads", async () => {
      const firstHost = connectedClient("ws://first-host");
      const secondHost = connectedClient("ws://second-host");
      firstHost.threadCache.set(KEY, cachedThread("only-first"));
      const reads = [deferredResponse(), deferredResponse(), deferredResponse()];
      const fetchMock = vi.fn()
        .mockReturnValueOnce(reads[0].promise)
        .mockReturnValueOnce(reads[1].promise)
        .mockReturnValueOnce(reads[2].promise);
      vi.stubGlobal("fetch", fetchMock);
      const requests = [
        fetchLatestWebuiThread(firstHost, "old-token", KEY, CHAT_ID),
        fetchLatestWebuiThread(firstHost, "new-token", KEY, CHAT_ID),
        fetchLatestWebuiThread(secondHost, "old-token", KEY, CHAT_ID),
      ];
      expect(fetchMock).toHaveBeenCalledTimes(3);
      expect(fetchMock.mock.calls[0][1].headers["If-None-Match"]).toBe('"only-first"');
      expect(fetchMock.mock.calls[2][1].headers).not.toHaveProperty("If-None-Match");
      for (const read of reads) read.resolve(new Response(JSON.stringify(cachedThread()), { status: 200 }));
      await Promise.all(requests);
    });

    it("does not join a pending read after a newer canonical page changes its cached baseline", async () => {
      const client = connectedClient("ws://host");
      const oldBody = cachedThread("old");
      const newBody = cachedThread("new");
      client.threadCache.set(KEY, oldBody);
      const reads = [deferredResponse(), deferredResponse()];
      const fetchMock = vi.fn().mockReturnValueOnce(reads[0].promise).mockReturnValueOnce(reads[1].promise);
      vi.stubGlobal("fetch", fetchMock);
      const oldRead = fetchLatestWebuiThread(client, "token", KEY, CHAT_ID);
      client.threadCache.set(KEY, newBody);
      const newRead = fetchLatestWebuiThread(client, "token", KEY, CHAT_ID);
      expect(fetchMock).toHaveBeenCalledTimes(2);
      for (const read of reads) read.resolve(new Response(null, { status: 304 }));
      await expect(oldRead).resolves.toBe(oldBody);
      await expect(newRead).resolves.toBe(newBody);
    });
  });
});

describe("loaded-message-search", () => {
  const findLoadedMessagePreview = (...args: Parameters<typeof findLoadedMessage>) => findLoadedMessage(...args)?.preview;

  function message(content: string, role: UIMessage["role"] = "assistant"): UIMessage {
    return { id: content, role, content, createdAt: 1 };
  }

  describe("loaded message search", () => {
    it("finds literal Chinese, code and multiword substrings, not words across messages", () => {
      const groups = [[message("我们讨论权限与配对", "user"), message("Use session_history.py at 25% with Full Access")]];
      for (const query of ["权限", "配对", "session_history.py", "25%", "full access"]) {
        expect(findLoadedMessagePreview(groups, query)?.toLowerCase()).toContain(query);
      }
      expect(findLoadedMessagePreview(groups, "full use")).toBeUndefined();
      expect(findLoadedMessagePreview(groups, "配对 use")).toBeUndefined();
      expect(findLoadedMessagePreview(groups, "session.history")).toBeUndefined();
    });

    it("uses visible user/answer text and bounds excerpts around a late match", () => {
      const groups = [[
        message("tool-only", "tool"),
        { ...message(""), reasoning: "reasoning-only" },
        { ...message("trace-only"), kind: "trace" as const },
        { ...message("/model hidden-preset", "user"), turnId: "webui-system:picker" },
        { ...message("hidden-reply"), turnId: "webui-system:picker" },
        { ...message("/model visible-preset", "user"), turnId: "typed-command" },
        message(`${"旧内容\n".repeat(500)}Visible TOKEN-42 ${"后续内容".repeat(100)}`),
      ]];
      for (const query of ["tool-only", "reasoning-only", "trace-only", "hidden-preset", "hidden-reply"]) {
        expect(findLoadedMessagePreview(groups, query)).toBeUndefined();
      }
      expect(findLoadedMessagePreview(groups, "visible-preset")).toBe("/model visible-preset");
      const preview = findLoadedMessagePreview(groups, "token-42")!;
      expect(preview).toContain("Visible TOKEN-42");
      expect(preview).toMatch(/^….*…$/);
      expect(preview.length).toBeLessThanOrEqual(162);
    });

    it("keeps original excerpt offsets when lowercasing expands Unicode characters", () => {
      const text = `${"İ".repeat(200)} CamelCaseTarget ${"tail".repeat(80)}`;
      expect(findLoadedMessagePreview([[message(text)]], "camelcasetarget")).toContain("CamelCaseTarget");
    });
  });

  describe("loaded message ownership", () => {
    it("searches cached snapshots without changing LRU eviction order", () => {
      const cache = new ThreadMessageCache(() => false, 100_000, 2);
      cache.set("old", new ThreadTranscript([message("old needle")]).save());
      cache.set("recent", new ThreadTranscript([message("recent needle")]).save());
      expect(findLoadedMessagePreview(cache.readLoadedMessages("old"), "needle")).toBe("old needle");
      cache.set("next", new ThreadTranscript([message("next needle")]).save());
      expect(cache.readLoadedMessages("old")).toEqual([]);
      expect(findLoadedMessagePreview(cache.readLoadedMessages("recent"), "needle")).toBe("recent needle");
    });

    it("uses mounted messages and already-loaded navigation pages instead of stale snapshots", () => {
      const cache = new ThreadMessageCache(() => false);
      cache.set("chat", new ThreadTranscript([message("replaced answer")]).save());
      cache.setLoadedMessages("chat", [[message("current answer")], [message("loaded older page")]]);
      expect(findLoadedMessagePreview(cache.readLoadedMessages("chat"), "replaced")).toBeUndefined();
      expect(findLoadedMessagePreview(cache.readLoadedMessages("chat"), "current")).toBe("current answer");
      expect(findLoadedMessagePreview(cache.readLoadedMessages("chat"), "older")).toBe("loaded older page");
      cache.set("chat", new ThreadTranscript([message("current answer")]).save());
      cache.deleteLoadedMessages("chat");
      expect(findLoadedMessagePreview(cache.readLoadedMessages("chat"), "current")).toBe("current answer");
      cache.delete("chat");
      expect(cache.readLoadedMessages("chat")).toEqual([]);
    });
  });
});

describe("user-message-quote", () => {
  describe("user message quotes", () => {
    it("round-trips multiline quoted context through the message body", () => {
      const content = formatQuotedUserMessage(
        "What does this mean?",
        "first quoted line\n\nsecond quoted line",
      );

      expect(content).toBe(
        "> [!QUOTE]\n> first quoted line\n>\n> second quoted line\n\nWhat does this mean?",
      );
      expect(parseQuotedUserMessage(content)).toEqual({
        quotedContext: "first quoted line\n\nsecond quoted line",
        content: "What does this mean?",
      });
    });

    it("leaves ordinary messages and manual blockquotes unchanged", () => {
      const manualBlockquote = "> manually typed quote\n\nordinary message";

      expect(parseQuotedUserMessage(manualBlockquote)).toEqual({
        quotedContext: null,
        content: manualBlockquote,
      });
    });

    it("does not place quoted context ahead of slash commands", () => {
      expect(formatQuotedUserMessage("/model", "selected answer excerpt")).toBe("/model");
    });
  });
});

describe("command-result", () => {
  describe("command receipts", () => {
    it("translates a saved result without interpreting model names or raw output", () => {
      const preset = "{preset} $&";
      const result = { command: "/model", parts: [
        { key: "model.switched", values: { preset } }, { text: preset },
      ] };
      expect(renderCommandResult(result, "zh-Hant")).toBe(`已切換為 \`${preset}\`。\n${preset}`);
      expect(renderCommandResult(result, "en")).toBe(`Switched model preset to \`${preset}\`.\n${preset}`);
    });

    it("keeps optional argument syntax on the same line as its translated help", () => {
      const entry = { prefix: "/model [preset] — ", key: "palette.model.description", values: {} };
      expect(renderCommandResult({ command: "/help", parts: [entry] }, "zh-TW"))
        .toBe("/model [preset] — 檢視或切換當前模型預設");
    });

    it("uses the same command spelling for the localized goal menu and the server", () => {
      expect(commandLabel("/cancel_goal", "title", "zh-CN")).toBe("取消目标");
    });

    it("matches shared command palette labels across every supported WebUI locale", async () => {
      const commands = new Set(
        Object.keys(palette)
          .map((key) => /^palette\.([^.]+)\.(?:title|description)$/.exec(key)?.[1])
          .filter((name): name is string => Boolean(name)),
      );
      expect(commands.size).toBeGreaterThan(0);
      for (const { code } of supportedLocales) {
        await loadCommandPaletteLocale(code);
        for (const command of commands) {
          expect(commandPaletteLabel(`/${command}`, "title", code), `${code}:${command}:title`)
            .toBe(commandLabel(`/${command}`, "title", code));
          expect(commandPaletteLabel(`/${command}`, "description", code), `${code}:${command}:description`)
            .toBe(commandLabel(`/${command}`, "description", code));
        }
      }
    });
  });
});

describe("compaction-reasons", () => {
  const base = { event: "context_compaction", chat_id: "chat", compaction_id: "compact",
    turn_id: "turn", turn_phase: "activity", turn_seq: 2, created_at_ms: 123 };

  function history(events: unknown[]) {
    return projectThreadEvents(parseWebuiThreadPayload({ schemaVersion: 3, projection: "events", events }).events);
  }

  describe("compaction reason wire to history projection", () => {
    it.each(["idle", "context_pressure", "manual", "provider_native"] as const)(
      "preserves explicit %s through phase updates and rehydration", (reason) => {
        const start = { ...base, phase: "started", reason };
        const finish = { ...base, phase: "succeeded", reason, turn_seq: 3, created_at_ms: 456 };
        expect(decodeNotification(start)).toEqual(start);
        const rows = history([start, finish]);
        expect(rows).toHaveLength(1);
        expect(rows[0]).toMatchObject({ id: "compaction-compact", createdAt: 123,
          turnId: "turn", turnPhase: "activity", turnSeq: 3,
          compaction: { id: "compact", phase: "succeeded", reason } });
        expect(rows[0].compaction?.announce).toBeUndefined();
        expect(history(JSON.parse(JSON.stringify([start, finish])))).toEqual(rows);
        expect(history([{ ...finish, reason }])[0].compaction).toMatchObject({ reason, phase: "succeeded" });
      },
    );

    it("keeps old records neutral and rejects malformed reasons at the history boundary", () => {
      expect(history([{ ...base, phase: "succeeded" }])[0].compaction?.reason).toBeUndefined();
      for (const reason of ["unknown", null, 42]) {
        expect(() => history([{ ...base, phase: "succeeded", reason }])).toThrow("Invalid WebUI thread projection event");
      }
    });
  });
});
