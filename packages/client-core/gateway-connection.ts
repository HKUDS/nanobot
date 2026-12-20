export type ConnectionStatus = "idle" | "connecting" | "open" | "reconnecting" | "closed" | "error";

export interface GatewayEvents {
  opened(): void;
  message(data: string): void;
  error(): void;
  closed(code?: number): void;
}

export interface GatewaySocket {
  /** May become false before the close event arrives. */
  readonly writable: boolean;
  send(data: string): void | Promise<void>;
  close(): void;
}

type Cancel = () => void;
interface ConnectionHost {
  /** Events start after open returns. Credentials stay with the host. */
  open(events: GatewayEvents): GatewaySocket;
  schedule(delayMs: number, run: () => void): Cancel;
  refresh?(): { done: Promise<void>; cancel: Cancel };
}

interface ConnectionOptions {
  reconnect?: boolean;
  maxBackoffMs?: number;
  opened(): void;
  message(data: string): void;
  disconnected(retrying: boolean, code?: number): void;
}

type Attempt = { cancel?: Cancel; socket?: GatewaySocket; session?: symbol };

/** One authenticated client. An attempt owns its delay, refresh and socket in turn. */
export class GatewayConnection {
  private current?: Attempt;
  private stopped = false;
  private failures = 0;
  private status: ConnectionStatus = "idle";
  private readonly listeners = new Set<() => void>();

  constructor(private readonly host: ConnectionHost, private readonly options: ConnectionOptions) {}

  getSnapshot = () => this.status;
  subscribe = (notify: () => void) => {
    this.listeners.add(notify);
    return () => { this.listeners.delete(notify); };
  };

  get intentionallyClosed() { return this.stopped; }

  /** An opaque identity for uploads that span an await, never the raw transport. */
  get writableSession() {
    return this.current?.socket?.writable ? this.current.session : undefined;
  }

  private publish(status: ConnectionStatus) {
    if (status === this.status) return;
    this.status = status;
    for (const notify of this.listeners) {
      if (this.status !== status) break;
      notify();
    }
  }

  connect() {
    if (this.current?.socket && (!this.current.session || this.writableSession)) return;
    this.stopped = false;
    const attempt = this.replace();
    this.dial(attempt);
  }

  reconnectNow() {
    if (this.stopped || this.writableSession) return;
    this.failures = 0;
    const attempt = this.replace();
    if (this.current !== attempt) return;
    this.publish("connecting");
    void this.refresh(attempt);
  }

  close() {
    if (this.stopped) return;
    this.stopped = true;
    this.retire();
    this.options.disconnected(false);
    if (this.stopped) this.publish("closed");
  }

  private retire() {
    const previous = this.current;
    this.current = undefined;
    previous?.cancel?.();
    try { previous?.socket?.close(); } catch { /* Local retirement is authoritative. */ }
  }

  private replace() {
    const opened = this.current?.session;
    this.retire();
    const attempt: Attempt = {};
    this.current = attempt;
    // Retry can beat the old socket's close event. Its work must still settle.
    if (opened) this.options.disconnected(true);
    return attempt;
  }

  private async refresh(attempt: Attempt) {
    if (this.current !== attempt) return;
    if (this.host.refresh) {
      try {
        const task = this.host.refresh();
        attempt.cancel = task.cancel;
        await task.done;
      } catch {
        // A transient refresh failure retries with the current credentials.
      }
      attempt.cancel = undefined;
    }
    this.dial(attempt);
  }

  private dial(attempt: Attempt) {
    if (this.current !== attempt) return;
    this.publish("connecting");
    if (this.current !== attempt) return;
    try {
      attempt.socket = this.host.open({
        opened: () => {
          if (this.current !== attempt || attempt.session) return;
          attempt.session = Symbol();
          this.failures = 0;
          this.publish("open");
          if (this.current === attempt) this.options.opened();
        },
        message: data => {
          if (this.current === attempt && attempt.session) this.options.message(data);
        },
        error: () => { if (this.current === attempt) this.publish("error"); },
        closed: code => this.lost(attempt, code),
      });
    } catch {
      this.lost(attempt);
    }
  }

  private lost(attempt: Attempt, code?: number) {
    if (this.current !== attempt) return;
    this.retire();
    const retry = this.options.reconnect !== false;
    this.options.disconnected(retry, code);
    if (this.stopped || this.current) return;
    if (!retry) return this.publish("closed");
    const next: Attempt = {};
    this.current = next;
    const delay = Math.min(500 * 2 ** this.failures++, this.options.maxBackoffMs ?? 15_000);
    next.cancel = this.host.schedule(delay, () => {
      next.cancel = undefined;
      void this.refresh(next);
    });
    this.publish("reconnecting");
  }

  /** Never queue here. Only the caller knows which operations can be retried. */
  send(data: string): boolean {
    const attempt = this.current;
    if (!attempt?.session || !attempt.socket?.writable) return false;
    try {
      const pending = attempt.socket.send(data);
      if (pending) void pending.catch(() => this.lost(attempt));
      return true;
    } catch {
      return false;
    }
  }
}
