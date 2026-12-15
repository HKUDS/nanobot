import { expect, test } from "bun:test";
import { eventMembers, historyCoverage, textSource } from "../../packages/client-core/thread-coverage.ts";
import { ThreadReplay } from "../../packages/client-core/thread-replay.ts";

const answer = { event: "delta", turn_id: "one", stream_id: "wire", turn_seq: 1, text: "A" };

test("a partial page confirms only its wire and exact receipts, not intervening activity", () => {
  const replay = new ThreadReplay();
  const tool = { event: "message", turn_id: "one", turn_seq: 2, kind: "progress" };
  const reasoning = { ...answer, event: "reasoning_delta", turn_seq: 3, text: "thinking" };
  const other = { ...answer, stream_id: "other", turn_seq: 4, text: "B" };
  const tail = { ...answer, turn_seq: 6, text: "C" };
  for (const event of [answer, tool, reasoning, other, tail]) replay.record(event, { now: 10 });

  const end = { ...answer, event: "stream_end", turn_seq: 5, text_from_seq: 1,
    projection_receipts: [{ turn_id: "one", ranges: [[2, 2]] }] };
  const members = eventMembers(end);
  const text = textSource(end, members, new Map(), new Set(), []);
  const { installed, durableText } = historyCoverage([{ members, text: [text] }], false, new Set());
  const coverage = { installed, textCoverage: [...durableText.values()] };
  const recovered = { event: "message", turn_id: "one", text: "result" };
  const page = [end, recovered];
  const plan = replay.merge(page, { ...coverage, recoveredAnswers: true, introduced: () => 0 });
  expect(plan.map((item) => item.event)).toEqual([reasoning, other, end, tail, recovered]);
  expect(plan.at(-1).recovered).toBe(true);
  expect(replay.save().live).toHaveLength(5);
  replay.confirm(page, { ...coverage, admittedInput: () => false, channelTurns: new Set() });
  expect(replay.save().live.map((entry) => entry.event)).toEqual([reasoning, other, tail]);
});

test("a replacement keeps the new socket's tail even when it arrived before HTTP started", () => {
  const replay = new ThreadReplay();
  replay.record(answer, { now: 1 });
  replay.markDisconnected();
  const session = Symbol();
  replay.markConnected(session);
  const first = { ...answer, turn_id: "new" };
  replay.record(first, { now: 2 });
  const saved = replay.save();
  const restored = new ThreadReplay(saved);
  restored.markConnected(session);
  const read = restored.revision;
  const next = { ...first, turn_seq: 2, text: "B" };
  restored.record(next, { now: 3 });
  expect(restored.afterReplacement(read).map((entry) => entry.event)).toEqual([first, next]);
  restored.finishReconnect();
  const settled = new ThreadReplay(restored.save());
  expect(settled.afterReplacement(read).map((entry) => entry.event)).toEqual([next]);

  const later = new ThreadReplay(saved);
  later.markConnected(Symbol());
  expect(later.afterReplacement(0)).toEqual([]);
});
