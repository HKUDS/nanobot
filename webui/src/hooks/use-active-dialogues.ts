import { useCallback, useEffect, useLayoutEffect, useMemo, useReducer, useRef, useState } from "react";
import type { NanobotClient } from "@/lib/nanobot-client";
import { useQueuedGuidanceChatIds } from "@/lib/queued-guidance-presence";
import type { EnrichedSession } from "@/lib/session-intelligence";
import type { ActiveDialogueRow } from "@/lib/types";

type WorkbenchTab = Partial<Pick<EnrichedSession, "workbenchTabKey" | "workbenchTabTitle">>;

export interface ActiveDialogue extends WorkbenchTab, Partial<Pick<ActiveDialogueRow, "running" | "unread" | "pinned">> {
  key: string;
  title: string;
  handle?: EnrichedSession["session"]["handle"];
  projectKey?: string;
  projectName?: string;
  reason: "running" | "queued" | "recovery" | "updated" | "pinned" | "recent" | "viewed";
  pinnable?: boolean;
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
  // Keep a clear in flight until a snapshot acknowledges it.
  const unread = useRef(new Map<string, "unread" | "clearing">());
  useEffect(() => {
    const unsubscribe = client.onActiveDialogues(next => {
      const previous = unread.current;
      unread.current = new Map();
      for (const { key, unread: pending } of next) {
        if (pending) unread.current.set(key, previous.get(key) ?? "unread");
      }
      setSharedRows(next);
    });
    const offStatus = client.onStatus(status => {
      setOnline(status === "open");
      if (status === "open") client.requestActiveDialogues();
      else unread.current.clear();
    });
    return () => { offStatus(); unsubscribe(); };
  }, [client]);

  const clearVisible = useCallback((keys: ReadonlySet<string>) => {
    for (const key of keys) {
      if (unread.current.get(key) !== "unread") continue;
      unread.current.set(key, "clearing");
      client.updateActiveDialogue(key, { unread: false });
    }
  }, [client]);
  const recordView = useCallback((key: string, temporary: boolean) => {
    if (temporary) setViews(previous => renew(previous, key, RECENT_VIEW_MS));
    else {
      if (unread.current.has(key)) unread.current.set(key, "clearing");
      client.updateActiveDialogue(key, { viewed: true, unread: false });
    }
  }, [client]);
  const togglePin = useCallback((key: string, pinned: boolean) => {
    client.updateActiveDialogue(key, { pinned });
  }, [client]);
  return { sharedRows, online, views, recordView, clearVisible, togglePin };
}

export type TemporaryDialogue = Pick<EnrichedSession, "session" | "title" | "attention">;
interface Inputs {
  catalog: ReadonlyMap<string, Pick<EnrichedSession, "session" | "title" | "project"> & WorkbenchTab>;
  temporary: readonly TemporaryDialogue[];
  feed: ReturnType<typeof useDialogueFeed>;
  updatedChatIds: ReadonlySet<string>;
  visible: ReadonlySet<string>;
  deleting: ReadonlySet<string>;
  archived: ReadonlySet<string>;
  pinnedKeys?: readonly string[];
  fallbackTitle?: string;
}

