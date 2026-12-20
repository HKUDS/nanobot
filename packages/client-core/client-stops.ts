import type { ClientRunLedger } from "./client-run-ledger";
import type { GatewayConnection } from "./gateway-connection";

type Cancel = () => void;

/** A stop is live-only. A timeout permits retry; it never settles a run. */
export class ClientStops {
  private readonly pending = new Map<string, { cancel?: Cancel }>();
  private readonly listeners = new Map<string, Set<() => void>>();

  constructor(
    private readonly runs: Pick<ClientRunLedger, "getSnapshot" | "subscribeActive">,
    private readonly connection: Pick<GatewayConnection, "getSnapshot" | "subscribe">,
    private readonly schedule: (delay: number, run: () => void) => Cancel,
  ) {
    runs.subscribeActive((chatId, active) => { if (!active) this.clear(chatId); });
    connection.subscribe(() => {
      if (connection.getSnapshot() !== "open") for (const id of this.pending.keys()) this.clear(id);
    });
  }

  getSnapshot(chatId: string | null): boolean { return !!chatId && this.pending.has(chatId); }

  subscribe(chatId: string | null, notify: () => void): Cancel {
    if (!chatId) return () => {};
    const listeners = this.listeners.get(chatId) ?? new Set();
    this.listeners.set(chatId, listeners);
    listeners.add(notify);
    return () => {
      listeners.delete(notify);
      if (!listeners.size && this.listeners.get(chatId) === listeners) this.listeners.delete(chatId);
    };
  }

  request(chatId: string, send: (command: "/stop") => boolean): void {
    if (this.connection.getSnapshot() !== "open" || this.pending.has(chatId) || !this.runs.getSnapshot(chatId).active) return;
    // The transport can synchronously report a close or a terminal frame during send.
    const attempt: { cancel?: Cancel } = {};
    this.pending.set(chatId, attempt);
    try {
      if (!send("/stop") || this.pending.get(chatId) !== attempt) return;
      attempt.cancel = this.schedule(5_000, () => {
        if (this.pending.get(chatId) === attempt) this.clear(chatId);
      });
    } finally {
      if (!attempt.cancel && this.pending.get(chatId) === attempt) this.pending.delete(chatId);
    }
    for (const notify of this.listeners.get(chatId) ?? []) notify();
  }

  private clear(chatId: string) {
    const attempt = this.pending.get(chatId);
    if (!attempt) return;
    this.pending.delete(chatId);
    attempt.cancel?.();
    for (const notify of this.listeners.get(chatId) ?? []) notify();
  }
}
