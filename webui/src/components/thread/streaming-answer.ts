import { createContext, useContext, useLayoutEffect, useState } from "react";
import type { AnswerStream } from "@/application/thread/thread-session";
import { singleAnswer, type TurnUnit } from "@/lib/activity-timeline";
import type { UIMessage } from "@/lib/types";

// Keep the same row mounted when it stops streaming or another row follows it.
// Historical rows must not subscribe to every text change in the thread.
export const StreamingAnswer = createContext<TurnUnit | null>(null);
const History = createContext<TurnUnit | null>(null);
export const AnswerStreamContext = createContext<AnswerStream | undefined>(undefined);

export function useStreamingAnswer(messages: UIMessage[], units: TurnUnit[], streaming: boolean) {
  const stream = useContext(AnswerStreamContext);
  const answer = streaming ? streamingAnswer(messages, units) : null;
  const seed = answer && messages.at(-1);
  const [patch, setPatch] = useState<{ seed: UIMessage; row: UIMessage }>();
  useLayoutEffect(() => {
    if (stream && seed) return stream.observe(seed, row => setPatch({ seed, row }));
  }, [stream, seed]);
  if (answer?.type !== "message" || !patch || patch.seed !== seed) return answer;
  return { ...answer, message: singleAnswer(patch.row) };
}

export function useDisplayUnit(unit: TurnUnit, tail: boolean): TurnUnit {
  return useContext(tail ? StreamingAnswer : History) ?? unit;
}

export function streamingAnswer(messages: UIMessage[], units: TurnUnit[]): TurnUnit | null {
  const last = messages.at(-1);
  const unit = units.at(-1);
  if (!last?.isStreaming || last.role !== "assistant" || !last.content.trim()) return null;
  // A merged answer or a late event may not correspond to the last display row.
  return unit?.type === "message" && !unit.answerIds && unit.message.id === last.id ? unit : null;
}

export function shallowMessageEqual(previous: UIMessage, next: UIMessage): boolean {
  if (previous === next) return true;
  const keys = Object.keys(previous) as (keyof UIMessage)[];
  return keys.length === Object.keys(next).length
    && keys.every((key) => Object.hasOwn(next, key) && previous[key] === next[key]);
}

export function sameAnswerLayout(previous: UIMessage[], next: UIMessage[]): boolean {
  if (previous === next) return true;
  if (!previous.length || previous.length !== next.length) return false;
  const last = previous.length - 1;
  const a = previous[last];
  const b = next[last];
  // Sequence numbers advance with deltas. The start orders this answer relative
  // to tools and identifies its scroll anchor when history is prepended.
  if ((a.projectionStartSeq ?? a.turnSeq) !== (b.projectionStartSeq ?? b.turnSeq)) return false;
  // The row receives the full projected answer, including fresh source arrays
  // from the wire. Only the list's structural inputs need to stay unchanged.
  const { content, turnSeq, responseSources, responseInputIds } = b;
  return shallowMessageEqual({ ...a, content, turnSeq, responseSources, responseInputIds },
    { ...b, content, turnSeq, responseSources, responseInputIds })
    && previous.every((message, i) => i === last || shallowMessageEqual(message, next[i]));
}
