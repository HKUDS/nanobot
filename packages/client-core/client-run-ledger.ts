type TurnRef = Readonly<{ chatId: string; turnId: string }>;
type DeliveryRole = "candidate-owner" | "supplement";
type Delivery = { phase: "queued" | "sent" | "unknown"; role: DeliveryRole }
  | { phase: "accepted"; role: "candidate-owner" };
interface TurnRecord {
  delivery: Delivery | null; openOrder: number | null; startedAt: number | null; needsLiveCheck: boolean;
}
interface ChatRecord {
  snapshot: RunState; generation: number; latestTurnId: string | null; effectiveStartedAt: number | null;
  anonymousActive: boolean; turns: Map<string, TurnRecord>; closed: Set<string>; fenced: Set<string>;
}
export interface CanonicalRunSnapshot {
  observedTurnIds: readonly string[]; hasPendingToolCalls: boolean; activeTurnId?: string | null;
}
interface CanonicalRequest {
  chatId: string; generation: number; completedTurnIds: readonly string[]; snapshot?: CanonicalRunSnapshot;
}
export type RunObservation = Readonly<{
  chatId: string; turnId: string | null; systemCommand?: boolean; lifecycleSignal?: boolean; goalState?: GoalState;
}> & (
  | { kind: "admission" | "input"; owner?: { turnId: string; startedAt?: number } }
  | { kind: "status"; activity: "running" | "idle"; startedAt?: number }
  | { kind: "completed" | "message" | "progress" | "activity" | "rejection" }
  | { kind: "recovery"; active: boolean }
);
type Command = ({ kind: "submit"; role: DeliveryRole } & TurnRef) | ({ kind: "written" | "reject" } & TurnRef)
  | { kind: "transport-lost" } | { kind: "local-stop" | "forget"; chatId: string }
  | { kind: "fence" | "settle-completed-lifecycle"; chatId: string; completedTurnIds: readonly string[] }
  | { kind: "reattach"; chatId: string; liveTurnIds: readonly string[] }
  | { kind: "restore-pending"; chatId: string; generation: number; turnId: string | null };
export type RunEffect = { kind: "run-status"; chatId: string; state: RunState } | { kind: "completion"; chatId: string }
  | ({ kind: "discard-send" } & TurnRef) | { kind: "prune-inbound" | "prune-lifecycle-inbound"; chatId: string; turnIds: readonly string[] };
interface ObservationResult { forward: "normal" | "without-owner" | "drop"; effects: readonly RunEffect[]; }
export type GoalState = Readonly<{
  active: boolean; status?: "active" | "blocked"; ui_summary?: string; objective?: string; recap?: string;
}>;
export type RunState = Readonly<{
  active: boolean; generation: number; latestTurnId: string | null; startedAt: number | null;
  unsettled: boolean; goalState?: GoalState;
}>;
type ActivityListener = (chatId: string, active: boolean) => void;
const IDLE: RunState = Object.freeze({ active: false, generation: 0, latestTurnId: null, startedAt: null, unsettled: false });
const COMPLETED_TURN_FENCE_MAX = 256;
const sameGoal = (a?: GoalState, b?: GoalState) => a === b || (a !== undefined && b !== undefined
  && a.active === b.active && a.status === b.status && a.ui_summary === b.ui_summary
  && a.objective === b.objective && a.recap === b.recap);
