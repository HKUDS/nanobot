import { useEffect, useLayoutEffect, useMemo, useReducer, useRef, useState } from "react";
import type { NanobotClient } from "@/lib/nanobot-client";
import { useQueuedGuidanceChatIds } from "@/lib/queued-guidance-presence";
import type { EnrichedSession } from "@/lib/session-intelligence";

export interface ActiveDialogue {
  key: string;
  title: string;
  reason: "running" | "queued" | "recovery" | "updated" | "recent";
}

export const RECENT_CONVERSATION_MS = 30 * 60_000;
export type DialogueCandidate = Pick<EnrichedSession, "session" | "title" | "archived" | "attention">;

/** One shell per gateway. Neither pane visibility nor sidebar sorting owns membership. */
export function useActiveDialogues(client: Pick<NanobotClient, "onTaskNotice">, candidates: readonly DialogueCandidate[]): ActiveDialogue[] {
  const queued = useQueuedGuidanceChatIds();
  const [completions, setCompletions] = useState(() => new Map<string, number>());
  useEffect(() => client.onTaskNotice(({ event }) => {
    if (event.event !== "turn_end") return;
    const now = Date.now();
    // Covers temporary chats and the interval before a durable list refresh.
    setCompletions(previous => new Map([...previous].filter(([, at]) => at + RECENT_CONVERSATION_MS > now)).set(event.chat_id, now));
  }), [client]);

  const [tick, expire] = useReducer(n => n + 1, 0);
  const previousOrder = useRef<string[]>([]);
  const { rows, expiresAt } = useMemo(() => {
    const now = Date.now();
    const members = new Map<string, ActiveDialogue>();
    let expiresAt = Infinity;
    for (const { session, title, archived, attention } of candidates) {
      if (archived || session.archived) continue;
      const lastActivity = Math.max(session.conversationActivityMs ?? 0, completions.get(session.chatId) ?? 0);
      const expiry = lastActivity + RECENT_CONVERSATION_MS;
      const reason = attention === "recovery" ? "recovery"
        : attention === "running" ? "running"
        : queued.has(session.chatId) ? "queued"
        : attention === "updated" ? "updated"
        : lastActivity > 0 && expiry > now ? "recent" : null;
      if (!reason) continue;
      members.set(session.key, { key: session.key, title, reason });
      if (reason === "recent") expiresAt = Math.min(expiresAt, expiry);
    }
    const rows: ActiveDialogue[] = [];
    for (const key of previousOrder.current) {
      const row = members.get(key);
      if (row) { rows.push(row); members.delete(key); }
    }
    return { rows: rows.concat([...members.values()]), expiresAt };
  }, [candidates, completions, queued, tick]);
  useLayoutEffect(() => { previousOrder.current = rows.map(row => row.key); }, [rows]);
  useEffect(() => {
    if (!Number.isFinite(expiresAt)) return;
    const timer = window.setTimeout(expire, Math.min(2_147_483_647, Math.max(0, expiresAt - Date.now())));
    return () => window.clearTimeout(timer);
  }, [expiresAt, tick]);
  return rows;
}
