import i18n from "i18next";
import {
  closeThreadProjectionAnswer,
  projectThreadEvent,
  type ThreadProjectionEffects,
  type ThreadProjectionOptions,
  type ThreadProjectionState,
} from "./thread-event-projection";
import { persistedCanonicalRunState } from "./canonical-run-snapshot";
import { copyThreadCheckpoint, createThreadCheckpoint, type ThreadCheckpoint } from "./thread-checkpoint";
import { hasPendingAgentActivity } from "./activity-timeline";
import { reconcileModelRequest } from "./model-request";
import { joinThreadFragments } from "./thread-page-fragments";
import { ThreadProjectionIndex } from "./thread-projection-index";
import type { ThreadProjectionEvent, UIMessage, WebuiThreadPersistedPayload } from "./types";
import {
  addRange, contains, copyMembers, copyText, eventMembers, historyCoverage, mergeCoveredMembers,
  mergeMembers, represented, sameWire, textKey, textSource, type Members, type TextSource,
} from "../../../packages/client-core/thread-coverage";
import { ThreadReplay, type ReplayCheckpoint } from "../../../packages/client-core/thread-replay";

interface PendingFragmentGap {
  turn: number;
  oldEnd: number;
  front: number;
}
interface Unit {
  rows: Set<string>;
  sources: Set<string>;
  members: Members;
  text: TextSource[];
  introduced: number;
  order: number;
  received: number;
}
export interface ThreadPaging {
  loading: boolean;
  loadingOlder: boolean;
  error: string | null;
  olderError: string | null;
  beforeCursor: string | null;
  hasMoreBefore: boolean | null;
  userMessageOffset: number;
  forkBoundaryMessageCount: number | null;
  truncated: boolean;
  version: number;
  lineage: number;
  hasPendingToolCalls: boolean;
  completedTurnIds: string[];
  activeTurnId: string | null;
  historyGeneration: string | null;
}
export interface ThreadRead {
  kind: "initial" | "latest" | "older";
  revision: number;
  lineage: number;
  before: string | null;
  empty: boolean;
}
export interface ThreadTranscriptSnapshot extends ThreadCheckpoint, ReplayCheckpoint<ThreadProjectionEvent> {
  units: Unit[];
  installed: Members;
  textCoverage: TextSource[];
  boundaries: Map<string, number>;
  knownTurns: Set<string>;
  paging: ThreadPaging;
  fragments: WebuiThreadPersistedPayload[];
  pendingFragmentGap: PendingFragmentGap | null;
  withdrawnSources: Set<string>;
}

function emptyPaging(): ThreadPaging {
  return { loading: false, loadingOlder: false, error: null, olderError: null,
    beforeCursor: null, hasMoreBefore: null, userMessageOffset: 0,
    forkBoundaryMessageCount: null, truncated: false, version: 0, lineage: 0,
    hasPendingToolCalls: false, completedTurnIds: [], activeTurnId: null, historyGeneration: null };
}

type ProjectOptions = Omit<ThreadProjectionOptions, "effects" | "index"> & {
  contributions?: ThreadProjectionEvent[];
  sourceRevision?: number;
};

function sourceId(id: string | undefined, turn: string | undefined, seq: number | undefined, user: boolean, session?: string) {
  if (session) return `input:${session}`;
  if (turn && user) return `user:${turn}`;
  return turn && seq !== undefined ? `fact:${turn}:${seq}` : `replay:${id}`;
}

function copyUnit(unit: Unit): Unit {
  return { ...unit, rows: new Set(unit.rows), sources: new Set(unit.sources),
    members: copyMembers(unit.members), text: unit.text.map(copyText) };
}

function boundaryKey(text: TextSource): string {
  return `${text.turn}\0${text.phase}\0${text.stream}`;
}

function retained(values: Set<string>, owners: Set<string>): Set<string> {
  return new Set(Array.from(values).filter((value) => owners.has(value)));
}

function answerStreams(rows: UIMessage[], units: Iterable<Unit>): Set<string> {
  const keys = new Set<string>();
  for (const row of rows) if (row.streamId) keys.add(JSON.stringify([row.turnId ?? "", row.streamId]));
  for (const unit of units) for (const text of unit.text) {
    if (text.phase === "answer" && text.stream && text.end !== null) keys.add(JSON.stringify([text.turn, text.stream]));
  }
  return keys;
}

function matchUnits(candidates: Set<Unit>, sources: Map<string, Unit>, retained: Set<Unit>) {
  type Interval = { unit: Unit; start: number; end: number; maxEnd: number };
  const wires = new Map<string, Interval[]>();
  const wireKey = (text: TextSource) => JSON.stringify([text.turn, text.phase, text.stream]);
  for (const unit of candidates) {
    for (const text of unit.text) {
      const key = wireKey(text);
      const intervals = wires.get(key) ?? [];
      const namedAnswer = text.phase === "answer" && text.stream !== "";
      intervals.push({ unit, start: namedAnswer ? -Infinity : text.after ?? -1,
        end: namedAnswer ? Infinity : text.end ?? Infinity, maxEnd: -Infinity });
      wires.set(key, intervals);
    }
  }
  for (const intervals of wires.values()) {
    intervals.sort((a, b) => a.start - b.start);
    let max = -Infinity;
    for (const interval of intervals) interval.maxEnd = max = Math.max(max, interval.end);
  }
  const byOld = new Map<Unit, Set<Unit>>();
  const matched = new Set<Unit>();
  const link = (old: Unit, targets: Set<Unit>) => {
    byOld.set(old, targets);
    for (const unit of targets) matched.add(unit);
  };
  for (const old of retained) {
    const matches = new Set<Unit>();
    for (const source of old.sources) {
      if (source.startsWith("text:")) continue;
      const unit = sources.get(source);
      if (unit) matches.add(unit);
    }
    for (const text of old.text) {
      const intervals = wires.get(wireKey(text));
      if (!intervals) continue;
      for (const [first, last] of text.members) {
        let low = 0;
        let high = intervals.length;
        while (low < high) {
          const mid = (low + high) >>> 1;
          if (intervals[mid].start < last) low = mid + 1;
          else high = mid;
        }
        for (let i = low - 1; i >= 0 && intervals[i].maxEnd >= first; i--) {
          if (intervals[i].end >= first) matches.add(intervals[i].unit);
        }
      }
    }
    if (matches.size) link(old, matches);
  }
  return { byOld, matched, link };
}

