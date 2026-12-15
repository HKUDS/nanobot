import type { InboundEvent, UIMessage } from "./types";

export type ReplyBoundary = Extract<InboundEvent, { event: "message" | "stream_end" | "model_request" | "delta" }>;

export function replyStreamKey(turnId?: string, streamId?: string): string | undefined {
  return turnId && streamId ? `${turnId}\0${streamId}` : undefined;
}

export function isReplyBoundary(event: InboundEvent): event is ReplyBoundary {
  return event.event === "delta" || event.event === "stream_end" || (event.event === "message" && !event.side_channel)
    || (event.event === "model_request" && event.phase === "started");
}

// Select a trusted source before turn_end clears stream and disconnect state.
// Read its text only if the notification owner subsequently confirms opt-in.
export type ReplyReader = () => string | undefined;

export function receivedTurnReply(turnId: string, boundary: ReplyBoundary | undefined,
  captureStream: (end: Extract<InboundEvent, { event: "stream_end" }>) => ReplyReader | undefined,
): ReplyReader | undefined {
  if (boundary?.turn_id !== turnId) return;
  if (boundary.event === "message" && !boundary.kind) return () => boundary.text;
  if (boundary.event === "stream_end" && !boundary.resuming) {
    return boundary.text != null ? () => boundary.text : captureStream(boundary);
  }
}

export function mountedStreamText(rows: UIMessage[], end: Extract<InboundEvent, { event: "stream_end" }>): ReplyReader | undefined {
  if (!end.stream_id) return;
  for (let i = rows.length - 1; i >= 0; i--) {
    const row = rows[i];
    if (row.role === "assistant" && row.turnId === end.turn_id && row.streamId === end.stream_id) {
      if (end.text_from_seq !== undefined && (row.projectionStartSeq ?? Infinity) > end.text_from_seq) return;
      return () => row.content;
    }
  }
}

export function mountedTurnPrompt(rows: UIMessage[], turnId: string): string | undefined {
  for (let i = rows.length - 1; i >= 0; i--) {
    const row = rows[i];
    if (row.role === "user" && row.turnId === turnId && !row.sessionMessage && row.content.trim()) {
      return row.content;
    }
  }
}

/** Read, but never consume, the transcript tail while its chat is unmounted. */
export function pendingTurnReply(
  events: InboundEvent[],
  turnId: string,
  disconnectedStreams?: ReadonlySet<string>,
): ReplyReader | undefined {
  for (let i = events.length - 1; i >= 0; i--) {
    const event = events[i];
    if (!isReplyBoundary(event) || event.turn_id !== turnId) continue;
    return receivedTurnReply(turnId, event, (end) => {
      const key = replyStreamKey(turnId, end.stream_id);
      if (!key || end.text_from_seq === undefined || disconnectedStreams?.has(key)) return;
      const chunks: Extract<InboundEvent, { event: "delta" }>[] = [];
      for (let j = i - 1; j >= 0; j--) {
        const chunk = events[j];
        if (chunk.event !== "delta" || chunk.turn_id !== turnId || chunk.stream_id !== end.stream_id) continue;
        chunks.push(chunk);
        if ((chunk.text_from_seq ?? chunk.turn_seq) === end.text_from_seq) {
          return () => chunks.map((part) => part.text).reverse().join("");
        }
      }
    });
  }
}
