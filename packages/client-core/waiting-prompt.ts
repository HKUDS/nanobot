export interface WaitingPrompt {
  autoAfterTurnId?: string;
  autoPaused?: boolean;
  autoSendPageId?: string;
}

export function pausePrompt<P extends WaitingPrompt>(prompt: P): P {
  return { ...prompt, autoAfterTurnId: undefined, autoSendPageId: undefined, autoPaused: true };
}

export function restorePrompt<P extends WaitingPrompt>(prompt: P, pageId: string): P {
  return !prompt.autoPaused && prompt.autoSendPageId === pageId ? prompt : pausePrompt(prompt);
}

export interface WaitingRun {
  isStreaming: boolean;
  activeTurnId: string | null;
  completedTurnIds?: readonly string[];
}

export type WaitingPromptQueueItem = WaitingPrompt & { id: string };

export type WaitingQueueSnapshot<P> = Readonly<{
  items: readonly P[];
  sendingId: string | null;
  error: string | null;
}>;

export class WaitingPromptQueue<P extends WaitingPromptQueueItem> {
  private snapshot: WaitingQueueSnapshot<P>;
  private listeners = new Set<() => void>();
  private wasStreaming = false;

  constructor(initial: readonly P[], private readonly host: {
    persistent: boolean;
    retainInMemory?: boolean;
    pageId: () => string;
    retired: () => boolean;
    persist: (items: readonly P[], previous: readonly P[]) => void;
    retain: () => void;
    release: () => void;
  }) {
    const id = host.pageId();
    this.snapshot = {
      items: initial.map(item => restorePrompt(item, id)),
      sendingId: null,
      error: null,
    };
  }

  getSnapshot = () => this.snapshot;

  subscribe = (listener: () => void) => {
    this.host.retain();
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
      this.release();
    };
  };

  private release() {
    if (
      this.snapshot.sendingId === null
      && !this.listeners.size
      && (!this.host.retainInMemory || this.snapshot.items.length === 0 || this.host.retired())
    ) {
      this.host.release();
    }
  }

  private publish(next: WaitingQueueSnapshot<P>) {
    const previous = this.snapshot.items;
    this.snapshot = next;
    if (next.items !== previous && !this.host.retired()) this.host.persist(next.items, previous);
    for (const listener of this.listeners) listener();
    this.release();
  }

  set = (items: readonly P[]) => {
    if (this.snapshot.sendingId === null && items !== this.snapshot.items) {
      this.publish({ items, sendingId: null, error: null });
    }
  };

  pause = () => {
    const { items } = this.snapshot;
    if (items.some(item => !item.autoPaused)) {
      this.set(items.map(item => (item.autoPaused ? item : pausePrompt(item))));
    }
  };

  observe(run: WaitingRun, disabled: boolean): P | null {
    const previous = this.wasStreaming;
    this.wasStreaming = run.isStreaming;
    const { items, sendingId } = this.snapshot;
    const head = items[0];
    if (!head || sendingId !== null || this.host.retired()) return null;
    const currentPageId = this.host.pageId();
    if (run.isStreaming) {
      if (run.activeTurnId) {
        let changed = false;
        const next = items.map(item => {
          if (item.autoPaused || item.autoSendPageId !== currentPageId || item.autoAfterTurnId === run.activeTurnId) {
            return item;
          }
          changed = true;
          return { ...item, autoAfterTurnId: run.activeTurnId };
        });
        if (changed) this.set(next);
      }
      return null;
    }
    if (disabled || head.autoPaused || head.autoSendPageId !== currentPageId) return null;
    const completed = this.host.persistent && head.autoAfterTurnId
      ? run.completedTurnIds?.includes(head.autoAfterTurnId)
      : previous;
    return completed ? head : null;
  }

  send(
    expectedItems: readonly P[],
    targetId: string,
    send: () => void | boolean | Promise<void | boolean>,
    options?: { clearRemainingTurnBinding?: boolean },
  ): boolean {
    const { items, sendingId } = this.snapshot;
    if (items !== expectedItems || sendingId !== null || this.host.retired()) return false;
    const index = items.findIndex(item => item.id === targetId);
    if (index < 0) return false;
    const inFlightItems = items.map((item, i) => (i === index ? pausePrompt(item) : item));
    this.publish({ items: inFlightItems, sendingId: targetId, error: null });
    const finish = (accepted: void | boolean, error?: unknown) => {
      const failed = accepted === false || error !== undefined;
      if (failed) {
        this.publish({
          items: inFlightItems,
          sendingId: null,
          error: error instanceof Error ? error.message : "Message not sent; queued draft retained",
        });
        return;
      }
      const remaining = inFlightItems
        .filter((_, i) => i !== index)
        .map(item => (options?.clearRemainingTurnBinding && !item.autoPaused
          ? { ...item, autoAfterTurnId: undefined }
          : item));
      this.publish({ items: remaining, sendingId: null, error: null });
    };
    try {
      const result = send();
      if (result instanceof Promise) void result.then((accepted) => finish(accepted), (error: unknown) => finish(false, error));
      else finish(result);
    } catch (error) {
      finish(false, error);
    }
    return true;
  }
}