// Event members include text receipts; addRange keeps them sorted and coalesced.
function unitPosition(unit: Unit | undefined, turn: string): number | null {
  return unit?.members.get(turn)?.[0]?.[0] ?? null;
}

export class ThreadTranscript {
  projection: ThreadProjectionState;
  sideChannelTurnIds = new Set<string>();
  paging = emptyPaging();
  private units = new Set<Unit>();
  private byRow = new Map<string, Unit>();
  private bySource = new Map<string, Unit>();
  private projectionIndex = new ThreadProjectionIndex();
  private historyReplay: { events: ThreadProjectionEvent[]; generation: string | null; owner: ThreadTranscript } | null = null;
  private installed: Members = new Map();
  private textCoverage: TextSource[] = [];
  private boundaries = new Map<string, number>();
  private knownTurns = new Set<string>();
  private fragments: WebuiThreadPersistedPayload[] = [];
  private readonly replay: ThreadReplay<ThreadProjectionEvent>;
  private pendingFragmentGap: PendingFragmentGap | null = null;
  private withdrawnSources = new Set<string>();
  fragmentCompletedTurnIds: string[] = [];
  private order = 0;

  constructor(messages: UIMessage[] = [], saved?: ThreadTranscriptSnapshot,
    options: { recordLiveContributions?: boolean } = {}) {
    this.replay = new ThreadReplay(saved, options.recordLiveContributions);
    const checkpoint = saved ? copyThreadCheckpoint(saved) : createThreadCheckpoint(messages);
    this.projection = checkpoint.projection;
    this.sideChannelTurnIds = checkpoint.sideChannelTurnIds;
    if (saved) {
      this.projection.messages = this.messages.map((row) => row.announceStop ? { ...row, announceStop: undefined } : row);
      this.installed = copyMembers(saved.installed);
      this.textCoverage = saved.textCoverage.map(copyText);
      this.boundaries = new Map(saved.boundaries);
      this.knownTurns = new Set(saved.knownTurns);
      this.fragments = [...saved.fragments];
      this.pendingFragmentGap = saved.pendingFragmentGap ? { ...saved.pendingFragmentGap } : null;
      this.withdrawnSources = new Set(saved.withdrawnSources);
      this.paging = { ...saved.paging, loading: false, loadingOlder: false };
      for (const unit of saved.units) this.installUnit(copyUnit(unit));
    } else {
      for (const row of messages) this.registerInput(row, false);
    }
  }

  get messages(): UIMessage[] { return this.projection.messages; }
  get liveRevision(): number { return this.replay.revision; }
  markDisconnected(): void { this.replay.markDisconnected(); }
  markConnected(session: symbol): void { this.replay.markConnected(session); }
  finishReconnect(): void { this.replay.finishReconnect(); }

  replayAfterReplacement(readRevision: number, target: ThreadTranscript): void {
    for (const entry of this.replay.afterReplacement(readRevision)) {
      target.project(entry.event, { createId: () => crypto.randomUUID(), now: entry.now,
        startSeq: entry.startSeq, sideChannel: entry.sideChannel });
    }
  }
  get modelRequests() { return this.projection.modelRequests; }
  get hasPendingFragmentGap(): boolean { return this.pendingFragmentGap !== null; }

  private installUnit(unit: Unit): void {
    this.order = Math.max(this.order, unit.order + 1);
    this.units.add(unit);
    for (const row of unit.rows) this.byRow.set(row, unit);
    for (const key of unit.sources) this.bySource.set(key, unit);
  }

  private removeUnit(unit: Unit): void {
    this.units.delete(unit);
    for (const id of unit.rows) this.byRow.delete(id);
    for (const key of unit.sources) this.bySource.delete(key);
  }

  rejectTurn(turn: string): void {
    this.replay.rejectTurn(turn);
    for (const unit of this.units) {
      if (unit.members.has(turn) || unit.sources.has(`user:${turn}`)) this.removeUnit(unit);
    }
    let hasTurnRow = false;
    for (const row of this.messages) if (row.role === "user" && row.turnId === turn) {
      hasTurnRow = true;
      this.registerInput(row, false);
    }
    if (!hasTurnRow) this.knownTurns.delete(turn);
  }

  registerInput(row: UIMessage, received = true): void {
    if (row.role === "user" && row.turnId) this.knownTurns.add(row.turnId);
    const identity = row.kind === "compaction" && row.compaction ? `compaction:${row.compaction.id}`
      : sourceId(row.id, row.turnId, row.turnSeq, row.role === "user", row.sessionMessage?.message_id);
    if (this.bySource.has(identity)) return;
    const members: Members = new Map();
    if (row.turnId && row.turnSeq !== undefined) members.set(row.turnId, [[row.turnSeq, row.turnSeq]]);
    const revision = received ? this.replay.advance() : 0;
    this.installUnit({ rows: new Set([row.id]), sources: new Set([identity]), members, text: [],
      introduced: revision, order: this.order++, received: revision });
  }

