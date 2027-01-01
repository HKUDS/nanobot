import { turnFieldsFromEvent } from "@/lib/thread-event-projection";
import type { ThreadTranscript } from "@/lib/thread-transcript";
import type { ThreadProjectionEvent } from "@/lib/types";

export interface StreamClock {
  schedule(flush: () => void): void;
  cancel(): void;
}

type Delta = Extract<ThreadProjectionEvent, { event: "delta" | "reasoning_delta" }>;

function compatible(first: Delta, next: Delta): boolean {
  if (first.event !== next.event || first.turn_id !== next.turn_id || first.turn_phase !== next.turn_phase
    || first.stream_id !== next.stream_id) return false;
  if (first.event !== "delta" || next.event !== "delta") return true;
  const left = first.response_sources;
  const right = next.response_sources;
  const inputs = first.response_input_ids;
  const other = next.response_input_ids;
  if (first.source !== next.source || inputs?.length !== other?.length || left?.length !== right?.length) return false;
  if (inputs !== other && inputs?.some((id, i) => id !== other![i])) return false;
  return left === right || !left?.some((a, i) => {
    const b = right![i];
    return a.provider !== b.provider || a.model !== b.model || a.preset !== b.preset || a.fallback !== b.fallback;
  });
}

/** A paint may combine adjacent chunks; replay still needs each individual contribution and exact coverage. */
export class StreamBatch {
  private pending: Delta[] = [];

  constructor(private readonly clock: StreamClock, private readonly publish: () => void) {}

  enqueue(event: Delta) {
    if (typeof event.text !== "string" || !event.text) return;
    const turn = turnFieldsFromEvent(event, event.event === "delta" ? "answer" : "reasoning");
    this.pending.push({ ...event, turn_id: turn.turnId, turn_phase: turn.turnPhase, turn_seq: turn.turnSeq });
    if (this.pending.length === 1) this.clock.schedule(this.publish);
  }

  discard(turnId?: string) {
    this.pending = turnId === undefined ? [] : this.pending.filter((part) => part.turn_id !== turnId);
    if (!this.pending.length) this.clock.cancel();
  }

  flush(owner: ThreadTranscript, scheduled = false) {
    if (!scheduled) this.clock.cancel();
    const events = this.pending;
    if (!events.length) return;
    const tail = owner.messages.at(-1);
    this.pending = [];
    for (let start = 0; start < events.length;) {
      const first = events[start];
      const ranges: Array<[number, number]> = [];
      let lastSeq = first.turn_seq;
      let end = start;
      do {
        const seq = events[end++].turn_seq;
        if (seq === undefined) continue;
        lastSeq = seq;
        const previous = ranges.at(-1);
        if (previous && previous[1] + 1 === seq) previous[1] = seq;
        else ranges.push([seq, seq]);
      } while (end < events.length && compatible(first, events[end]));
      const contributions = events.slice(start, end);
      const text = contributions.length === 1 ? first.text : contributions.map((part) => part.text).join("");
      const projection_receipts = first.turn_id && ranges.length ? [{ turn_id: first.turn_id, ranges }] : undefined;
      owner.project({ ...first, text, turn_seq: lastSeq, projection_receipts }, {
        createId: () => crypto.randomUUID(), now: Date.now(), startSeq: first.turn_seq, contributions,
      });
      // A single projected answer append replaces just one row. Reasoning, late
      // events and mixed batches still need the full structural publication.
      if (!start && end === events.length && first.event === "delta" && tail?.isStreaming
        && tail.role === "assistant" && tail.id === owner.messages.at(-1)?.id) return tail;
      start = end;
    }
  }
}
