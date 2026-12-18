import { createContext, useContext, useSyncExternalStore } from "react";
import { composerStoragePrefix } from "./composer-draft";

/** One authenticated shell owns both waiting messages and their sidebar badges. */
export class QueuedGuidance {
  private readonly prefix: string;
  private readonly subscribers = new Set<() => void>();
  private readonly temporary = new Set<string>();
  private snapshot?: ReadonlySet<string>;
  retired = false;

  constructor(scope?: string) {
    this.prefix = composerStoragePrefix("queue", scope);
  }

  storageKey(key: string | null) {
    const clean = key?.trim();
    return clean ? this.prefix + clean : null;
  }

  private storedAndTemporaryIds(): Set<string> {
    const ids = new Set(this.temporary);
    try {
      // A queue owns a key only while nonempty. Never load attachment payloads into the shell.
      for (let i = 0; i < localStorage.length; i++) {
        const key = localStorage.key(i);
        if (key?.startsWith(this.prefix)) ids.add(key.slice(this.prefix.length));
      }
    } catch { /* Storage is optional. Same-page queue changes still work. */ }
    return ids;
  }

  getSnapshot = () => this.snapshot ??= this.storedAndTemporaryIds();

  private setPresence(id: string, present: boolean) {
    const current = this.getSnapshot();
    if (current.has(id) === present) return;
    const next = new Set(current);
    if (present) next.add(id); else next.delete(id);
    this.snapshot = next;
    for (const notify of this.subscribers) notify();
  }

  publishStored(storageKey: string, present: boolean) {
    this.setPresence(storageKey.slice(this.prefix.length), present);
  }

  publishTemporary(chatId: string, present: boolean) {
    if (present) this.temporary.add(chatId); else this.temporary.delete(chatId);
    this.setPresence(chatId, present);
  }

  private syncStorage = (event: StorageEvent) => {
    if (event.storageArea !== localStorage) return;
    if (event.key?.startsWith(this.prefix)) this.publishStored(event.key, event.newValue !== null);
    else if (event.key === null) {
      this.snapshot = this.storedAndTemporaryIds();
      for (const notify of this.subscribers) notify();
    }
  };

  subscribe = (notify: () => void) => {
    if (!this.subscribers.size) window.addEventListener("storage", this.syncStorage);
    this.subscribers.add(notify);
    return () => {
      this.subscribers.delete(notify);
      if (!this.subscribers.size) {
        window.removeEventListener("storage", this.syncStorage);
        this.snapshot = undefined;
      }
    };
  };
}

export const QueuedGuidanceContext = createContext(new QueuedGuidance());

export function useQueuedGuidanceChatIds() {
  const queue = useContext(QueuedGuidanceContext);
  return useSyncExternalStore(queue.subscribe, queue.getSnapshot);
}