  private describe(event: ThreadProjectionEvent) {
    const members = eventMembers(event);
    const text = textSource(event, members, this.boundaries, this.knownTurns, this.units);
    const session = event.event === "user_message" ? event.provenance?.session_message?.message_id : undefined;
    const source = text ? `text:${textKey(text)}` : event.event === "context_compaction"
      ? `compaction:${event.compaction_id}`
      : sourceId(event.projection_id, event.turn_id, event.turn_seq, event.event === "user_message", session);
    return { source, members, text };
  }

  represented(event: ThreadProjectionEvent): boolean {
    return represented(event, this.installed, this.textCoverage);
  }

  // A late fact can update its own unit or a related tool call, never the live cursor.
  private projectEarlier(event: ThreadProjectionEvent, turn: string, seq: number,
    owner: Unit | undefined, options: ThreadProjectionOptions): ThreadProjectionState | null {
    const destinations = new Set<Unit>();
    if (owner) destinations.add(owner);
    const calls = event.event === "file_edit" ? event.edits : event.event === "message" ? event.tool_events : undefined;
    const ids = new Set(calls?.flatMap((call) => call.call_id ? [call.call_id] : []));
    const linked = (call: { call_id?: string }) => !!call.call_id && ids.has(call.call_id);
    if (ids.size) for (const row of this.messages) {
      if (row.turnId === turn && (row.fileEdits?.some(linked) || row.toolEvents?.some(linked))) {
        destinations.add(this.byRow.get(row.id)!);
      }
    }
    const targets = this.messages.filter((row) => destinations.has(this.byRow.get(row.id)!));
    const scratch = copyThreadCheckpoint(this, targets).projection;
    scratch.closedTurnIds.delete(turn);
    scratch.turnAliases.delete(turn);
    const result = projectThreadEvent({ ...scratch, activeAssistantId: null, mergeReasoning: false,
      activitySegmentId: null, fileEditSegmentId: null }, event, options);
    const updates = new Map(result.messages.map((row) => [row.id, row]));
    const targetIds = new Set(targets.map((row) => row.id));
    const messages: UIMessage[] = [];
    let before = -1;
    let after = -1;
    for (const original of this.messages) {
      const row = targetIds.has(original.id) ? updates.get(original.id) : original;
      if (!row) continue;
      const position = unitPosition(this.byRow.get(row.id), turn);
      if (position !== null) {
        if (before < 0 && position > seq) before = messages.length;
        after = messages.length + 1;
      }
      messages.push(row);
    }
    if (after < 0) return null;
    const additions = result.messages.filter((row) => !targetIds.has(row.id)).map((row) => ({ ...row,
      ...(row.activitySegmentId && { activitySegmentId: `history:${turn}:${seq}` }) }));
    messages.splice(before < 0 ? after : before, 0, ...additions);
    return { ...this.projection, messages, closedAssistantIds: result.closedAssistantIds,
      closedAnswerStreamIds: result.closedAnswerStreamIds };
  }

  project(event: ThreadProjectionEvent, options: ProjectOptions): UIMessage[] {
    if (!options.persisted && event.event === "user_message" && !event.provenance?.session_message) {
      event = { turn_seq: 0, ...event };
    }
    if (event.event === "model_request") {
      this.projection = projectThreadEvent(this.projection, event, options);
      return this.messages;
    }
    const updatesInput = event.event === "user_message" && !event.provenance?.session_message
      && !!event.turn_id && event.media_urls?.length
      && this.messages.some((message) => message.role === "user" && message.turnId === event.turn_id);
    if (!options.persisted && !updatesInput && this.represented(event)) return this.messages;
    if ((event.event === "delta" || event.event === "reasoning_delta") && event.text_from_seq !== undefined) {
      options = { ...options, startSeq: event.text_from_seq };
    }
    if (!event.projection_id && (!event.turn_id || event.turn_seq === undefined)) {
      event = { ...event, projection_id: options.createId() };
    }
    const { source, members, text } = this.describe(event);
    const effects: ThreadProjectionEffects = { bodyWrites: new Set(), consumed: new Set() };
    const existing = this.bySource.get(source);
    const { turn_id: turn, turn_seq: seq } = event;
    const projection = !options.persisted && event.event !== "turn_end" && event.event !== "user_message"
      && turn && seq !== undefined && ((this.installed.get(turn)?.at(-1)?.[1] ?? -1) > seq
        || this.textCoverage.some((item) => item.turn === turn && item.through > seq))
      ? this.projectEarlier(event, turn, seq, existing, { ...options, effects })
      : projectThreadEvent(this.projection, event, { ...options, effects, index: this.projectionIndex });
    if (!projection) {
      this.paging = { ...this.paging, error: i18n.t("thread.history.errors.placeEvent", { defaultValue: "Could not place earlier transcript event" }) };
      return this.messages;
    }
    if (event.event === "user_message" && projection.messages === this.messages) return this.messages;
    this.projection = projection;
    const connected = new Set<Unit>();
    if (existing) connected.add(existing);
    for (const id of [...effects.bodyWrites, ...effects.consumed]) {
      const unit = this.byRow.get(id);
      if (unit) connected.add(unit);
    }
    const revision = this.replay.record(event, options);
    const unit: Unit = { rows: new Set(), sources: new Set([source]), members,
      text: text ? [text] : [], introduced: revision, order: this.order++, received: revision };
    for (const previous of connected) {
      this.units.delete(previous);
      for (const id of previous.rows) if (!effects.consumed.has(id)) unit.rows.add(id);
      for (const key of previous.sources) unit.sources.add(key);
      mergeMembers(unit.members, previous.members);
      for (const prior of previous.text) {
        const key = textKey(prior);
        const matching = unit.text.find((item) => textKey(item) === key);
        if (!matching) {
          unit.text.push(copyText(prior));
          continue;
        }
        if (prior.end !== null) matching.end = Math.max(matching.end ?? 0, prior.end);
        for (const [first, last] of prior.members) addRange(matching.members, first, last);
        if (prior.snapshot && (!matching.snapshot || prior.through > matching.through)) {
          matching.snapshot = true;
          matching.through = prior.through;
          matching.after = prior.after;
          matching.certified = prior.certified;
        } else if (!matching.snapshot) matching.through = Math.max(matching.through, prior.through);
      }
      unit.introduced = Math.min(unit.introduced, previous.introduced);
      unit.order = Math.min(unit.order, previous.order);
      unit.received = Math.max(unit.received, previous.received);
    }
    for (const id of effects.consumed) this.byRow.delete(id);
    for (const id of effects.bodyWrites) {
      if (!effects.consumed.has(id) || projection.messages.some((row) => row.id === id)) unit.rows.add(id);
    }
    this.installUnit(unit);
    if (event.event === "user_message" && event.turn_id) this.knownTurns.add(event.turn_id);
    if (text?.end !== null && text?.end !== undefined) {
      const key = boundaryKey(text);
      this.boundaries.set(key, Math.max(text.end, this.boundaries.get(key) ?? 0));
    }
    return this.messages;
  }

