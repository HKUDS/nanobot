import { useCallback, useEffect, useLayoutEffect, useMemo, useReducer, useRef, useState } from "react";
import type { NanobotClient } from "@/lib/nanobot-client";
import { useQueuedGuidanceChatIds } from "@/lib/queued-guidance-presence";
import type { EnrichedSession } from "@/lib/session-intelligence";
import type { ActiveDialogueRow } from "@/lib/types";

export interface ActiveDialogue {
  key: string;
  title: string;
  handle?: EnrichedSession["session"]["handle"];
  projectKey?: string;
  projectName?: string;
  reason: "running" | "queued" | "recovery" | "updated" | "pinned" | "recent" | "viewed";
  // Recovery and queue labels can mask these independent feed signals.
  running?: boolean;
  unread?: boolean;
  pinned?: boolean;
  pinnable?: boolean;
  workbenchTabKey?: string | null;
  workbenchTabTitle?: string | null;
}

export const RECENT_CONVERSATION_MS = 30 * 60_000;
export const RECENT_VIEW_MS = 8 * 60 * 60_000;

type DialogueClient = Pick<NanobotClient, "onTaskNotice" | "onStatus" | "onActiveDialogues" | "requestActiveDialogues" | "updateActiveDialogue" | "sessionKeyForChat">;

function renew(previous: ReadonlyMap<string, number>, key: string, duration: number) {
  const now = Date.now();
  return new Map([...previous].filter(([, until]) => until > now)).set(key, now + duration);
}

export function useDialogueFeed(client: DialogueClient) {
  const [sharedRows, setSharedRows] = useState<ActiveDialogueRow[]>([]);
  const [online, setOnline] = useState(false);
  const [views, setViews] = useState(() => new Map<string, number>());
  const clearing = useRef(new Set<string>());
  const unread = useRef(new Set<string>());
  useEffect(() => {
    const unsubscribe = client.onActiveDialogues(next => {
      unread.current = new Set(next.filter(row => row.unread).map(row => row.key));
      for (const key of clearing.current) if (!unread.current.has(key)) clearing.current.delete(key);
      setSharedRows(next);
    });
    const offStatus = client.onStatus(status => {
      setOnline(status === "open");
      if (status === "open") client.requestActiveDialogues();
      else { clearing.current.clear(); unread.current.clear(); }
    });
    return () => { offStatus(); unsubscribe(); };
  }, [client]);

  const clearVisible = useCallback((keys: ReadonlySet<string>) => {
    for (const key of keys) {
      if (!unread.current.has(key) || clearing.current.has(key)) continue;
      clearing.current.add(key);
      client.updateActiveDialogue(key, { unread: false });
    }
  }, [client]);
  // Only navigation intent renews a visit. Mounting/reading a visible pane can clear unread independently.
  const recordView = useCallback((key: string, temporary: boolean) => {
    if (temporary) setViews(previous => renew(previous, key, RECENT_VIEW_MS));
    else {
      if (unread.current.has(key)) clearing.current.add(key);
      client.updateActiveDialogue(key, { viewed: true, unread: false });
    }
  }, [client]);
  const togglePin = useCallback((key: string, pinned: boolean) => {
    client.updateActiveDialogue(key, { pinned });
  }, [client]);
  return { sharedRows, online, views, recordView, clearVisible, togglePin };
}

export type TemporaryDialogue = Pick<EnrichedSession, "session" | "title" | "attention">;
type Catalogue = ReadonlyMap<
  string,
  Pick<EnrichedSession, "session" | "title" | "project">
  & Partial<Pick<EnrichedSession, "workbenchTabKey" | "workbenchTabTitle">>
>;
interface Inputs {
  catalog: Catalogue;
  temporary: readonly TemporaryDialogue[];
  feed: ReturnType<typeof useDialogueFeed>;
  updatedChatIds: ReadonlySet<string>;
  visible: ReadonlySet<string>;
  deleting: ReadonlySet<string>;
  archived: ReadonlySet<string>;
  fallbackTitle?: string;
}

function reasonFor(row: ActiveDialogueRow, now: number): ActiveDialogue["reason"] | null {
  return row.recovery ? "recovery" : row.running ? "running" : row.queued ? "queued" : row.unread ? "updated"
    : row.pinned ? "pinned" : row.active_until_ms > now ? "recent" : row.viewed_until_ms > now ? "viewed" : null;
}

