import { contains, represented, type Members, type TextSource, type ThreadFact } from "./thread-coverage";
interface ReplayEvent extends ThreadFact {
  kind?: string; input_id?: string; provenance?: { session_message?: { message_id?: string } };
}
interface Contribution<E> { event: E; now: number; revision: number; startSeq?: number; sideChannel?: boolean; }
export interface ReplayCheckpoint<E> {
  revision: number; live: Contribution<E>[]; reconnect?: Readonly<{ revision: number; session?: symbol }>;
}
interface ReplayItem<E> { event: E; live?: Contribution<E>; recovered: boolean; }
const CHANNEL_BODY_EVENTS = new Set(["delta", "stream_end", "reasoning_delta", "reasoning_end", "file_edit"]);
const isDelta = (e: ReplayEvent) => e.event === "delta" || e.event === "reasoning_delta";
const channelBody = (e: ReplayEvent) => CHANNEL_BODY_EVENTS.has(e.event)
  || (e.event === "message" && (!e.kind || e.kind === "tool_hint" || e.kind === "reasoning"));
function userKeys(e: ReplayEvent): string[] {
  const keys: string[] = [];
  if (e.input_id) keys.push(`id:${e.input_id}`);
  const id = e.provenance?.session_message?.message_id;
  if (id) keys.push(`message:${id}`);
  return keys;
}
export class ThreadReplay<E extends ReplayEvent> {
  private live: Contribution<E>[];
  private current: number;
  private reconnect: ReplayCheckpoint<E>["reconnect"];
  constructor(saved?: ReplayCheckpoint<E>, private readonly retain = true) {
    this.current = saved?.revision ?? 0;
    this.live = saved && retain ? [...saved.live] : [];
    this.reconnect = retain ? saved?.reconnect : undefined;
  }
  get revision(): number { return this.current; }
  get hasLive(): boolean { return this.live.length > 0; }
  save(): ReplayCheckpoint<E> { return { revision: this.current, live: [...this.live], reconnect: this.reconnect }; }
  advance(): number { return ++this.current; }
  markDisconnected(): void { if (this.retain) this.reconnect = { revision: this.current }; }
  markConnected(session: symbol): void {
    if (!this.reconnect || this.reconnect.session === session) return;
    this.reconnect = { revision: this.reconnect.session === undefined ? this.reconnect.revision : this.current, session };
  }
  finishReconnect(): void { this.reconnect = undefined; }
  afterReplacement(readRevision: number): Contribution<E>[] {
    const boundary = this.reconnect?.revision ?? readRevision;
    return this.live.filter(entry => entry.revision > boundary);
  }
  rejectTurn(turn: string): void { this.live = this.live.filter(entry => entry.event.turn_id !== turn); }
  record(event: E, options: { now: number; startSeq?: number; sideChannel?: boolean;
    persisted?: boolean; sourceRevision?: number; contributions?: E[] }): number {
    const { event: kind, turn_id, stream_id, text_from_seq: start, turn_seq: through } = event;
    if (isDelta(event) && start !== undefined && through !== undefined) {
      this.live = this.live.filter(({ event: p }) => !(p.event === kind && p.turn_id === turn_id
        && p.stream_id === stream_id && p.turn_seq !== undefined && p.turn_seq >= start && p.turn_seq <= through));
    }
    if (options.persisted) return 0;
    const revision = options.sourceRevision ?? this.advance();
    this.current = Math.max(this.current, revision);
    if (this.retain) for (const c of options.contributions ?? [event]) {
      this.live.push({ event: c, now: options.now, revision, startSeq: c.turn_seq ?? options.startSeq, sideChannel: options.sideChannel });
    }
    return revision;
  }
  merge(events: readonly E[], options: { installed: Members; textCoverage: readonly TextSource[];
    recoveredAnswers?: boolean; introduced: (input: E) => number }): ReplayItem<E>[] | null {
    if (!this.hasLive) return null;
    const turns = new Set(events.map(e => e.turn_id));
    const remaining = this.live.filter(({ event }) => event.turn_id && event.turn_seq !== undefined
      && turns.has(event.turn_id) && !represented(event, options.installed, options.textCoverage));
    if (!remaining.length) return null;
    const replay: ReplayItem<E>[] = events.map(event => ({
      event, recovered: !!options.recoveredAnswers && event.event === "message" && !event.kind && event.turn_seq === undefined,
    }));
    for (const entry of remaining) {
      const { event } = entry;
      let pos = replay.findIndex(item => item.event.turn_id === event.turn_id
        && (item.recovered || (item.event.turn_seq !== undefined && item.event.turn_seq > event.turn_seq!)));
      if (pos < 0) pos = replay.findIndex(item => item.event.event === "user_message" && options.introduced(item.event) > entry.revision);
      replay.splice(pos < 0 ? replay.length : pos, 0, { event, live: entry, recovered: false });
    }
    return replay;
  }
  wouldOverwrite(events: readonly E[], durable: Members): boolean {
    return this.live.some(({ event: e }) => {
      if (!isDelta(e) || !e.turn_id || e.turn_seq === undefined || contains(durable.get(e.turn_id), e.turn_seq)) return false;
      return events.some(end => {
        if (end.turn_id !== e.turn_id || end.turn_seq === undefined || end.turn_seq <= e.turn_seq!) return false;
        if (e.event === "delta" && end.event === "message" && end.kind === undefined) return true;
        if ((end.stream_id ?? "") !== (e.stream_id ?? "")) return false;
        return (e.event === "delta" && end.event === "stream_end" && typeof end.text === "string")
          || (e.event === "reasoning_delta" && end.event === "reasoning_end" && !!end.text);
      });
    });
  }
  confirm(events: readonly E[], options: { installed: Members; textCoverage: readonly TextSource[];
    admittedInput: (input: E) => boolean; channelTurns: ReadonlySet<string> }): void {
    if (!this.hasLive) return;
    const inputs = new Set<string>();
    for (const e of events) if (e.event === "user_message" && options.admittedInput(e)) userKeys(e).forEach(k => inputs.add(k));
    this.live = this.live.filter(({ event: e }) => {
      if (e.event === "user_message" && userKeys(e).some(k => inputs.has(k))) return false;
      if (e.turn_id && options.channelTurns.has(e.turn_id) && channelBody(e)) return false;
      return !represented(e, options.installed, options.textCoverage);
    });
  }
}