  begin(kind: ThreadRead["kind"]): ThreadRead {
    this.paging = { ...this.paging,
      [kind === "older" ? "loadingOlder" : "loading"]: kind === "older" || this.paging.version === 0,
      [kind === "older" ? "olderError" : "error"]: null };
    return { kind, revision: this.replay.revision, lineage: this.paging.lineage,
      before: this.paging.beforeCursor, empty: this.messages.length === 0 };
  }

  private unitCovered(unit: Unit, candidate: ThreadTranscript): boolean {
    if (unit.text.length === 0 && Array.from(unit.sources).every((source) => candidate.bySource.has(source))) return true;
    if (unit.members.size === 0) return false;
    // Check only this unit's turns. Certificates can fill holes in the installed
    // ranges but only for the members actually contributed on the same wire.
    for (const [turn, members] of unit.members) {
      const ranges = candidate.installed.get(turn)?.slice() ?? [];
      for (const text of unit.text) if (text.turn === turn) {
        for (const certificate of candidate.textCoverage) {
          if (certificate.after === null || !sameWire(certificate, text)) continue;
          for (const [a, b] of text.members) {
            const start = Math.max(a, certificate.after + 1);
            const end = Math.min(b, certificate.through);
            if (start <= end) addRange(ranges, start, end);
          }
        }
      }
      if (!members.every(([first, last]) => ranges.some(([a, b]) => a <= first && b >= last))) return false;
    }
    return true;
  }

  private stageFragment(joined: ReturnType<typeof joinThreadFragments>, read: ThreadRead,
    gap: PendingFragmentGap | null): true {
    const page = joined.body.page!;
    this.fragments = joined.pages;
    for (const event of joined.withdrawn) this.withdrawnSources.add(this.describe(event).source);
    this.pendingFragmentGap = gap;
    this.paging = { ...this.paging, loading: false, loadingOlder: false, error: null, olderError: null,
      historyGeneration: page.history_generation ?? this.paging.historyGeneration,
      beforeCursor: page.before_cursor ?? null, hasMoreBefore: page.has_more_before === true, truncated: true,
      version: this.paging.version + (read.kind === "older" ? 0 : 1),
      lineage: this.paging.lineage + (read.kind === "older" ? 0 : 1) };
    return true;
  }

  private projectHistory(events: ThreadProjectionEvent[], generation: string | null): ThreadTranscript {
    const previous = this.historyReplay;
    const reuse = previous?.generation === generation && events.length >= previous.events.length
      && previous.events.every((event, index) => event === events[index]
        || JSON.stringify(event) === JSON.stringify(events[index]));
    const candidate = new ThreadTranscript([], undefined, { recordLiveContributions: false });
    if (reuse) {
      const owner = previous.owner;
      candidate.projection = copyThreadCheckpoint(owner).projection;
      candidate.units = new Set(owner.units);
      candidate.byRow = new Map(owner.byRow);
      candidate.bySource = new Map(owner.bySource);
      candidate.boundaries = new Map(owner.boundaries);
      candidate.knownTurns = new Set(owner.knownTurns);
      candidate.order = owner.order;
    }
    for (let index = reuse ? previous.events.length : 0; index < events.length; index++) {
      candidate.project(events[index], { createId: () => `history-${index}`, now: 0, persisted: true, mutableCollections: true });
    }
    this.historyReplay = { events, generation, owner: candidate };
    return candidate;
  }

