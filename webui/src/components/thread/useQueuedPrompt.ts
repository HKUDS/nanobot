import { useContext, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { WaitingPromptStore, type WaitingRun } from "../../../../packages/client-core/waiting-prompt";
import { queueActions, restoreQueuedPrompt, type QueuedPrompt, type QueuedPromptDelivery } from "@/application/composer/queue";
import type { AttachedImage, RestoredReadyImage } from "@/hooks/useAttachedImages";
import { QueuedGuidanceContext, type QueuedGuidance } from "@/lib/queued-guidance-presence";

export { queuedImagesToSendImages, queuedUploadBytes, type QueuedPromptContent } from "@/application/composer/queue";

let pageIds = new WeakMap<QueuedGuidance, string>();

function pageId(owner: QueuedGuidance): string {
  const current = pageIds.get(owner);
  if (current) return current;
  const id = crypto.randomUUID();
  pageIds.set(owner, id);
  return id;
}

function readQueuedPrompt(storageKey: string, owner: QueuedGuidance) {
  try {
    const raw = window.localStorage.getItem(storageKey);
    return raw ? restoreQueuedPrompt(JSON.parse(raw), pageId(owner)) : null;
  } catch {
    return null;
  }
}

function storeQueuedPrompt(storageKey: string, prompt: QueuedPrompt | null) {
  try {
    if (prompt) window.localStorage.setItem(storageKey, JSON.stringify([prompt]));
    else window.localStorage.removeItem(storageKey);
  } catch {
    // Storage is optional. The in-memory queue remains usable.
  }
}

const queuedPromptStores = new Map<string, { owner: QueuedGuidance; store: WaitingPromptStore<QueuedPrompt> }>();

function queuedPromptStoreFor(
  storageKey: string | null,
  temporaryChatId: string | undefined,
  owner: QueuedGuidance,
): WaitingPromptStore<QueuedPrompt> {
  const cleanTempId = !storageKey ? temporaryChatId?.trim() || undefined : undefined;
  const memoryKey = storageKey ?? (cleanTempId ? `temporary:${cleanTempId}` : null);
  const current = memoryKey ? queuedPromptStores.get(memoryKey) : undefined;
  if (current?.owner === owner) return current.store;
  const store = new WaitingPromptStore<QueuedPrompt>(storageKey ? readQueuedPrompt(storageKey, owner) : null, {
    persistent: !!storageKey,
    retainInMemory: !!cleanTempId,
    pageId: () => pageId(owner),
    retired: () => owner.retired,
    persist: (prompt, previous) => {
      if (storageKey) {
        storeQueuedPrompt(storageKey, prompt);
        if (!!previous !== !!prompt) owner.publishStored(storageKey, !!prompt);
      } else if (cleanTempId && !!previous !== !!prompt) {
        owner.publishTemporary(cleanTempId, !!prompt);
      }
    },
    retain: () => { if (memoryKey && !owner.retired) queuedPromptStores.set(memoryKey, { owner, store }); },
    release: () => { if (memoryKey && queuedPromptStores.get(memoryKey)?.store === store) queuedPromptStores.delete(memoryKey); },
  });
  if (memoryKey && !owner.retired) queuedPromptStores.set(memoryKey, { owner, store });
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
  return images.map(({ dataUrl, local, kind, file }) => ({ dataUrl, local, kind, name: file.name }));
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
  const [ready, setReady] = useState(!snapshot.prompt || isStreaming);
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
