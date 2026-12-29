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

type Snapshot<P> = Readonly<{ prompt: P | null; sending: boolean; error: string | null }>;

export class WaitingPromptStore<P extends WaitingPrompt> {
  private snapshot: Snapshot<P>;
  private listeners = new Set<() => void>();
  private wasStreaming = false;

  constructor(initial: P | null, private readonly host: {
    persistent: boolean;
    retainInMemory?: boolean;
    pageId: () => string;
    retired: () => boolean;
    persist: (prompt: P | null, previous: P | null) => void;
    retain: () => void;
    release: () => void;
  }) {
    this.snapshot = { prompt: initial ? restorePrompt(initial, host.pageId()) : null, sending: false, error: null };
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
      !this.snapshot.sending
      && !this.listeners.size
      && (!this.host.retainInMemory || !this.snapshot.prompt || this.host.retired())
    ) {
      this.host.release();
    }
  }

  private publish(next: Snapshot<P>) {
    const previous = this.snapshot.prompt;
    this.snapshot = next;
    if (next.prompt !== previous && !this.host.retired()) this.host.persist(next.prompt, previous);
    for (const listener of this.listeners) listener();
    this.release();
  }

  set = (prompt: P | null) => {
    if (!this.snapshot.sending && prompt !== this.snapshot.prompt) this.publish({ prompt, sending: false, error: null });
  };

  pause = () => {
    const { prompt } = this.snapshot;
    if (prompt && !prompt.autoPaused) this.set(pausePrompt(prompt));
  };

  observe(run: WaitingRun, disabled: boolean): P | null {
    const previous = this.wasStreaming;
    this.wasStreaming = run.isStreaming;
    const { prompt, sending } = this.snapshot;
    if (!prompt || sending || this.host.retired() || prompt.autoPaused || prompt.autoSendPageId !== this.host.pageId()) return null;
    if (run.isStreaming) {
      if (run.activeTurnId && run.activeTurnId !== prompt.autoAfterTurnId) {
        this.set({ ...prompt, autoAfterTurnId: run.activeTurnId });
      }
      return null;
    }
    if (disabled) return null;
    const completed = this.host.persistent && prompt.autoAfterTurnId
      ? run.completedTurnIds?.includes(prompt.autoAfterTurnId) : previous;
    return completed ? prompt : null;
  }

  send(expected: P | null, prompt: P, send: () => void | boolean | Promise<void | boolean>): boolean {
    if (this.snapshot.prompt !== expected || this.snapshot.sending || this.host.retired()) return false;
    const retained = pausePrompt(prompt);
    this.publish({ prompt: retained, sending: true, error: null });
    const finish = (accepted: void | boolean, error?: unknown) => {
      const failed = accepted === false || error !== undefined;
      this.publish({
        prompt: failed ? retained : null,
        sending: false,
        error: failed ? error instanceof Error ? error.message : "Message not sent; queued draft retained" : null,
      });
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

export type WaitingPromptQueueItem = WaitingPrompt & { id: string };

export type WaitingQueueSnapshot<P> = Readonly<{
  items: readonly P[];
  sendingId: string | null;
  sending: boolean;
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
      sending: false,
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
      !this.snapshot.sending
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
    if (!this.snapshot.sending && items !== this.snapshot.items) {
      this.publish({ items, sendingId: null, sending: false, error: null });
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
    const { items, sending } = this.snapshot;
    const head = items[0];
    if (!head || sending || this.host.retired()) return null;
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
    if (this.snapshot.items !== expectedItems || this.snapshot.sending || this.host.retired()) return false;
    const index = this.snapshot.items.findIndex(item => item.id === targetId);
    if (index < 0) return false;
    const retained = pausePrompt(this.snapshot.items[index]);
    const inFlightItems = this.snapshot.items.map((item, i) => (i === index ? retained : item));
    this.publish({ items: inFlightItems, sendingId: targetId, sending: true, error: null });
    const finish = (accepted: void | boolean, error?: unknown) => {
      const failed = accepted === false || error !== undefined;
      if (failed) {
        this.publish({
          items: inFlightItems,
          sendingId: null,
          sending: false,
          error: error instanceof Error ? error.message : "Message not sent; queued draft retained",
        });
        return;
      }
      const remaining = inFlightItems
        .filter((_, i) => i !== index)
        .map(item => (options?.clearRemainingTurnBinding && !item.autoPaused
          ? { ...item, autoAfterTurnId: undefined }
          : item));
      this.publish({ items: remaining, sendingId: null, sending: false, error: null });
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
