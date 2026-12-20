import type { ThreadProjectionEvent, UIMessage, WebuiThreadPersistedPayload } from "@/lib/types";
import { canonicalThreadPayload } from "./thread-test-payload";

export function transcriptFromSimpleMessages(
  rows: Array<{ id?: string; role: "user" | "assistant"; content: string; turnId?: string }>,
): WebuiThreadPersistedPayload {
  return canonicalThreadPayload({
    schemaVersion: 3,
    messages: rows.map((m, i) => ({
      id: m.id ?? `m-${i}`,
      role: m.role,
      content: m.content,
      ...(m.turnId ? { turnId: m.turnId } : {}),
      createdAt: 1000 + i,
    })),
  })!;
}

export type StreamedFixtureRow =
  | ({
      role: "user";
      content: string;
      startsTurn?: boolean;
      activeTurnId?: string;
    } & (
      | { turnId: string; sessionMessage?: never }
      | { turnId?: never; sessionMessage: NonNullable<UIMessage["sessionMessage"]> }
    ))
  | {
      role: "assistant";
      content: string;
      turnId: string;
      streamId: string;
      textSeq?: number;
      endSeq?: number;
      mergeNext?: boolean;
    };

// Stream replacement requires the actual input and wire sources, not display IDs.
export function streamedThreadPayload(
  chatId: string,
  rows: StreamedFixtureRow[],
  completedTurnIds: string[] = [],
): WebuiThreadPersistedPayload {
  const events: ThreadProjectionEvent[] = [];
  rows.forEach((row, index) => {
    if (row.role === "user") {
      events.push({
        event: "user_message", chat_id: chatId,
        projection_id: `input:${row.turnId ?? row.sessionMessage.message_id}`,
        text: row.content, starts_turn: row.startsTurn ?? true,
        ...(row.turnId ? { turn_id: row.turnId, turn_seq: 1 } : {}),
        ...(row.activeTurnId ? { active_turn_id: row.activeTurnId } : {}),
        ...(row.sessionMessage ? { provenance: { session_message: row.sessionMessage } } : {}),
      });
    } else {
      const textSeq = row.textSeq ?? 2;
      const endSeq = row.endSeq ?? 3;
      events.push({
        event: "stream_end", chat_id: chatId,
        projection_id: `answer:${row.turnId}:${row.streamId}:${endSeq}`,
        turn_id: row.turnId, turn_phase: "answer", turn_seq: endSeq,
        stream_id: row.streamId, text: row.content,
        text_from_seq: textSeq,
        ...(row.mergeNext ? { resuming: true, merge_next: true } : {}),
      });
    }
    if (row.turnId && completedTurnIds.includes(row.turnId)
      && !rows.slice(index + 1).some((later) => later.turnId === row.turnId)) {
      events.push({
        event: "turn_end", chat_id: chatId, turn_id: row.turnId,
        projection_id: `complete:${row.turnId}`,
        turn_seq: row.role === "assistant" ? (row.endSeq ?? 3) + 1 : 2,
      });
    }
  });
  return { schemaVersion: 3, projection: "events", events, completed_turn_ids: completedTurnIds };
}

export function httpJson(body: unknown) {
  const normalized = body && typeof body === "object"
    && "schemaVersion" in body
    && "messages" in body
      ? canonicalThreadPayload(body as never)
      : body;
  return Response.json(normalized);
}
