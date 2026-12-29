import { useContext, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { WaitingPromptQueue, type WaitingRun } from "../../../../packages/client-core/waiting-prompt";
import { queueActions, restoreQueuedPrompts, type QueuedPrompt, type QueuedPromptDelivery } from "@/application/composer/queue";
import type { AttachedImage, RestoredReadyImage } from "@/hooks/useAttachedImages";
import { QueuedGuidanceContext, type QueuedGuidance } from "@/lib/queued-guidance-presence";

export type { QueuedPrompt, QueuedPromptContent } from "@/application/composer/queue";

let pageIds = new WeakMap<QueuedGuidance, string>();

function pageId(owner: QueuedGuidance): string {
  const current = pageIds.get(owner);
  if (current) return current;
  const id = crypto.randomUUID();
  pageIds.set(owner, id);
  return id;
}

function readQueuedPrompts(storageKey: string, owner: QueuedGuidance): QueuedPrompt[] {
  try {
    const raw = window.localStorage.getItem(storageKey);
    return raw ? restoreQueuedPrompts(JSON.parse(raw), pageId(owner)) : [];
  } catch {
    return [];
  }
}

function storeQueuedPrompts(storageKey: string, items: readonly QueuedPrompt[]) {
  try {
    if (items.length > 0) window.localStorage.setItem(storageKey, JSON.stringify(items));
    else window.localStorage.removeItem(storageKey);
  } catch {
    // Storage is optional. The in-memory queue remains usable.
  }
}

const queuedPromptStores = new Map<string, { owner: QueuedGuidance; store: WaitingPromptQueue<QueuedPrompt> }>();

function queuedPromptStoreFor(
  storageKey: string | null,
  temporaryChatId: string | undefined,
  owner: QueuedGuidance,
): WaitingPromptQueue<QueuedPrompt> {
  const cleanTempId = !storageKey ? temporaryChatId?.trim() || undefined : undefined;
  const memoryKey = storageKey ?? (cleanTempId ? `temporary:${cleanTempId}` : null);
  const current = memoryKey ? queuedPromptStores.get(memoryKey) : undefined;
  if (current?.owner === owner) return current.store;
  function retain() {
    if (memoryKey && !owner.retired) queuedPromptStores.set(memoryKey, { owner, store });
  }
  const store = new WaitingPromptQueue<QueuedPrompt>(storageKey ? readQueuedPrompts(storageKey, owner) : [], {
    persistent: !!storageKey,
    retainInMemory: !!cleanTempId,
    pageId: () => pageId(owner),
    retired: () => owner.retired,
    persist: (items, previous) => {
      const hasItems = items.length > 0;
      const hadItems = previous.length > 0;
      if (storageKey) {
        storeQueuedPrompts(storageKey, items);
        if (hadItems !== hasItems) owner.publishStored(storageKey, hasItems);
      } else if (cleanTempId && hadItems !== hasItems) {
        owner.publishTemporary(cleanTempId, hasItems);
      }
    },
    retain,
    release: () => { if (memoryKey && queuedPromptStores.get(memoryKey)?.store === store) queuedPromptStores.delete(memoryKey); },
  });
  retain();
  return store;
}

function expireQueuedPromptAuthorization(): void {
  pageIds = new WeakMap();
  for (const { store } of queuedPromptStores.values()) store.pause();
}

if (typeof window !== "undefined") {
  window.addEventListener("pagehide", expireQueuedPromptAuthorization);
  document.addEventListener("freeze", expireQueuedPromptAuthorization);
}

export function readyImagesToQueuedImages(images: AttachedImage[]): RestoredReadyImage[] {
  return images.map(({ id, dataUrl, local, kind, file }) => ({ id, dataUrl, local, kind, name: file.name }));
}

export function useQueuedPrompt(
  pendingQueueKey: string | null,
  { isStreaming, activeTurnId, completedTurnIds }: WaitingRun,
  { disabled, onSend, validate, onSendAttempt }: QueuedPromptDelivery,
  temporaryChatId?: string,
) {
  const queue = useContext(QueuedGuidanceContext);
  const storageKey = queue.storageKey(pendingQueueKey);
  const store = useMemo(
    () => queuedPromptStoreFor(storageKey, temporaryChatId, queue),
    [queue, storageKey, temporaryChatId],
  );
  const snapshot = useSyncExternalStore(store.subscribe, store.getSnapshot);
  const counter = useRef(0);
  const actions = useMemo(() => queueActions(
    store, snapshot, { isStreaming, activeTurnId, completedTurnIds }, { disabled, onSend, validate, onSendAttempt },
    () => ({ id: `queued-prompt-${Date.now()}-${++counter.current}`, autoSendPageId: pageId(queue) }),
  ), [store, snapshot, isStreaming, activeTurnId, completedTurnIds, disabled, onSend, validate, onSendAttempt, queue]);
  const previous = useRef(store);
  // Child effects run before the pane attaches. Let it replay the previous turn’s buffered
  // reply before an idle queue can append a new prompt, without waiting for history to load.
  const [ready, setReady] = useState(snapshot.items.length === 0 || isStreaming);
  useEffect(() => {
    if (!ready) {
      setReady(true);
      return;
    }
    const switched = previous.current !== store;
    previous.current = store;
    actions.observe(switched);
  }, [actions, ready, store]);
  return actions;
}
