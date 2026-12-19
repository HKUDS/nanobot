import { contains, represented, type Members, type TextSource, type ThreadFact } from "./thread-coverage";

interface ReplayEvent extends ThreadFact {
  kind?: string;
  input_id?: string;
  provenance?: { session_message?: { message_id?: string } };
}
interface Contribution<E> {
  event: E;
  now: number;
  revision: number;
  startSeq?: number;
  sideChannel?: boolean;
}
export interface ReplayCheckpoint<E> {
  revision: number;
  live: Contribution<E>[];
  reconnect?: Readonly<{ revision: number; session?: symbol }>;
}
interface ReplayItem<E> {
  event: E;
  live?: Contribution<E>;
  recovered: boolean;
}

function channelBody(event: ReplayEvent): boolean {
  return event.event === "delta" || event.event === "stream_end"
    || event.event === "reasoning_delta" || event.event === "reasoning_end" || event.event === "file_edit"
    || (event.event === "message" && (!event.kind || event.kind === "tool_hint" || event.kind === "reasoning"));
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
  save(): ReplayCheckpoint<E> {
    return { revision: this.current, live: [...this.live], reconnect: this.reconnect };
  }
  advance(): number { return ++this.current; }

  markDisconnected(): void {
    if (this.retain) this.reconnect = { revision: this.current };
  }

  markConnected(session: symbol): void {
    if (!this.reconnect || this.reconnect.session === session) return;
    const revision = this.reconnect.session === undefined ? this.reconnect.revision : this.current;
    this.reconnect = { revision, session };
  }

  finishReconnect(): void { this.reconnect = undefined; }

  afterReplacement(readRevision: number): Contribution<E>[] {
    const boundary = this.reconnect?.revision ?? readRevision;
    return this.live.filter((entry) => entry.revision > boundary);
  }

  rejectTurn(turn: string): void {
    this.live = this.live.filter((entry) => entry.event.turn_id !== turn);
  }

  record(event: E, options: { now: number; startSeq?: number; sideChannel?: boolean;
    persisted?: boolean; sourceRevision?: number; contributions?: E[] }): number {
    const { event: kind, turn_id, stream_id, text_from_seq: start, turn_seq: through } = event;
    if ((kind === "delta" || kind === "reasoning_delta") && start !== undefined && through !== undefined) {
      this.live = this.live.filter(({ event: prior }) => !(prior.event === kind && prior.turn_id === turn_id
        && prior.stream_id === stream_id && prior.turn_seq !== undefined
        && prior.turn_seq >= start && prior.turn_seq <= through));
    }
    if (options.persisted) return 0;
    const revision = options.sourceRevision ?? this.advance();
    this.current = Math.max(this.current, revision);
    if (this.retain) for (const contribution of options.contributions ?? [event]) {
      this.live.push({ event: contribution, now: options.now, revision,
        startSeq: contribution.turn_seq ?? options.startSeq, sideChannel: options.sideChannel });
    }
    return revision;
  }

  merge(events: readonly E[], options: { installed: Members; textCoverage: readonly TextSource[];
    recoveredAnswers?: boolean; introduced: (input: E) => number }): ReplayItem<E>[] | null {
    if (!this.hasLive) return null;
    const turns = new Set(events.map((event) => event.turn_id));
    const remaining = this.live.filter(({ event }) => event.turn_id && event.turn_seq !== undefined
      && turns.has(event.turn_id) && !represented(event, options.installed, options.textCoverage));
    if (!remaining.length) return null;
    const replay: ReplayItem<E>[] = events.map((event) => ({ event, recovered: !!options.recoveredAnswers
      && event.event === "message" && !event.kind && event.turn_seq === undefined }));
    for (const entry of remaining) {
      const { event } = entry;
      let position = replay.findIndex((item) => item.event.turn_id === event.turn_id
        && (item.recovered || (item.event.turn_seq !== undefined && item.event.turn_seq > event.turn_seq!)));
      if (position < 0) {
        position = replay.findIndex((item) => item.event.event === "user_message"
          && options.introduced(item.event) > entry.revision);
        if (position < 0) position = replay.length;
      }
      replay.splice(position, 0, { event, live: entry, recovered: false });
    }
    return replay;
  }

  wouldOverwrite(events: readonly E[], durable: Members): boolean {
    return this.live.some(({ event }) => {
      if ((event.event !== "delta" && event.event !== "reasoning_delta") || !event.turn_id
        || event.turn_seq === undefined || contains(durable.get(event.turn_id), event.turn_seq)) return false;
      return events.some((end) => {
        if (end.turn_id !== event.turn_id || end.turn_seq === undefined || end.turn_seq <= event.turn_seq!) return false;
        if (event.event === "delta" && end.event === "message" && end.kind === undefined) return true;
        if (end.event !== "stream_end" && end.event !== "reasoning_end") return false;
        return (end.stream_id ?? "") === (event.stream_id ?? "")
          && ((event.event === "delta" && end.event === "stream_end" && typeof end.text === "string")
            || (event.event === "reasoning_delta" && end.event === "reasoning_end" && !!end.text));
      });
    });
  }

  confirm(events: readonly E[], options: { installed: Members; textCoverage: readonly TextSource[];
    admittedInput: (input: E) => boolean; channelTurns: ReadonlySet<string> }): void {
    if (!this.hasLive) return;
    const inputs = new Set<string>();
    for (const event of events) {
      if (event.event !== "user_message" || !options.admittedInput(event)) continue;
      if (event.input_id) inputs.add(`id:${event.input_id}`);
      const id = event.provenance?.session_message?.message_id;
      if (id) inputs.add(`message:${id}`);
    }
    this.live = this.live.filter(({ event }) => {
      if (event.event === "user_message") {
        const id = event.provenance?.session_message?.message_id;
        if ((event.input_id && inputs.has(`id:${event.input_id}`)) || (id && inputs.has(`message:${id}`))) return false;
      }
      if (event.turn_id && options.channelTurns.has(event.turn_id) && channelBody(event)) return false;
      return !represented(event, options.installed, options.textCoverage);
    });
  }
}