const observedSet = (s?: CanonicalRunSnapshot) => new Set(s?.observedTurnIds.filter(Boolean) ?? []);
export class ClientRunLedger {
  private chats = new Map<string, ChatRecord>();
  private listeners = new Map<string, Set<() => void>>();
  private activeListeners = new Set<ActivityListener>();
  private activeIds: readonly string[] = Object.freeze([]);
  getSnapshot(chatId: string | null): RunState { return chatId ? this.chats.get(chatId)?.snapshot ?? IDLE : IDLE; }
  subscribe(chatId: string | null, notify: () => void): () => void {
    if (!chatId) return () => {};
    const listeners = this.listeners.get(chatId) ?? this.listeners.set(chatId, new Set()).get(chatId)!;
    listeners.add(notify);
    return () => {
      listeners.delete(notify);
      if (!listeners.size && this.listeners.get(chatId) === listeners) this.listeners.delete(chatId);
    };
  }
  getActiveSnapshot = (): readonly string[] => this.activeIds;
  subscribeActive = (notify: ActivityListener): (() => void) => {
    this.activeListeners.add(notify);
    return () => { this.activeListeners.delete(notify); };
  };
  private isTerminal(chat: ChatRecord | undefined, turnId: string) {
    return !!chat && (chat.closed.has(turnId) || chat.fenced.has(turnId));
  }
  isCompleted({ chatId, turnId }: TurnRef): boolean { return this.isTerminal(this.chats.get(chatId), turnId); }
  hasPendingSend({ chatId, turnId }: TurnRef): boolean { return this.chats.get(chatId)?.turns.get(turnId)?.delivery != null; }
  states(): readonly Readonly<{ chatId: string; state: RunState }>[] {
    return Array.from(this.chats, ([chatId, chat]) => ({ chatId, state: chat.snapshot }));
  }
  unresolvedChatIds(): string[] {
    return [...this.chats].flatMap(([id, c]) => (c.anonymousActive || c.effectiveStartedAt !== null || this.hasOpenTurn(c) ? [id] : []));
  }
  soleSentTurn(lastApplicationMessage: TurnRef | null): TurnRef | null {
    if (!lastApplicationMessage) return null;
    let candidate: TurnRef | null = null;
    for (const [id, chat] of this.chats) for (const [turnId, turn] of chat.turns) {
      if (turn.delivery?.phase !== "sent") continue;
      if (candidate) return null;
      candidate = { chatId: id, turnId };
    }
    return candidate?.chatId === lastApplicationMessage.chatId && candidate.turnId === lastApplicationMessage.turnId ? candidate : null;
  }
  transition(command: Command): readonly RunEffect[] {
    if (command.kind === "transport-lost") return this.applyCommand(command);
    return this.commit(command.chatId, this.getSnapshot(command.chatId), this.applyCommand(command));
  }
  clearGoal(chatId: string): void { this.commit(chatId, this.getSnapshot(chatId), [], null); }
  private commit(chatId: string, before: RunState, effects: readonly RunEffect[], goal?: GoalState | null): readonly RunEffect[] {
    const chat = goal ? this.ensureChat(chatId) : this.chats.get(chatId);
    const unsettled = this.hasOpenTurn(chat);
    const active = chat?.anonymousActive === true || chat?.effectiveStartedAt != null || unsettled;
    const generation = chat?.generation ?? 0, latestTurnId = chat?.latestTurnId ?? null, startedAt = chat?.effectiveStartedAt ?? null;
    const runChanged = active !== before.active || startedAt !== before.startedAt || unsettled !== before.unsettled
      || latestTurnId !== before.latestTurnId || generation !== before.generation;
    const nextGoal = goal === undefined ? chat?.snapshot.goalState : goal ?? undefined;
    const goalState = sameGoal(before.goalState, nextGoal) ? before.goalState : nextGoal && Object.freeze({ ...nextGoal });
    if (!runChanged && goalState === before.goalState) return effects;
    const state = chat ? Object.freeze({ active, generation, latestTurnId, startedAt, unsettled, goalState }) : IDLE;
    if (chat) chat.snapshot = state;
    if (active !== before.active) {
      this.activeIds = Object.freeze(active ? [...this.activeIds, chatId] : this.activeIds.filter(id => id !== chatId));
      for (const notify of this.activeListeners) notify(chatId, active);
    }
    for (const notify of this.listeners.get(chatId) ?? []) notify();
    return runChanged ? [...effects, { kind: "run-status", chatId, state }] : effects;
  }
  private applyCommand(command: Command): readonly RunEffect[] {
    const effects: RunEffect[] = [];
    switch (command.kind) {
      case "submit": {
        const chat = this.ensureChat(command.chatId);
        if (command.role === "candidate-owner") this.advance(chat, command.turnId);
        this.ensureTurn(chat, command.turnId).delivery = { phase: "queued", role: command.role };
        break;
      }
      case "written": {
        const turn = this.chats.get(command.chatId)?.turns.get(command.turnId);
        if (turn?.delivery) turn.delivery = { phase: "sent", role: turn.delivery.role };
        break;
      }
      case "reject": this.reject(command.chatId, command.turnId, effects); break;
      case "transport-lost":
        for (const chat of this.chats.values()) for (const turn of chat.turns.values()) {
          turn.needsLiveCheck = turn.openOrder !== null && (!turn.delivery || turn.delivery.phase === "accepted");
          if (turn.delivery?.phase === "sent") turn.delivery = { phase: "unknown", role: turn.delivery.role };
        }
        break;
      case "local-stop": {
        const chat = this.chats.get(command.chatId);
        if (!chat) break;
        const openTurnIds = this.openTurnIds(chat);
        if (chat.latestTurnId) this.rememberClosed(chat, chat.latestTurnId);
        for (const turnId of openTurnIds) { this.rememberClosed(chat, turnId); this.settle(command.chatId, turnId, effects); }
        chat.latestTurnId = chat.effectiveStartedAt = null;
        chat.anonymousActive = false;
        break;
      }
      case "forget": this.chats.delete(command.chatId); break;
      case "restore-pending": {
        const snap = this.getSnapshot(command.chatId);
        if (snap.generation !== command.generation || snap.active) break;
        const chat = this.ensureChat(command.chatId);
        if (command.turnId ? this.isTerminal(chat, command.turnId)
          : chat.generation !== 0 || chat.closed.size > 0 || chat.fenced.size > 0) break;
        this.advance(chat, command.turnId);
        chat.anonymousActive = command.turnId === null;
        break;
      }
      case "reattach": {
        const chat = this.chats.get(command.chatId);
        if (!chat) break;
        const live = new Set(command.liveTurnIds), retired: string[] = [];
        for (const [turnId, turn] of chat.turns) {
          if (turn.needsLiveCheck && !live.has(turnId)) retired.push(turnId);
          turn.needsLiveCheck = false;
        }
        if (retired.length) this.completeTurns(command.chatId, retired, "lifecycle", effects);
        break;
      }
      case "fence":
      case "settle-completed-lifecycle":
        this.completeTurns(command.chatId, command.completedTurnIds, command.kind === "fence" ? "content" : "lifecycle", effects);
        break;
      default: { const unhandled: never = command; throw new Error(`Unexpected run command: ${unhandled}`); }
    }
    return effects;
  }
  observe(observation: RunObservation): ObservationResult {
    const before = this.getSnapshot(observation.chatId);
    const result = this.applyObservation(observation);
    const goal = result.forward === "drop" || observation.systemCommand ? undefined : observation.goalState;
    return { ...result, effects: this.commit(observation.chatId, before, result.effects, goal) };
  }
  private applyObservation(obs: RunObservation): ObservationResult {
    const { chatId, turnId } = obs;
    let chat = this.chats.get(chatId);
    const effects: RunEffect[] = [];
    if (turnId !== null && chat?.fenced.has(turnId)) return { forward: "drop", effects };
    if (turnId && chat?.closed.has(turnId)) {
      if (obs.lifecycleSignal || obs.kind === "recovery" || obs.kind === "rejection"
        || (obs.kind === "status" && obs.activity === "running")) return { forward: "drop", effects };
      if (obs.kind === "activity" || obs.kind === "progress") return { forward: "normal", effects };
    }
    let forward: ObservationResult["forward"] = "normal";
    if ((obs.kind === "admission" || obs.kind === "input") && obs.owner?.turnId) {
      const { owner } = obs;
      chat = this.ensureChat(chatId);
      const isCandidate = !!turnId && turnId !== owner.turnId && chat.turns.get(turnId)?.delivery?.role === "candidate-owner";
      if (this.isTerminal(chat, owner.turnId)) {
        if (isCandidate) this.reject(chatId, turnId, effects);
        forward = "without-owner";
      } else {
        if (isCandidate) this.settle(chatId, turnId, effects);
        if (chat.latestTurnId !== owner.turnId) this.advance(chat, owner.turnId);
        if (typeof owner.startedAt === "number") {
          this.ensureTurn(chat, owner.turnId).startedAt = chat.effectiveStartedAt = owner.startedAt;
        }
      }
    }
    if (obs.kind === "admission") { if (turnId) this.accept(chatId, turnId, effects); return { forward, effects }; }
    if (obs.systemCommand) return { forward, effects };
    if (obs.kind === "rejection") { if (turnId) this.reject(chatId, turnId, effects); return { forward, effects }; }
    if (turnId) this.accept(chatId, turnId, effects);
    if (obs.kind === "recovery") {
      if (!obs.active) {
        if (!turnId || !chat?.latestTurnId || turnId === chat.latestTurnId) {
          effects.push(...this.applyCommand({ kind: "local-stop", chatId }));
        }
      } else {
        chat = this.ensureChat(chatId);
        if (turnId) this.advance(chat, turnId);
        else chat.anonymousActive = true;
      }
      return { forward, effects };
    }
    if (obs.kind === "activity" && !this.getSnapshot(chatId).active
      && (turnId !== null || !chat?.latestTurnId || !this.isCompleted({ chatId, turnId: chat.latestTurnId }))) {
      chat = this.ensureChat(chatId);
      this.advance(chat, turnId);
      chat.anonymousActive = turnId === null;
    }
    const completion = obs.kind === "completed" || (obs.kind === "status" && obs.activity === "idle");
    const superseded = completion && chat?.latestTurnId != null && turnId !== chat.latestTurnId;
    if (obs.kind === "status" && obs.activity === "running" && typeof obs.startedAt === "number") {
      chat = this.ensureChat(chatId);
      this.advance(chat, turnId);
      if (turnId) this.ensureTurn(chat, turnId).startedAt = obs.startedAt;
      chat.effectiveStartedAt = obs.startedAt;
    } else if (obs.kind === "status" || obs.kind === "completed") {
      chat = this.ensureChat(chatId);
      if (turnId) { this.rememberClosed(chat, turnId); this.settle(chatId, turnId, effects); }
      if (chat.latestTurnId === null || turnId === chat.latestTurnId) {
        chat.anonymousActive = false;
        chat.effectiveStartedAt = null;
      }
      effects.push({ kind: "completion", chatId });
    }
    return { forward: superseded ? "drop" : forward, effects };
  }
  canApplyCanonical(request: CanonicalRequest): boolean {
    const chat = this.chats.get(request.chatId);
    const completed = new Set(chat?.fenced);
    for (const turnId of request.completedTurnIds) if (turnId) completed.add(turnId);
    const observed = observedSet(request.snapshot);
    const latestTurnId = chat?.latestTurnId ?? null;
    if (chat) {
      for (const [turnId, turn] of chat.turns) {
        if (turn.openOrder !== null && !this.canonicalTurnWillSettle(chat, turnId, completed, observed, request.snapshot)) return false;
      }
      if (chat.effectiveStartedAt !== null && latestTurnId === null && (!request.snapshot || request.snapshot.hasPendingToolCalls)) return false;
    }
    return (chat?.generation ?? 0) === request.generation || (latestTurnId !== null && completed.has(latestTurnId));
  }
  applyCanonical(request: CanonicalRequest): { accepted: boolean; effects: readonly RunEffect[] } {
    const before = this.getSnapshot(request.chatId);
    const result = this.applyCanonicalSnapshot(request);
    return { ...result, effects: this.commit(request.chatId, before, result.effects) };
  }
  private applyCanonicalSnapshot(request: CanonicalRequest): { accepted: boolean; effects: readonly RunEffect[] } {
    const { chatId, snapshot } = request;
    const effects: RunEffect[] = [];
    this.completeTurns(chatId, request.completedTurnIds, "content", effects);
    if (!this.canApplyCanonical({ ...request, completedTurnIds: [] })) return { accepted: false, effects };
    const chat = this.chats.get(chatId);
    if (!chat) return { accepted: true, effects };
    // canApplyCanonical checked every open turn, but not every supplement.
    for (const turnId of this.openTurnIds(chat)) { this.rememberClosed(chat, turnId); this.settle(chatId, turnId, effects); }
    const observed = observedSet(snapshot);
    for (const [turnId, turn] of chat.turns) {
      if (turn.delivery?.role !== "supplement" || !this.canonicalTurnWillSettle(chat, turnId, chat.fenced, observed, snapshot)) continue;
      turn.delivery = null;
      this.removeEmptyTurn(chat, turnId, turn);
      effects.push({ kind: "discard-send", chatId, turnId });
    }
    chat.anonymousActive = false;
    chat.effectiveStartedAt = null;
    return { accepted: true, effects };
  }
  private ensureChat(chatId: string): ChatRecord {
    return this.chats.get(chatId) ?? this.chats.set(chatId, {
      snapshot: IDLE, generation: 0, latestTurnId: null, effectiveStartedAt: null, anonymousActive: false,
      turns: new Map(), closed: new Set(), fenced: new Set(),
    }).get(chatId)!;
  }
  private ensureTurn(chat: ChatRecord, turnId: string): TurnRecord {
    return chat.turns.get(turnId) ?? chat.turns.set(turnId, {
      delivery: null, openOrder: null, startedAt: null, needsLiveCheck: false,
    }).get(turnId)!;
  }
  private advance(chat: ChatRecord, turnId: string | null): void {
    chat.generation += 1;
    chat.latestTurnId = turnId || null;
    if (turnId) {
      chat.anonymousActive = false;
      this.ensureTurn(chat, turnId).openOrder ??= chat.generation;
    }
  }
  private hasOpenTurn(chat: ChatRecord | undefined): boolean {
    if (!chat) return false;
    for (const turn of chat.turns.values()) if (turn.openOrder !== null) return true;
    return false;
  }
  private openTurnIds(chat: ChatRecord): string[] {
    return [...chat.turns].filter(([, t]) => t.openOrder !== null)
      .sort((a, b) => a[1].openOrder! - b[1].openOrder!).map(([id]) => id);
  }
  private accept(chatId: string, turnId: string, effects: RunEffect[]): void {
    const chat = this.chats.get(chatId), turn = chat?.turns.get(turnId);
    if (!chat || !turn?.delivery) return;
    if (turn.delivery.phase === "queued") effects.push({ kind: "discard-send", chatId, turnId });
    if (turn.delivery.role === "supplement") {
      turn.delivery = null;
      this.removeEmptyTurn(chat, turnId, turn);
    } else if (turn.delivery.phase !== "accepted") turn.delivery = { phase: "accepted", role: "candidate-owner" };
  }
  private removeEmptyTurn(chat: ChatRecord, turnId: string, turn: TurnRecord): void {
    if (turn.delivery === null && turn.openOrder === null && turn.startedAt === null) chat.turns.delete(turnId);
  }
  private settle(chatId: string, turnId: string, effects: RunEffect[]): void {
    this.chats.get(chatId)?.turns.delete(turnId);
    effects.push({ kind: "discard-send", chatId, turnId });
  }
  private reject(chatId: string, turnId: string, effects: RunEffect[]): void {
    if (!turnId) return;
    const chat = this.chats.get(chatId);
    const rejectedLatest = chat?.latestTurnId === turnId;
    this.settle(chatId, turnId, effects);
    effects.push({ kind: "prune-inbound", chatId, turnIds: [turnId] });
    if (!chat || !rejectedLatest) return;
    let previous: { turnId: string; order: number; startedAt: number | null } | null = null;
    for (const [id, turn] of chat.turns) {
      if (turn.openOrder !== null && (!previous || turn.openOrder > previous.order)) {
        previous = { turnId: id, order: turn.openOrder, startedAt: turn.startedAt };
      }
    }
    chat.latestTurnId = previous?.turnId ?? null;
    chat.effectiveStartedAt = previous?.startedAt ?? null;
  }
  private rememberClosed(chat: ChatRecord, turnId: string): void {
    chat.closed.add(turnId);
    this.trimTerminalSet(chat.closed, chat.latestTurnId);
  }
  private completeTurns(
    chatId: string, turnIds: readonly string[], coverage: "lifecycle" | "content", effects: RunEffect[],
  ): void {
    let chat = this.chats.get(chatId);
    for (const turnId of turnIds) {
      if (!turnId) continue;
      chat ??= this.ensureChat(chatId);
      this.rememberClosed(chat, turnId);
      this.settle(chatId, turnId, effects);
      if (chat.latestTurnId === turnId) chat.effectiveStartedAt = null;
      if (coverage === "content") chat.fenced.add(turnId);
    }
    if (coverage === "content") {
      if (chat) this.trimTerminalSet(chat.fenced);
      effects.push({ kind: "prune-inbound", chatId, turnIds: [...(chat?.fenced ?? [])] });
    } else effects.push({ kind: "prune-lifecycle-inbound", chatId, turnIds });
  }
  private trimTerminalSet(turnIds: Set<string>, retainedTurnId?: string | null): void {
    for (const oldest of turnIds) {
      if (turnIds.size <= COMPLETED_TURN_FENCE_MAX) break;
      if (oldest !== retainedTurnId) turnIds.delete(oldest);
    }
  }
  private canonicalTurnWillSettle(
    chat: ChatRecord | undefined, turnId: string, completed: ReadonlySet<string>,
    observed: ReadonlySet<string>, snapshot?: CanonicalRunSnapshot,
  ): boolean {
    if (completed.has(turnId)) return true;
    const delivery = chat?.turns.get(turnId)?.delivery;
    if (delivery?.role !== "supplement" || !snapshot || snapshot.activeTurnId === turnId || snapshot.hasPendingToolCalls) return false;
    return observed.has(turnId) || delivery.phase === "unknown";
  }
}
