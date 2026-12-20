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

/** One waiting draft per topic. Its execution permission is shorter lived than its content. */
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

  /** An identified durable turn requires its own completion. Only a temporary
   * or anonymous run may rely on an observed transition to idle. */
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
    // Another view may already have consumed or paused the same render's draft.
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