export function useActiveDialogues(client: DialogueClient, {
  catalog, temporary, feed, deleting, archived, updatedChatIds, visible, pinnedKeys, fallbackTitle = "New topic",
}: Inputs) {
  const { sharedRows, online, views, clearVisible } = feed;
  useEffect(() => { if (online) clearVisible(visible); }, [clearVisible, online, sharedRows, visible]);

  const previousUpdates = useRef(updatedChatIds);
  const pendingUpdates = useRef(new Set<string>());
  useEffect(() => {
    if (updatedChatIds !== previousUpdates.current) {
      for (const id of updatedChatIds) if (!previousUpdates.current.has(id)) pendingUpdates.current.add(id);
      previousUpdates.current = updatedChatIds;
    }
    for (const id of pendingUpdates.current) {
      if (updatedChatIds.has(id)) {
        const key = client.sessionKeyForChat(id);
        if (!key) continue;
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
    for (const id of queued) {
      if (reportedQueues.current.has(id)) continue;
      const key = client.sessionKeyForChat(id);
      if (!key || !catalog.has(key) || archived.has(key)) continue;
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

  const previousAnchors = useRef<ReadonlyMap<string, number>>(new Map());
  const [tick, expire] = useReducer(n => n + 1, 0);
  const { rows, anchors, expiresAt } = useMemo(() => {
    const now = Date.now();
    let expiresAt = Infinity;
    function timedReason(recent = 0, viewed = 0): ActiveDialogue["reason"] | null {
      const until = recent > now ? recent : viewed;
      if (!(until > now)) return null;
      expiresAt = Math.min(expiresAt, until);
      return recent > now ? "recent" : "viewed";
    }
    const local = new Map<string, ActiveDialogue>();
    for (const { session, title, attention } of temporary) {
      const reason = attention === "running" ? "running" : queued.has(session.chatId) ? "queued"
        : timedReason(completions.get(session.chatId), views.get(session.key));
      if (reason) local.set(session.key, { key: session.key, title, reason, pinned: false, pinnable: false });
    }
    const anchors = new Map<string, number>();
    if (local.size) {
      let tail = sharedRows.reduce((max, row) => Math.max(max, row.sequence), -1);
      for (const [key, sequence] of previousAnchors.current) {
        if (!local.has(key)) continue;
        anchors.set(key, sequence);
        tail = Math.max(tail, sequence);
      }
      for (const key of local.keys()) if (!anchors.has(key)) anchors.set(key, tail);
    }

    const pinnedSet = pinnedKeys ? new Set(pinnedKeys) : null;
    const seenShared = new Set<string>();
    const pinnedShared: ActiveDialogueRow[] = [];
    const unpinnedShared: ActiveDialogueRow[] = [];
    for (const row of sharedRows) {
      seenShared.add(row.key);
      const pinned = pinnedSet ? pinnedSet.has(row.key) : row.pinned;
      (pinned ? pinnedShared : unpinnedShared).push(row);
    }
    if (pinnedSet) unpinnedShared.sort((a, b) => a.sequence - b.sequence);

    const pinnedRows: ActiveDialogue[] = [];
    const unpinnedRows: ActiveDialogue[] = [];
    const slots = anchors.entries();
    let slot = slots.next();
    function emitLocalBefore(sequence: number) {
      while (!slot.done && slot.value[1] < sequence) {
        unpinnedRows.push(local.get(slot.value[0])!);
        slot = slots.next();
      }
    }
    function buildSharedEntry(row: ActiveDialogueRow, pinned: boolean): ActiveDialogue | null {
      if (deleting.has(row.key) || archived.has(row.key)) return null;
      const reason = row.recovery ? "recovery" : row.running ? "running" : row.queued ? "queued"
        : row.unread ? "updated" : pinned ? "pinned" : timedReason(row.active_until_ms, row.viewed_until_ms);
      if (!reason) return null;
      const info = catalog.get(row.key);
      return {
        key: row.key,
        title: info?.title ?? fallbackTitle,
        handle: info?.session.handle,
        projectKey: info?.project.key ?? undefined,
        projectName: info && !info.project.isGeneral ? info.project.name : undefined,
        reason,
        running: row.running,
        unread: row.unread,
        pinned,
        pinnable: true,
        workbenchTabKey: info?.workbenchTabKey ?? null,
        workbenchTabTitle: info?.workbenchTabTitle ?? null,
      };
    }
    for (const row of pinnedShared) {
      const entry = buildSharedEntry(row, true);
      if (entry) pinnedRows.push(entry);
    }
    if (pinnedKeys) {
      for (const key of pinnedKeys) {
        if (seenShared.has(key) || deleting.has(key) || archived.has(key)) continue;
        const info = catalog.get(key);
        if (!info) continue;
        pinnedRows.push({
          key,
          title: info.title,
          handle: info.session.handle,
          projectKey: info.project.key ?? undefined,
          projectName: !info.project.isGeneral ? info.project.name : undefined,
          reason: "pinned",
          running: false,
          unread: false,
          pinned: true,
          pinnable: true,
          workbenchTabKey: info.workbenchTabKey ?? null,
          workbenchTabTitle: info.workbenchTabTitle ?? null,
        });
      }
    }
    for (const row of unpinnedShared) {
      emitLocalBefore(row.sequence);
      const entry = buildSharedEntry(row, false);
      if (entry) unpinnedRows.push(entry);
    }
    emitLocalBefore(Infinity);
    const rows = pinnedRows.length ? [...pinnedRows, ...unpinnedRows] : unpinnedRows;
    return { rows, anchors, expiresAt };
  }, [archived, catalog, completions, deleting, fallbackTitle, pinnedKeys, queued, sharedRows, temporary, tick, views]);
  useLayoutEffect(() => { previousAnchors.current = anchors; }, [anchors]);
  useEffect(() => {
    if (!Number.isFinite(expiresAt)) return;
    const timer = window.setTimeout(expire, Math.min(2_147_483_647, Math.max(0, expiresAt - Date.now())));
    return () => window.clearTimeout(timer);
  }, [expiresAt, tick]);
  return rows;
}
