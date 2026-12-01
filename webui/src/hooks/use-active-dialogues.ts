import { useCallback, useEffect, useLayoutEffect, useMemo, useReducer, useRef, useState } from "react";
import type { NanobotClient } from "@/lib/nanobot-client";
import { useQueuedGuidanceChatIds } from "@/lib/queued-guidance-presence";
import { readReloadCache, writeReloadCache } from "@/lib/reload-cache";
import type { EnrichedSession } from "@/lib/session-intelligence";

export interface ActiveDialogue {
  key: string;
  title: string;
  handle?: EnrichedSession["session"]["handle"];
  projectName?: string;
  reason: "running" | "queued" | "recovery" | "updated" | "recent" | "viewed";
}

export const RECENT_CONVERSATION_MS = 30 * 60_000;
export const RECENT_VIEW_MS = 8 * 60 * 60_000;
const EMPTY_VIEWS: ReadonlyMap<string, number> = new Map();

function recentViews(value: unknown, now: number): Map<string, number> {
  return new Map(Array.isArray(value) ? value.filter((row): row is [string, number] =>
    Array.isArray(row) && typeof row[0] === "string" && typeof row[1] === "number"
    && row[1] <= now && row[1] + RECENT_VIEW_MS > now) : []);
}

/** Explicit navigation only. Temporary conversation keys never enter the reload cache. */
export function useDialogueViews() {
  const [views, setViews] = useState(() => recentViews(readReloadCache("dialogueViews"), Date.now()));
  const recordView = useCallback((key: string, temporary: boolean) => {
    const now = Date.now();
    setViews(previous => recentViews([...previous], now).set(key, now));
    if (!temporary) {
      const saved = recentViews(readReloadCache("dialogueViews"), now);
      writeReloadCache("dialogueViews", [...saved.set(key, now)]);
    }
  }, []);
  return { views, recordView };
}

export type DialogueCandidate = Pick<EnrichedSession, "session" | "title" | "archived" | "attention"> & {
  project?: Pick<EnrichedSession["project"], "name" | "isGeneral">;
};

/** One shell per gateway. Neither pane visibility nor sidebar sorting owns membership. */
export function useActiveDialogues(client: Pick<NanobotClient, "onTaskNotice">, candidates: readonly DialogueCandidate[], views = EMPTY_VIEWS): ActiveDialogue[] {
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
    for (const { session, title, archived, attention, project } of candidates) {
      if (archived || session.archived) continue;
      const lastActivity = Math.max(session.conversationActivityMs ?? 0, completions.get(session.chatId) ?? 0);
      const expiry = lastActivity + RECENT_CONVERSATION_MS;
      const viewExpiry = (views.get(session.key) ?? -Infinity) + RECENT_VIEW_MS;
      const reason = attention === "recovery" ? "recovery"
        : attention === "running" ? "running"
        : queued.has(session.chatId) ? "queued"
        : attention === "updated" ? "updated"
        : lastActivity > 0 && expiry > now ? "recent"
        : viewExpiry > now ? "viewed" : null;
      if (!reason) continue;
      const projectName = project && !project.isGeneral ? project.name : undefined;
      members.set(session.key, { key: session.key, title, handle: session.handle, projectName, reason });
      if (reason === "recent") expiresAt = Math.min(expiresAt, expiry);
      if (reason === "viewed") expiresAt = Math.min(expiresAt, viewExpiry);
    }
    const rows: ActiveDialogue[] = [];
    for (const key of previousOrder.current) {
      const row = members.get(key);
      if (row) { rows.push(row); members.delete(key); }
    }
    return { rows: rows.concat([...members.values()]), expiresAt };
  }, [candidates, completions, queued, tick, views]);
  useLayoutEffect(() => { previousOrder.current = rows.map(row => row.key); }, [rows]);
  useEffect(() => {
    if (!Number.isFinite(expiresAt)) return;
    const timer = window.setTimeout(expire, Math.min(2_147_483_647, Math.max(0, expiresAt - Date.now())));
    return () => window.clearTimeout(timer);
  }, [expiresAt, tick]);
  return rows;
}
