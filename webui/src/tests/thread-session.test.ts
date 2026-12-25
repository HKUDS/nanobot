import { describe, expect, it, vi } from "vitest";
import { ThreadSession } from "@/application/thread/thread-session";
import type { HistorySource } from "@/application/thread/history";
import { ThreadMessageCache } from "@/lib/thread-message-cache";
import type { ThreadProjectionEvent, WebuiThreadPersistedPayload } from "@/lib/types";
import { createStreamClient } from "./stream-client";

const chatId = "thread";
const wire = { chat_id: chatId, turn_id: "turn", stream_id: "answer" };
const key = `websocket:${chatId}`;

function frameClock() {
  let frame: (() => void) | undefined;
  return {
    schedule: vi.fn((flush: () => void) => { frame = flush; }),
    cancel() { frame = undefined; },
    paint() { const flush = frame; frame = undefined; flush?.(); },
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

function page(text: string, generation = "original"): WebuiThreadPersistedPayload {
  return {
    schemaVersion: 3, projection: "events", sessionKey: key,
    page: { history_generation: generation, has_more_before: true, before_cursor: "prior" },
    events: [{ event: "user_message", chat_id: chatId, turn_id: "turn", turn_seq: 0, text, starts_turn: true }],
  };
}

describe("ThreadSession without a rendered view", () => {
  it("publishes once per frame, retains input row identity and checkpoints exact contributions, not live hints", () => {
    const { client, receive } = createStreamClient();
    const clock = frameClock();
    const cache = new ThreadMessageCache(() => false);
    const session = new ThreadSession({ client, chatId, clock, cache });
    const publish = vi.fn();
    const detach = session.attach(publish);
    receive({ event: "user_message", chat_id: chatId, turn_id: "queued", starts_turn: false,
      input_id: "user:queued", waiting_for_model: true, text: "follow-up" });
    const before = session.getSnapshot();
    expect(before.messages[0].processingStatus).toBe("pending");
    publish.mockClear();
    for (const turn_seq of [1, 2, 5]) receive({ ...wire, event: "delta", turn_seq, text: `${turn_seq}` });
    expect(clock.schedule).toHaveBeenCalledTimes(1);
    expect(session.getSnapshot()).toBe(before);
    expect(publish).not.toHaveBeenCalled();
    clock.paint();
    const painted = session.getSnapshot();
    expect(publish).toHaveBeenCalledTimes(1);
    expect(painted.messages[0]).toBe(before.messages[0]);
    expect(painted.messages.at(-1)?.content).toEqual("125");
    expect(painted.execSourceMessages).toBe(before.execSourceMessages);
    expect(painted.history).toBe(before.history);
    expect(painted.modelRequests).toBe(before.modelRequests);
    receive({ ...wire, event: "delta", turn_seq: 6, text: "6" });
    detach();
    clock.paint();
    expect(publish).toHaveBeenCalledTimes(1);
    const saved = cache.get(chatId)!;
    expect(saved.projection.messages[0].processingStatus).toBeUndefined();
    expect(saved.projection.messages.at(-1)?.content).toBe("1256");
    expect(saved.live.filter(({ event }) => event.event === "delta").map(({ event }) => event.turn_seq)).toEqual([1, 2, 5, 6]);
    expect(session.send("stale command")).toBeNull();
    client.close();
  });

  it("preserves temporary replay policy across invalidation and withdraws only the recalled turn's pending text", () => {
    const { client, receive } = createStreamClient();
    const clock = frameClock();
    const cache = new ThreadMessageCache(() => true);
    const session = new ThreadSession({ client, chatId, clock, cache, temporary: true });
    const detach = session.attach(() => {});
    receive({ ...wire, event: "delta", text: "discarded" });
    receive({ event: "history_invalidated", chat_id: chatId });
    const { turnId } = session.send("recall me")!;
    receive({ ...wire, event: "delta", turn_id: turnId, text: "recalled" });
    receive({ ...wire, event: "delta", text: "kept" });
    session.recallTurn(turnId);
    clock.paint();
    expect(session.getSnapshot().messages.map((row) => row.content)).toEqual(["kept"]);
    detach();
    expect(cache.get(chatId)?.live).toEqual([]);
    client.close();
  });

  it("fences stale latest, pagination and detail requests while preserving live text across a generation replacement", async () => {
    const { client, receive } = createStreamClient();
    const latest = deferred<WebuiThreadPersistedPayload>();
    const older = deferred<WebuiThreadPersistedPayload>();
    const firstDetail = deferred<{ events: ThreadProjectionEvent[] }>();
    const nextDetail = deferred<{ events: ThreadProjectionEvent[] }>();
    const detail = vi.fn().mockReturnValueOnce(firstDetail.promise).mockReturnValue(nextDetail.promise);
    const source: HistorySource = { key, latest: () => latest.promise, older: () => older.promise, detail };
    const read = vi.spyOn(source, "latest");
    const readOlder = vi.spyOn(source, "older");
    client.threadCache.set(key, page("initial"));
    const session = new ThreadSession({ client, chatId, clock: frameClock(), history: source });
    const detach = session.attach(() => {});
    const loading = session.loadOlder();
    const stale = session.loadTraceDetails(["trace", "trace"]);
    expect(detail).toHaveBeenCalledTimes(1);
    receive({ ...wire, event: "delta", turn_seq: 3, text: "fresh" });
    client.threadCache.set(key, page("edited", "replacement"));
    expect(read.mock.calls[0][0].aborted).toBe(true);
    expect(readOlder.mock.calls[0][1].aborted).toBe(true);
    const current = session.getSnapshot();
    expect(current.messages.map((row) => row.content)).toEqual(["edited", "fresh"]);
    const valid = session.loadTraceDetails(["trace"]);
    latest.resolve(page("obsolete"));
    older.resolve(page("older"));
    firstDetail.resolve({ events: [] });
    await loading;
    expect(await stale).toEqual([]);
    expect(session.getSnapshot()).toBe(current);
    const coalesced = session.loadTraceDetails(["trace"]);
    expect(detail).toHaveBeenCalledTimes(2);
    nextDetail.resolve({ events: [] });
    expect(await valid).toEqual([{ ref: "trace", events: [] }]);
    expect(await coalesced).toEqual(await valid);
    detach();
    client.close();
  });
});