  accept(body: WebuiThreadPersistedPayload | null, read: ThreadRead): boolean {
    this.fragmentCompletedTurnIds = [];
    if (read.kind === "older" && (read.lineage !== this.paging.lineage || read.before !== this.paging.beforeCursor)) return false;
    if (read.kind !== "older" && read.lineage !== this.paging.lineage
      && !(read.kind === "initial" && read.lineage === 0 && this.paging.lineage === 1)) return false;
    if (read.kind === "older" && !body?.page) {
      this.finishRead(read, i18n.t("thread.history.errors.missingCursor", { defaultValue: "Earlier history did not include a page cursor" }));
      return false;
    }
    if (read.kind === "older" && body?.page?.has_more_before === true
      && (!body.page.before_cursor || body.page.before_cursor === read.before)) {
      this.finishRead(read, i18n.t("thread.history.errors.earlierCursorStalled", { defaultValue: "Earlier history cursor did not advance" }));
      return false;
    }
    const generation = body?.page?.history_generation ?? null;
    const replacedHistory = generation !== null && this.paging.historyGeneration !== null
      && generation !== this.paging.historyGeneration;
    if (replacedHistory && (read.kind === "older" || this.replay.hasLive || this.replay.revision > read.revision)) {
      this.finishRead(read, i18n.t("thread.history.errors.changedDuringLoad", { defaultValue: "History changed during loading" }));
      return false;
    }
    const incoming = body?.page?.record_range;
    const pending = this.pendingFragmentGap;
    if (pending && (!incoming || incoming.turn !== pending.turn
      || (read.kind === "older" && incoming.end !== pending.front))) {
      this.finishRead(read, i18n.t("thread.history.errors.bridgeMissing", { defaultValue: "Could not bridge the missing history records" }));
      return false;
    }
    const prior = incoming && !replacedHistory ? this.fragments.filter((page) =>
      (page.page?.history_generation ?? null) === generation && page.page?.record_range?.turn === incoming.turn) : [];
    const priorEnd = prior.length ? Math.max(...prior.map((page) => page.page!.record_range!.end)) : null;
    if (read.kind !== "older" && incoming && priorEnd !== null && incoming.end < priorEnd) {
      this.finishRead(read, i18n.t("thread.history.errors.changedDuringLoad", { defaultValue: "History changed during loading" }));
      return false;
    }
    const joined = incoming && body ? joinThreadFragments(replacedHistory ? [] : this.fragments, body) : null;
    if (joined) body = joined.body;
    const groupRange = joined?.body.page?.record_range;
    const gap = pending ?? (read.kind !== "older" && incoming && priorEnd !== null && incoming.start > priorEnd
      ? { turn: incoming.turn, oldEnd: priorEnd, front: incoming.start } : null);
    const hasGap = !!gap && !!groupRange && groupRange.start > gap.oldEnd;
    const replaceWindow = hasGap && !pending && !this.replay.hasLive
      && Array.from(this.units).every((unit) => unit.received === 0);
    if (hasGap && !replaceWindow && joined && groupRange && gap) {
      const page = body!.page!;
      if (!page.has_more_before || !page.before_cursor || page.before_cursor === read.before) {
        this.finishRead(read, i18n.t("thread.history.errors.bridgeMissing", { defaultValue: "Could not bridge the missing history records" }));
        return false;
      }
      return this.stageFragment(joined, read, { ...gap, front: groupRange.start });
    }
    const canonical = body ? persistedCanonicalRunState(body) : null;
    const completed = new Set(canonical?.completedTurnIds);
    const completeSnapshot = !body?.page?.truncated_oversized_turn && (!joined || groupRange?.start === 0);
    let candidate = this.projectHistory(body?.events ?? [], generation);
    const { installed: facts, durableText } = historyCoverage(candidate.units, completeSnapshot, completed);
    candidate.installed = facts;
    const durableMembers = joined ? facts : null;
    candidate.textCoverage = Array.from(durableText.values());
    const replay = joined && this.replay.merge(joined.body.events, {
      installed: facts, textCoverage: candidate.textCoverage, recoveredAnswers: joined.body.page?.recovered_answers,
      introduced: (event) => this.bySource.get(this.describe(event).source)?.introduced ?? 0,
    });
    if (replay) {
      candidate = new ThreadTranscript();
      for (const [index, { event, live, recovered }] of replay.entries()) {
        if (recovered) candidate.projection = closeThreadProjectionAnswer(candidate.projection);
        candidate.project(event, live
          ? { createId: () => `live-${live.revision}-${index}`, now: live.now,
              startSeq: live.startSeq, sideChannel: live.sideChannel, sourceRevision: live.revision }
          : { createId: () => `history-${index}`, now: 0, persisted: true });
      }
      for (const unit of candidate.units) mergeMembers(candidate.installed, unit.members);
      candidate.textCoverage = Array.from(durableText.values());
    }
    if (durableMembers && completeSnapshot) for (const event of body?.events ?? []) {
      if (event.event !== "message" || event.kind !== undefined || !event.turn_id || !completed.has(event.turn_id)) continue;
      const unit = candidate.bySource.get(this.describe(event).source);
      if (unit) mergeMembers(durableMembers, unit.members);
    }
    if (joined && groupRange && candidate.replay.wouldOverwrite(joined.body.events, facts)) {
      return this.stageFragment(joined, read, groupRange.start > 0
        ? { turn: groupRange.turn, oldEnd: 0, front: groupRange.start } : null);
    }
    const withdrawnSources = new Set([...this.withdrawnSources, ...(joined?.withdrawn ?? []).map((event) => this.describe(event).source)]);
    const withdrawn = new Set(Array.from(withdrawnSources).flatMap((source) => {
      const unit = this.bySource.get(source);
      return unit ? [unit] : [];
    }));
    const matches = matchUnits(candidate.units, candidate.bySource, this.units);
    const channelAnswers = new Map<string, Unit>();
    const channelActivity = new Map<string, Set<Unit>>();
    const replacedChannelUnits = new Set<Unit>();
    if (body?.sessionKey && !body.sessionKey.startsWith("websocket:")) {
      for (const event of body.events) {
        if (event.event !== "message" || event.turn_seq !== undefined) continue;
        const unit = candidate.bySource.get(candidate.describe(event).source);
        if (!unit) continue;
        const turns = new Set<string>();
        if (event.turn_id && completed.has(event.turn_id)) turns.add(event.turn_id);
        for (const input of event.response_input_ids ?? []) {
          if (!input.startsWith("user:")) continue;
          const turn = input.slice("user:".length);
          if (completed.has(turn)) turns.add(turn);
        }
        if (!turns.size) continue;
        if (!event.kind) {
          for (const turn of turns) channelAnswers.set(turn, unit);
        } else if (event.kind === "tool_hint") {
          for (const turn of turns) {
            const set = channelActivity.get(turn) ?? new Set<Unit>();
            set.add(unit);
            channelActivity.set(turn, set);
          }
        }
      }
      if (channelAnswers.size) for (const row of this.messages) {
        if (!row.turnId) continue;
        const answer = channelAnswers.get(row.turnId);
        const old = this.byRow.get(row.id);
        if (!answer || !old) continue;
        if (row.role === "assistant" && !row.kind && row.turnPhase === "answer" && old.rows.size === 1) {
          matches.link(old, new Set([answer]));
        } else if ((row.role === "tool" && row.kind === "trace")
          || (row.role === "assistant" && !row.kind && row.turnPhase === "reasoning")) {
          const targets = matches.byOld.get(old) ?? new Set<Unit>();
          for (const unit of channelActivity.get(row.turnId) ?? [answer]) targets.add(unit);
          matches.link(old, targets);
        } else continue;
        replacedChannelUnits.add(old);
      }
    }
    const covered = new Set(replacedChannelUnits);
    const isCovered = (unit: Unit) => {
      if (!covered.has(unit) && this.unitCovered(unit, candidate)) covered.add(unit);
      return covered.has(unit);
    };
    const overlaps = new Set([...withdrawn, ...matches.byOld.keys()]);
    const firstOverlap = this.messages.findIndex((row) => overlaps.has(this.byRow.get(row.id)!));
    const windowRows = new Set(this.messages.slice(Math.max(0, firstOverlap)).map((row) => row.id));
    const received = replacedHistory ? [] : Array.from(this.units).filter((unit) => unit.received > 0
      && Array.from(unit.rows).some((id) => windowRows.has(id)));
    const protectedUnits = received.filter((unit) => !isCovered(unit));
    const newTail = read.empty && protectedUnits.length > 0
      && protectedUnits.every((unit) => unit.received > read.revision);
    const appendedInputs = this.messages.filter((row) => row.role === "user" && row.turnId
      && this.byRow.get(row.id)!.introduced > read.revision);
    const appendedTurns = new Set(appendedInputs.map((row) => row.turnId!));
    const appendedInputUnits = new Set(appendedInputs.map((row) => this.byRow.get(row.id)!));
    const reset = replacedHistory || replaceWindow || (read.kind === "latest" && overlaps.size === 0
      && !body?.page?.truncated_oversized_turn
      && protectedUnits.every((unit) => unit.introduced > read.revision
        && (appendedInputUnits.has(unit) || (unit.members.size > 0
          && Array.from(unit.members.keys()).every((turn) => appendedTurns.has(turn))))));
    if (read.kind !== "older" && this.messages.length > 0 && overlaps.size === 0 && !newTail && !reset) {
      this.finishRead(read);
      return false;
    }
    const held = new Set<Unit>();
    const protectedStarts = new Map<string, number>();
    for (const old of protectedUnits) {
      for (const unit of matches.byOld.get(old) ?? []) held.add(unit);
      for (const turn of old.members.keys()) {
        const start = unitPosition(old, turn);
        if (start !== null) protectedStarts.set(turn, Math.min(start, protectedStarts.get(turn) ?? Infinity));
      }
    }
    for (const unit of candidate.units) for (const turn of unit.members.keys()) {
      const start = protectedStarts.get(turn);
      const at = start === undefined ? null : unitPosition(unit, turn);
      if (at !== null && at >= start!) held.add(unit);
    }
    const rows = candidate.messages;
    // Never split a unit across the cut. Walking backwards also catches units
    // crossing a boundary moved by a later row, without rescanning the prefix.
    let cut = rows.length;
    const lastRow = new Map<Unit, number>();
    for (let i = rows.length - 1; i >= 0; i--) {
      const unit = candidate.byRow.get(rows[i].id)!;
      if (!lastRow.has(unit)) lastRow.set(unit, i);
      if (held.has(unit) || lastRow.get(unit)! >= cut) cut = i;
    }
    const admittedRows = rows.slice(0, cut);
    const admitted = new Set(admittedRows.map((row) => candidate.byRow.get(row.id)!));
    const cutOrder = cut < rows.length ? candidate.byRow.get(rows[cut].id)!.order : Infinity;
    for (const unit of candidate.units) {
      if (unit.rows.size === 0 && unit.order < cutOrder && !held.has(unit)) admitted.add(unit);
    }
    if (read.kind === "older" && Array.from(candidate.units).some((unit) => !admitted.has(unit)
      && !matches.matched.has(unit))) {
      this.finishRead(read, i18n.t("thread.history.errors.placeHistory", { defaultValue: "Could not place earlier history" }));
      return false;
    }
    const fullyAdopt = protectedUnits.length === 0 && cut === rows.length
      && !body?.page?.truncated_oversized_turn
      && (this.messages.length === 0 || reset || overlaps.size > 0);
    const replaced = new Set<Unit>();
    for (const old of this.units) if ((reset && !protectedUnits.includes(old))
      || ((withdrawn.has(old) || Array.from(matches.byOld.get(old) ?? []).some((unit) => admitted.has(unit)))
        && (old.received === 0 || isCovered(old)))) replaced.add(old);
    const previousCount = this.messages.length;
    const firstReplaced = this.messages.findIndex((row) => replaced.has(this.byRow.get(row.id)!));
    const prefix = read.kind !== "older" && !reset && firstReplaced > 0
      ? this.messages.slice(0, firstReplaced) : [];
    const keepSuffix = !fullyAdopt || read.kind === "older";
    const anchors = new Map<Unit, number>();
    if (keepSuffix) for (const [index, row] of this.messages.entries()) {
      const old = this.byRow.get(row.id)!;
      if (!replaced.has(old)) continue;
      for (const unit of matches.byOld.get(old) ?? []) {
        if (admitted.has(unit) && !anchors.has(unit)) anchors.set(unit, index);
      }
    }
    const segments = new Map<string, string>();
    const nextMessages = [...prefix];
    let previous = prefix.length;
    const retainUntil = (end: number) => {
      while (previous < end) {
        const row = this.messages[previous++];
        if (!replaced.has(this.byRow.get(row.id)!)) nextMessages.push(row);
      }
    };
    for (const row of admittedRows) {
      const owner = candidate.byRow.get(row.id)!;
      retainUntil(anchors.get(owner) ?? previous);
      const id = row.activitySegmentId;
      if (!id) nextMessages.push(row);
      else {
        const segment = segments.get(id) ?? `history:${owner.sources.values().next().value}`;
        segments.set(id, segment);
        nextMessages.push({ ...row, activitySegmentId: segment });
      }
    }
    if (keepSuffix) retainUntil(previousCount);
    const modelRequests = new Map(this.modelRequests);
    for (const [turn, snapshot] of candidate.modelRequests) {
      modelRequests.set(turn, reconcileModelRequest(modelRequests.get(turn), snapshot));
    }
    const activeUnit = this.byRow.get(this.projection.activeAssistantId ?? "");
    const activeReplaced = !!activeUnit && replaced.has(activeUnit)
      && (!!joined || replacedChannelUnits.has(activeUnit));
    const adoptProjection = (fullyAdopt || replacedHistory) && read.kind !== "older";
    const history = candidate.projection;
    const base = adoptProjection ? history : this.projection;
    if (adoptProjection) {
      this.boundaries = new Map(candidate.boundaries);
      this.knownTurns = new Set(candidate.knownTurns);
    }
    if (fullyAdopt && read.kind !== "older") {
      const retained = new Set(prefix.map((row) => row.id));
      for (const unit of this.units) if (!Array.from(unit.rows).some((id) => retained.has(id))) replaced.add(unit);
    }
    for (const unit of replaced) this.removeUnit(unit);
    for (const unit of admitted) this.installUnit(unit);
    this.withdrawnSources = new Set(Array.from(withdrawnSources).filter((source) => withdrawn.has(this.bySource.get(source)!)));
    const retainedMembers: Members = new Map();
    const retainedBoundaries = new Set<string>();
    for (const unit of this.units) {
      mergeMembers(retainedMembers, unit.members);
      for (const text of unit.text) retainedBoundaries.add(boundaryKey(text));
    }
    const installed: Members = new Map();
    mergeCoveredMembers(installed, this.installed, retainedMembers);
    const certificates = new Map(this.textCoverage
      .filter((text) => this.bySource.has(`text:${textKey(text)}`))
      .map((text) => [textKey(text), text]));
    for (const unit of admitted) {
      if (durableMembers) mergeCoveredMembers(installed, unit.members, durableMembers);
      else mergeMembers(installed, unit.members);
      for (const text of unit.text) {
        const wire = boundaryKey(text);
        const end = candidate.boundaries.get(wire);
        if (end !== undefined && contains(unit.members.get(text.turn), end)) {
          this.boundaries.set(wire, Math.max(end, this.boundaries.get(wire) ?? 0));
        }
        const key = textKey(text);
        const evidence = durableText.get(key);
        if (evidence && evidence.through > (certificates.get(key)?.through ?? -Infinity)) {
          certificates.set(key, copyText(evidence));
        }
      }
    }
    this.installed = installed;
    this.textCoverage = Array.from(certificates.values());
    this.replay.confirm(body?.events ?? [], {
      installed, textCoverage: this.textCoverage,
      admittedInput: (event) => admitted.has(candidate.bySource.get(candidate.describe(event).source)!),
      channelTurns: new Set(Array.from(channelAnswers).filter(([, unit]) => admitted.has(unit)).map(([turn]) => turn)),
    });
    const retainedTurns = new Set(retainedMembers.keys());
    const retainedRows = new Set<string>();
    for (const row of nextMessages) {
      retainedRows.add(row.id);
      if (row.turnId) retainedTurns.add(row.turnId);
      if (row.role === "user" && row.turnId) this.knownTurns.add(row.turnId);
    }
    for (const [turn, snapshot] of modelRequests) {
      if (reset && snapshot.ended && !retainedTurns.has(turn) && !candidate.modelRequests.has(turn)) {
        modelRequests.delete(turn);
      } else retainedTurns.add(turn);
    }
    // Turn and wire closures survive a refresh. On partial adoption only bring
    // across closures backed by an admitted row or a terminal text receipt.
    const closedTurns = new Set(replacedHistory ? [] : this.projection.closedTurnIds);
    const closedStreams = new Set(replacedHistory ? [] : this.projection.closedAnswerStreamIds);
    const closedRows = new Set(base.closedAssistantIds);
    if (adoptProjection) {
      for (const id of history.closedTurnIds) closedTurns.add(id);
      for (const key of history.closedAnswerStreamIds) closedStreams.add(key);
    } else {
      const ids = new Set(admittedRows.map((row) => row.id));
      const streams = answerStreams(admittedRows, admitted);
      for (const id of history.closedAssistantIds) if (ids.has(id)) closedRows.add(id);
      for (const key of history.closedAnswerStreamIds) if (streams.has(key)) closedStreams.add(key);
    }
    for (const event of body?.events ?? []) {
      if (event.event === "turn_end" && event.turn_id && event.turn_seq !== undefined
        && contains(installed.get(event.turn_id), event.turn_seq)) closedTurns.add(event.turn_id);
    }
    this.knownTurns = retained(this.knownTurns, retainedTurns);
    this.sideChannelTurnIds = retained(this.sideChannelTurnIds, retainedTurns);
    this.boundaries = new Map(Array.from(this.boundaries).filter(([key]) => retainedBoundaries.has(key)));
    this.projection = {
      ...base, messages: nextMessages, modelRequests,
      ...((adoptProjection || activeReplaced) && {
        activeAssistantId: history.activeAssistantId, mergeReasoning: history.mergeReasoning,
        activitySegmentId: segments.get(history.activitySegmentId ?? "") ?? null,
        fileEditSegmentId: segments.get(history.fileEditSegmentId ?? "") ?? null,
      }),
      closedTurnIds: retained(closedTurns, retainedTurns),
      closedAssistantIds: retained(closedRows, retainedRows),
      closedAnswerStreamIds: retained(closedStreams, answerStreams(nextMessages, this.units)),
      turnAliases: new Map(Array.from(base.turnAliases).filter(([turn, alias]) => retainedTurns.has(turn) && retainedTurns.has(alias))),
    };
    const page = body?.page;
    const preserveFrontier = prefix.length > 0 && this.paging.hasMoreBefore !== null;
    const userMessageOffset = preserveFrontier ? this.paging.userMessageOffset : Math.max(
      0, (page?.user_message_offset ?? 0) - prefix.filter((row) => row.role === "user" && row.deliveryStatus !== "failed").length,
    );
    const boundary = body?.fork_boundary_event_index;
    const forkRows = boundary === undefined ? null : new ThreadTranscript();
    if (forkRows && boundary !== undefined) for (const [index, event] of (body?.events ?? []).slice(0, boundary).entries()) {
      forkRows.project(event, { createId: () => `boundary-${index}`, now: 0, persisted: true });
    }
    if (reset) this.fragments = [];
    if (joined) this.fragments = joined.pages;
    if (pending && !hasGap) this.pendingFragmentGap = null;
    this.paging = { ...this.paging, loading: false, loadingOlder: false, error: null,
      historyGeneration: generation ?? this.paging.historyGeneration,
      olderError: read.kind !== "older" && !reset
        && (preserveFrontier || this.paging.beforeCursor === page?.before_cursor) ? this.paging.olderError : null,
      beforeCursor: preserveFrontier ? this.paging.beforeCursor : page?.before_cursor ?? null,
      hasMoreBefore: preserveFrontier ? this.paging.hasMoreBefore : page?.has_more_before === true,
      userMessageOffset,
      forkBoundaryMessageCount: forkRows ? prefix.length + forkRows.messages.length
        : read.kind === "older" && this.paging.forkBoundaryMessageCount !== null
          ? this.paging.forkBoundaryMessageCount + nextMessages.length - previousCount
          : this.paging.forkBoundaryMessageCount,
      truncated: page?.truncated_oversized_turn === true,
      version: this.paging.version + (read.kind === "older" ? 0 : 1),
      lineage: this.paging.lineage + (reset || this.paging.lineage === 0 ? 1 : 0),
      ...(read.kind === "older" ? {} : {
        hasPendingToolCalls: body?.has_pending_tool_calls ?? hasPendingAgentActivity(nextMessages),
        completedTurnIds: canonical?.completedTurnIds ?? [],
        activeTurnId: body?.active_turn_id ?? null,
      }),
    };
    if (joined && admitted.size === candidate.units.size) this.fragmentCompletedTurnIds = [...completed];
    return true;
  }

