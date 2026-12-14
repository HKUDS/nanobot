import { useSyncExternalStore } from "react";

const PREFIX = "nanobot.webui.composerQueuedGuidance.v1:";
const subscribers = new Set<() => void>();
const temporary = new Set<string>();
let snapshot: ReadonlySet<string> | undefined;

export function queuedPromptsStorageKey(key: string | null): string | null {
  const clean = key?.trim();
  return clean ? `${PREFIX}${clean}` : null;
}

function storedAndTemporaryIds(): Set<string> {
  const ids = new Set(temporary);
  try {
    // A queue owns a key only while nonempty. Never load attachment payloads into the shell.
    for (let i = 0; i < localStorage.length; i++) {
      const key = localStorage.key(i);
      if (key?.startsWith(PREFIX)) ids.add(key.slice(PREFIX.length));
    }
  } catch { /* Storage is optional. Same-page queue changes still work. */ }
  return ids;
}

const getSnapshot = () => snapshot ??= storedAndTemporaryIds();

function setPresence(id: string, present: boolean) {
  const current = getSnapshot();
  if (current.has(id) === present) return;
  const next = new Set(current);
  if (present) next.add(id); else next.delete(id);
  snapshot = next;
  for (const notify of subscribers) notify();
}

export function publishStoredQueuePresence(storageKey: string, present: boolean) {
  setPresence(storageKey.slice(PREFIX.length), present);
}

export function publishTemporaryQueuePresence(chatId: string, present: boolean) {
  if (present) temporary.add(chatId); else temporary.delete(chatId);
  setPresence(chatId, present);
}

function syncStorage(event: StorageEvent) {
  if (event.storageArea !== localStorage) return;
  if (event.key?.startsWith(PREFIX)) publishStoredQueuePresence(event.key, event.newValue !== null);
  else if (event.key === null) {
    snapshot = storedAndTemporaryIds();
    for (const notify of subscribers) notify();
  }
}

function subscribe(notify: () => void) {
  if (!subscribers.size) window.addEventListener("storage", syncStorage);
  subscribers.add(notify);
  return () => {
    subscribers.delete(notify);
    if (!subscribers.size) {
      window.removeEventListener("storage", syncStorage);
      snapshot = undefined;
    }
  };
}

export function useQueuedGuidanceChatIds() {
  return useSyncExternalStore(subscribe, getSnapshot);
}
