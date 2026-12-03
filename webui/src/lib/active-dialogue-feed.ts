import type { ActiveDialogueRow, ActiveDialogueSnapshot, InboundEvent } from "./types";

type Frame = Extract<InboundEvent, { event: "active_dialogues" }>;
const natural = (value: unknown) => typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

function validRow(row: ActiveDialogueRow): boolean {
  return !!row && typeof row.key === "string" && natural(row.sequence) && natural(row.viewed_until_ms)
    && natural(row.active_until_ms) && typeof row.queued === "boolean" && typeof row.unread === "boolean"
    && typeof row.running === "boolean" && typeof row.recovery === "boolean";
}

/** One revision stream per authenticated connection, never shared across gateways. */
export class ActiveDialogueFeed {
  private rows = new Map<string, ActiveDialogueRow>();
  private listeners = new Set<(value: ActiveDialogueSnapshot) => void>();
  private current: ActiveDialogueSnapshot | null = null;
  private resyncing = false;

  reset() {
    this.rows.clear();
    this.current = null;
    this.resyncing = false;
  }

  subscribe(listener: (value: ActiveDialogueSnapshot) => void) {
    this.listeners.add(listener);
    if (this.current) listener(this.current);
    return () => { this.listeners.delete(listener); };
  }

  receive(frame: Frame): "resync" | void {
    if (!natural(frame.revision) || typeof frame.snapshot !== "boolean" || !Array.isArray(frame.rows)
      || !frame.rows.every(validRow) || !Array.isArray(frame.removed) || !frame.removed.every(k => typeof k === "string")) return;
    const current = this.current?.revision;
    if (current !== undefined && frame.revision <= current) return;
    if (!frame.snapshot && (current === undefined || frame.revision !== current + 1)) {
      if (this.resyncing) return;
      this.resyncing = true;
      return "resync";
    }
    if (frame.snapshot) {
      this.rows.clear();
      this.resyncing = false;
    }
    for (const key of frame.removed) this.rows.delete(key);
    // The server sends rows in admission order. Re-admission has a new sequence;
    // replacing an existing Map value for a status change preserves its slot.
    for (const row of frame.rows) {
      const previous = this.rows.get(row.key);
      if (previous && previous.sequence !== row.sequence) this.rows.delete(row.key);
      this.rows.set(row.key, row);
    }
    const now = Date.now();
    const rows: ActiveDialogueRow[] = [];
    for (const row of this.rows.values()) {
      if (row.running || row.recovery || row.unread || row.queued || Math.max(row.viewed_until_ms, row.active_until_ms) > now) rows.push(row);
      else this.rows.delete(row.key);
    }
    this.current = { revision: frame.revision, rows };
    for (const listener of this.listeners) listener(this.current);
  }
}