export function useActiveDialogues(client: DialogueClient, {
  catalog, temporary, feed, deleting, archived, updatedChatIds, visible, fallbackTitle = "New topic",
}: Inputs) {
  const { sharedRows, online, views, clearVisible } = feed;
  useEffect(() => { if (online) clearVisible(visible); }, [clearVisible, online, sharedRows, visible]);

  // Publish only a new *local* unread edge. An inactive window must not reassert its
  // old marker on refresh, or when a stale notice follows a read on another device.
  const previousUpdates = useRef(updatedChatIds);
  const pendingUpdates = useRef(new Set<string>());
  useEffect(() => {
    if (updatedChatIds !== previousUpdates.current) {
      for (const id of updatedChatIds) if (!previousUpdates.current.has(id)) pendingUpdates.current.add(id);
      previousUpdates.current = updatedChatIds;
    }
    for (const id of pendingUpdates.current) {
      const key = client.sessionKeyForChat(id);
      if (updatedChatIds.has(id)) {
        if (!key) continue; // The first channel notice can precede its catalog mapping.
        if (!visible.has(key) && !archived.has(key)) {
          if (!online || !catalog.has(key)) continue;
          client.updateActiveDialogue(key, { unread: true });
        }
      }
      pendingUpdates.current.delete(id);
    }
  }, [archived, catalog, client, online, updatedChatIds, visible]);

  const queued = useQueuedGuidanceChatIds();
  const reportedQueues = useRef(new Map<string, string>());
  useEffect(() => {
    if (!online) return;
    // Scan only actual local queues. A missing catalog row (including staged delete)
    // isn't a dequeue, and an empty composer here can't clear another host's queue.
    for (const id of queued) {
      const key = client.sessionKeyForChat(id);
      if (!key || reportedQueues.current.has(id) || !catalog.has(key) || archived.has(key)) continue;
      client.updateActiveDialogue(key, { queued: true });
      reportedQueues.current.set(id, key);
    }
    for (const [id, key] of reportedQueues.current) {
      if (queued.has(id)) continue;
      client.updateActiveDialogue(key, { queued: false });
      reportedQueues.current.delete(id);
    }
  }, [archived, catalog, client, online, queued]);

  const [completions, setCompletions] = useState(() => new Map<string, number>());
  useEffect(() => client.onTaskNotice(({ temporary: privateChat, event }) => {
    if (privateChat && event.event === "turn_end") setCompletions(previous => renew(previous, event.chat_id, RECENT_CONVERSATION_MS));
  }), [client]);

  // A temporary admission lives between server sequence numbers. Hiding a durable
  // row changes neither its slot nor this anchor; a true re-entry has a new sequence.
  const previousAnchors = useRef<ReadonlyMap<string, number>>(new Map());
  const [tick, expire] = useReducer(n => n + 1, 0);
  const { rows, anchors, expiresAt } = useMemo(() => {
    const now = Date.now();
    let expiresAt = Infinity;
    const local = new Map<string, ActiveDialogue>();
    for (const { session, title, attention } of temporary) {
      const recent = completions.get(session.chatId) ?? 0;
      const viewed = views.get(session.key) ?? 0;
      const reason = attention === "running" ? "running" : queued.has(session.chatId) ? "queued"
        : recent > now ? "recent" : viewed > now ? "viewed" : null;
      if (!reason) continue;
      local.set(session.key, { key: session.key, title, reason, pinned: false, pinnable: false });
      if (reason === "recent") expiresAt = Math.min(expiresAt, recent);
      if (reason === "viewed") expiresAt = Math.min(expiresAt, viewed);
    }
    const anchors = new Map<string, number>();
    let tail = sharedRows.reduce((max, row) => Math.max(max, row.sequence), -1);
    for (const [key, sequence] of previousAnchors.current) {
      if (!local.has(key)) continue;
      anchors.set(key, sequence);
      tail = Math.max(tail, sequence);
    }
    for (const key of local.keys()) if (!anchors.has(key)) anchors.set(key, tail);

    const rows: ActiveDialogue[] = [];
    const slots = anchors.entries();
    let slot = slots.next();
    function emitLocalBefore(sequence: number) {
      while (!slot.done && slot.value[1] < sequence) {
        rows.push(local.get(slot.value[0])!);
        slot = slots.next();
      }
    }
    for (const row of sharedRows) {
      if (!row.pinned) emitLocalBefore(row.sequence);
      if (deleting.has(row.key) || archived.has(row.key)) continue;
      const reason = reasonFor(row, now);
      if (!reason) continue;
      if (reason === "recent") expiresAt = Math.min(expiresAt, row.active_until_ms);
      if (reason === "viewed") expiresAt = Math.min(expiresAt, row.viewed_until_ms);
      const info = catalog.get(row.key);
      rows.push({
        key: row.key,
        title: info?.title ?? fallbackTitle,
        handle: info?.session.handle,
        projectKey: info?.project.key ?? undefined,
        projectName: info && !info.project.isGeneral ? info.project.name : undefined,
        reason,
        running: row.running,
        unread: row.unread,
        pinned: row.pinned,
        pinnable: true,
        workbenchTabKey: info?.workbenchTabKey ?? null,
        workbenchTabTitle: info?.workbenchTabTitle ?? null,
      });
    }
    emitLocalBefore(Infinity);
    return { rows, anchors, expiresAt };
  }, [archived, catalog, completions, deleting, fallbackTitle, queued, sharedRows, temporary, tick, views]);
  useLayoutEffect(() => { previousAnchors.current = anchors; }, [anchors]);
  useEffect(() => {
    if (!Number.isFinite(expiresAt)) return;
    const timer = window.setTimeout(expire, Math.min(2_147_483_647, Math.max(0, expiresAt - Date.now())));
    return () => window.clearTimeout(timer);
  }, [expiresAt, tick]);
  return rows;
}