  finishRead(read: ThreadRead, error: string | null = null): void {
    this.paging = { ...this.paging, [read.kind === "older" ? "loadingOlder" : "loading"]: false,
      [read.kind === "older" ? "olderError" : "error"]: error };
  }

  expandDetail(ref: string, events: ThreadProjectionEvent[]): void {
    const target = this.messages.find((row) => row.traceDetail?.ref === ref);
    if (!target) return;
    const scratch = new ThreadTranscript();
    events.forEach((event, index) => scratch.project(event,
      { createId: () => `detail:${ref}:${index}`, now: 0, persisted: true }));
    const previous = this.byRow.get(target.id)!;
    const unit = { ...previous, rows: new Set(previous.rows) };
    this.units.delete(previous);
    unit.rows.delete(target.id);
    this.byRow.delete(target.id);
    const replacements = scratch.messages.map((row) => ({ ...row, activitySegmentId: target.activitySegmentId }));
    for (const row of replacements) unit.rows.add(row.id);
    this.installUnit(unit);
    this.projection = { ...this.projection, messages: this.messages.flatMap((row) => row === target ? replacements : [row]) };
  }

  save(): ThreadTranscriptSnapshot {
    return { ...copyThreadCheckpoint(this),
      units: Array.from(this.units, copyUnit),
      installed: copyMembers(this.installed), textCoverage: this.textCoverage.map(copyText),
      boundaries: new Map(this.boundaries), knownTurns: new Set(this.knownTurns),
      paging: { ...this.paging }, ...this.replay.save(), fragments: [...this.fragments],
      pendingFragmentGap: this.pendingFragmentGap ? { ...this.pendingFragmentGap } : null,
      withdrawnSources: new Set(this.withdrawnSources) };
  }
}
