import i18n from "i18next";
import { resolveInitialLocale } from "../i18n/config";
import { uploadAttachments, uploadCapability, type AttachmentReference, type UploadCapability } from "../../../packages/client-events/attachments";
import { DeliveryReceipts } from "../../../packages/client-events/delivery";
import { decodeNotification } from "../../../packages/client-events/notifications";
import type {
  ActiveDialogueIntent,
  ActiveDialogueRow,
  ChatSummary,
  ConnectionStatus,
  InboundEvent,
  Outbound,
  OutboundMedia,
  ToolProgressEvent,
  UIMessage,
  SidebarStatePayload,
  GoalStateWsPayload,
  WorkspaceScopePayload,
} from "./types";
import { WebuiThreadCache } from "./webui-thread-cache";
import { normalizeToolProgressEvents, toolProgressId } from "./tool-traces";
import { gatewayScope, type ReloadCache } from "./reload-cache";
import { pendingTurnReply, replyStreamKey } from "./received-turn-reply";
import { GatewayConnection } from "../../../packages/client-core/gateway-connection";
import { ClientStops } from "../../../packages/client-core/client-stops";
import { GatewayRequests } from "../../../packages/client-core/gateway-requests";
import { openGatewaySocket } from "./runtime";
import { GatewayOutbox } from "../../../packages/client-core/gateway-outbox";
import { createSessionCatalog } from "./session-catalog";
import { isChannelChatAlias } from "./session-identity";
import { createSubagentTaskStore } from "./subagent-task-store";
import {
  ClientRunLedger, type CanonicalRunSnapshot, type RunEffect, type RunObservation, type RunState,
} from "../../../packages/client-core/client-run-ledger";

export type { CanonicalRunSnapshot };

const WS_DEBUG_CACHE_TTL_MS = 1_000;
let wsDebugCache: { checkedAt: number; enabled: boolean } | null = null;

function wsInboundDebugEnabled(): boolean {
  if (typeof globalThis === "undefined") return false;
  if (import.meta.env.MODE === "test") return false;
  const now = Date.now();
  if (wsDebugCache && now - wsDebugCache.checkedAt < WS_DEBUG_CACHE_TTL_MS) {
    return wsDebugCache.enabled;
  }
  let enabled = !import.meta.env.PROD;
  try {
    const raw = globalThis.localStorage?.getItem("nanobot_debug_ws")?.trim().toLowerCase() ?? "";
    if (["0", "false", "off", "no"].includes(raw)) enabled = false;
    if (["1", "true", "on", "yes"].includes(raw)) enabled = true;
  } catch { /* Storage may be unavailable. Keep the environment default. */ }
  wsDebugCache = { checkedAt: now, enabled };
  return enabled;
}

function summarizeInboundWsPayload(ev: InboundEvent): unknown {
  if (ev.event === "ready") return { ...ev, upload: "[redacted]" };
  if (ev.event !== "delta" && ev.event !== "reasoning_delta") return ev;
  const { text } = ev;
  const max = 240;
  return typeof text === "string" && text.length > max
    ? { ...ev, text: `${text.slice(0, max)}… (${text.length} chars)` }
    : { ...ev };
}

function validDialogueRow(row: ActiveDialogueRow): boolean {
  return !!row && typeof row.key === "string"
    && Number.isSafeInteger(row.sequence) && row.sequence >= 0
    && Number.isSafeInteger(row.viewed_until_ms) && row.viewed_until_ms >= 0
    && Number.isSafeInteger(row.active_until_ms) && row.active_until_ms >= 0
    && typeof row.queued === "boolean" && typeof row.unread === "boolean"
    && typeof row.running === "boolean" && typeof row.recovery === "boolean"
    && typeof row.pinned === "boolean";
}

type SystemCommandReply = Extract<InboundEvent, { event: "message" }> | undefined;

type Unsubscribe = () => void;
type EventHandler = (ev: InboundEvent) => void;
type SessionUpdateScope = Extract<InboundEvent, { event: "session_updated" }>["scope"];
export interface TaskNotice {
  event: Extract<InboundEvent, { event: "turn_end" | "recovery_state" }>;
  temporary: boolean;
  sessionKey?: string;
}

class Listeners<Args extends unknown[] = []> extends Set<(...args: Args) => void> {
  subscribe = (handler: (...args: Args) => void): Unsubscribe => {
    this.add(handler);
    return () => { this.delete(handler); };
  };

  emit(...args: Args) {
    for (const handler of this) handler(...args);
  }

  // A failing consumer must not block ready, pairing or reconnect bookkeeping.
  emitSafely(...args: Args) {
    for (const handler of this) {
      try { handler(...args); } catch { /* Continue with the next listener. */ }
    }
  }
}

class ChatMap<T> extends Map<string, T> {
  constructor(private readonly create: () => T) {
    super();
  }

  ensure(chatId: string): T {
    const current = this.get(chatId);
    if (current !== undefined) return current;
    const value = this.create();
    this.set(chatId, value);
    return value;
  }
}

interface Transcript {
  handler: EventHandler;
  readReply?: (turnId: string, disconnectedStreams?: ReadonlySet<string>) => string | undefined;
  readPrompt?: (turnId: string) => string | undefined;
}

type ErrorTarget = { chatId: string; turnId?: string };
type Rejection = Extract<InboundEvent, { event: "error" }>;

export type StreamError =
  | (Partial<ErrorTarget> & { kind: "message_too_big" })
  | (Partial<ErrorTarget> & Pick<Rejection, "reason"> & { kind: "workspace_scope_rejected" })
  | (Required<ErrorTarget> & Pick<Rejection, "detail" | "reason"> & { kind: "turn_rejected" })
  | (ErrorTarget & {
      kind: "model_request_failed";
      errorKind?: string;
      attempts?: number;
    });

interface SendOptions extends Pick<UIMessage, "cliApps" | "mcpPresets" | "sessionMentions" | "turnId">,
  Pick<ChatSummary, "modelOptions" | "workspaceScope">,
  Pick<Extract<Outbound, { type: "message" }>, "intent"> {
  quotedContext?: string;
  userShell?: boolean;
  startsNewRun?: boolean;
}

interface PendingSystemCommand {
  chatId: string;
  resolve: (value: SystemCommandReply) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

function schedule(delay: number, run: () => void) {
  const timer = setTimeout(run, delay);
  return () => clearTimeout(timer);
}

const SYSTEM_COMMAND_TURN_PREFIX = "webui-system:";

export function isSystemCommandTurnId(value: string | null | undefined): value is string {
  return typeof value === "string" && value.startsWith(SYSTEM_COMMAND_TURN_PREFIX);
}

export interface NanobotClientOptions {
  url: string;
  reloadCache?: ReloadCache;
  reconnect?: boolean;
  maxFrameBytes?: number;
  onReauth?: (signal: AbortSignal) => Promise<string | null>;
  socketFactory?: (url: string) => WebSocket;
  maxBackoffMs?: number;
}

function runObservation(event: InboundEvent, turnId: string | null): RunObservation | null {
  if (!("chat_id" in event) || !event.chat_id) return null;
  const base = { chatId: event.chat_id, turnId, systemCommand: isSystemCommandTurnId(turnId) };
  switch (event.event) {
    case "message_accepted":
    case "user_message": {
      const activeTurnId = event.active_turn_id ?? (event.starts_turn ? event.turn_id : undefined);
      if (event.event === "user_message" && event.provenance?.session_message && !activeTurnId) {
        return { ...base, kind: "activity" };
      }
      return {
        ...base,
        kind: event.event === "message_accepted" ? "admission" : "input",
        ...(activeTurnId ? { owner: { turnId: activeTurnId, startedAt: event.started_at } } : {}),
      };
    }
    case "goal_status":
      return { ...base, kind: "status", activity: event.status, startedAt: event.started_at };
    case "turn_failure_notice":
      return null;
    case "goal_state":
    case "turn_end": {
      const goal = event.goal_state;
      return {
        ...base, kind: event.event === "turn_end" ? "completed" : "progress",
        goalState: typeof goal?.active === "boolean" ? goal : undefined,
      };
    }
    case "error":
      return { ...base, kind: "rejection" };
    case "delta":
    case "reasoning_delta":
      return { ...base, kind: event.text ? "activity" : "progress" };
    case "stream_end":
      return { ...base, kind: "activity" };
    case "retry_status":
      return { ...base, lifecycleSignal: true, kind: event.state === "recovered" || event.state === "cleared" ? "progress" : "activity" };
    case "recovery_state":
      return event.status === "recovered" && event.reason === "superseded"
        ? { ...base, kind: "progress" }
        : { ...base, kind: "recovery", active: event.status === "resuming" };
    case "attached":
      return event.recovery_state && event.recovery_state.status !== "recovered"
        ? { ...base, kind: "recovery", active: event.recovery_state.status === "resuming" }
        : { ...base, kind: "progress" };
    case "message":
      return { ...base, kind: "message" };
    default:
      return { ...base, kind: "progress" };
  }
}

export class NanobotClient {
  private readonly connection: GatewayConnection;
  private upload: UploadCapability | null = null;
  private receipts = new DeliveryReceipts();
  private readonly runtimeModel = new Listeners<[modelName: string | null, modelPreset?: string | null]>();
  private readonly sessionsChanged = new Listeners();
  private readonly sessionUpdate = new Listeners<[chatId: string, scope?: SessionUpdateScope, workspaceScope?: WorkspaceScopePayload]>();
  private readonly sidebarUpdate = new Listeners<[state: SidebarStatePayload]>();
  private readonly activeDialogues = new Listeners<[rows: ActiveDialogueRow[]]>();
  private readonly toolChanges = new Listeners();
  private readonly runningTools = new Map<string, { turnId: string | null; calls: Map<string, ToolProgressEvent>; latest?: ToolProgressEvent }>();
  private readonly runStatus = new Listeners<[chatId: string, state: RunState]>();
  private readonly runCompletion = new Listeners<[chatId: string]>();
  private readonly errors = new Listeners<[error: StreamError]>();
  private readonly taskNotices = new Listeners<[notice: TaskNotice]>();
  private readonly pairingChange = new Listeners();
  private readonly ready = new Listeners();

  onRuntimeModelUpdate = this.runtimeModel.subscribe;
  onSessionsChanged = this.sessionsChanged.subscribe;
  onSessionUpdate = this.sessionUpdate.subscribe;
  onSidebarStateUpdate = this.sidebarUpdate.subscribe;
  onActiveDialogues = this.activeDialogues.subscribe;
  onToolChange = this.toolChanges.subscribe;
  onError = this.errors.subscribe;
  onTaskNotice = this.taskNotices.subscribe;
  onPairingChange = this.pairingChange.subscribe;
  onReady = this.ready.subscribe;

  private readonly chatHandlers = new ChatMap(() => new Set<EventHandler>());
  private readonly transcriptHandlers = new Map<string, Transcript>();
  private readonly pendingInboundByChat = new ChatMap<InboundEvent[]>(() => []);
  private readonly disconnectedStreamsByChat = new ChatMap(() => new Set<string>());
  private readonly turnPromptsByChat = new ChatMap(() => new Map<string, string>());
  private static readonly TURN_PROMPTS_MAX = 32;
  private static readonly PENDING_INBOUND_MAX = 2000;
  private static readonly PENDING_TEMP_INBOUND_MAX = 20_000;
  private knownChats = new Set<string>();
  private temporaryChatIds = new Set<string>();
  readonly threadCache: WebuiThreadCache;
  readonly sessionCatalog: ReturnType<typeof createSessionCatalog>;
  private readonly runs = new ClientRunLedger();
  readonly subagentTasks = createSubagentTaskStore(this);
  readonly runStore: Pick<ClientRunLedger, "subscribe" | "getSnapshot" | "subscribeActive" | "getActiveSnapshot"> = this.runs;
  readonly stops: ClientStops;
  private readonly outbox: GatewayOutbox;
  private readonly requests: GatewayRequests;
  private pendingSystemCommands = new Map<string, PendingSystemCommand>();
  private maxFrameBytes: number | undefined;
  private socketFactory?: (url: string) => WebSocket;
  private currentUrl: string;
  private readonly storageScope?: string;
  private readyChatId: string | null = null;

  constructor(options: NanobotClientOptions) {
    this.maxFrameBytes = this.normalizeMaxFrameBytes(options.maxFrameBytes);
    this.socketFactory = options.socketFactory;
    this.currentUrl = options.url;
    this.storageScope = options.reloadCache?.scope;
    const { onReauth } = options;
    this.connection = new GatewayConnection({
      open: events => openGatewaySocket(this.currentUrl, events, this.socketFactory),
      schedule,
      refresh: onReauth && (() => {
        const controller = new AbortController();
        const done = onReauth(controller.signal).then(url => {
          if (url && !controller.signal.aborted) this.currentUrl = url;
        });
        return { done, cancel: () => controller.abort() };
      }),
    }, {
      reconnect: options.reconnect, maxBackoffMs: options.maxBackoffMs,
      opened: () => this.handleOpen(),
      message: data => this.handleMessage(data),
      disconnected: (retry, code) => this.handleClose(retry, code),
    });
    const fits = (data: string) => this.maxFrameBytes === undefined
      || new TextEncoder().encode(data).byteLength <= this.maxFrameBytes;
    this.outbox = new GatewayOutbox(this.connection, this.runs, {
      fits,
      effects: effects => this.applyRunEffects(effects),
      submitted: ({ chat_id, turn_id, content }, ownsRun) => {
        if (!this.temporaryChatIds.has(chat_id)) this.knownChats.add(chat_id);
        if (ownsRun && turn_id && content.trim()) this.recordTurnPrompt(chat_id, turn_id, content);
      },
      tooBig: (chatId, turnId, submitted) => {
        if (isSystemCommandTurnId(turnId)) this.rejectSystemCommand(turnId, "message_too_big");
        this.errors.emitSafely({ kind: "message_too_big", ...(chatId ? { chatId } : {}), ...(turnId ? { turnId } : {}) });
        if (submitted && chatId && turnId && !isSystemCommandTurnId(turnId)) {
          this.dispatch(chatId, { event: "error", detail: "message_too_big", chat_id: chatId, turn_id: turnId });
        }
      },
    });
    this.stops = new ClientStops(this.runs, this.connection, schedule);
    this.requests = new GatewayRequests(this.connection, {
      requestId: () => crypto.randomUUID(),
      schedule, fits,
      written: () => this.outbox.otherWritten(),
    });
    this.threadCache = new WebuiThreadCache(options.reloadCache);
    this.sessionCatalog = createSessionCatalog(this, options.reloadCache);
  }

  get status(): ConnectionStatus {
    return this.connection.getSnapshot();
  }

  get connectionSession(): symbol | undefined {
    return this.connection.writableSession;
  }

  get defaultChatId(): string | null {
    return this.readyChatId;
  }

  sessionKeyForChat(chatId: string): string | null {
    return this.sessionCatalog.sessionKeyForChat(chatId);
  }

  get preferenceScope(): string {
    return this.storageScope ?? gatewayScope(this.currentUrl);
  }

  updateUrl(url: string, socketFactory?: (url: string) => WebSocket): void {
    this.currentUrl = url;
    if (socketFactory) {
      this.socketFactory = socketFactory;
    }
  }

  onStatus(handler: (status: ConnectionStatus) => void): Unsubscribe {
    const unsubscribe = this.connection.subscribe(() => handler(this.status));
    handler(this.status);
    return unsubscribe;
  }

  requestActiveDialogues(): void {
    if (this.status === "open") this.rawSend({ type: "get_active_dialogues" });
  }

  updateActiveDialogue(key: string, intent: ActiveDialogueIntent): void {
    if (this.status !== "open" || (key.startsWith("websocket:") && this.temporaryChatIds.has(key.slice(10)))) return;
    this.rawSend({ type: "update_active_dialogue", key, ...intent });
  }

  onRunStatus(handler: (chatId: string, state: RunState) => void): Unsubscribe {
    const unsubscribe = this.runStatus.subscribe(handler);
    for (const { chatId, state } of this.runs.states()) handler(chatId, state);
    return unsubscribe;
  }

  onRunCompletion(handler: (chatId: string) => void): Unsubscribe {
    this.runCompletion.add(handler);
    return () => this.runCompletion.delete(handler);
  }

  getRunState(chatId: string): RunState {
    return this.runs.getSnapshot(chatId);
  }

  getRunningTool(chatId: string): ToolProgressEvent | undefined {
    return this.runningTools.get(chatId)?.latest;
  }

  private observeTools(
    chatId: string, turnId: string | null, events: ToolProgressEvent[], { hydrate = false } = {},
  ): void {
    const run = this.getRunState(chatId);
    if (!run.active || (turnId && run.latestTurnId && turnId !== run.latestTurnId)
      || (turnId && this.isRunCompleted(chatId, turnId))) return;
    const previous = this.getRunningTool(chatId);
    const calls = this.runningTools.get(chatId)?.calls ?? new Map<string, ToolProgressEvent>();
    for (const tool of normalizeToolProgressEvents(events)) {
      const id = toolProgressId(tool);
      if (!id) continue;
      if (tool.phase === "start") {
        if (hydrate && calls.has(id)) continue;
        calls.delete(id);
        calls.set(id, tool);
      } else {
        calls.delete(id);
      }
    }
    let latest: ToolProgressEvent | undefined;
    for (const call of calls.values()) latest = call;
    if (latest) this.runningTools.set(chatId, { turnId: turnId ?? run.latestTurnId, calls, latest });
    else this.runningTools.delete(chatId);
    if (previous !== latest) this.toolChanges.emit();
  }

  restorePendingRun(chatId: string, generation: number, turnId: string | null): void {
    this.applyRunEffects(this.runs.transition({ kind: "restore-pending", chatId, generation, turnId }));
  }

  getRunTurnId(chatId: string): string | null {
    return this.getRunState(chatId).latestTurnId;
  }

  isRunCompleted(chatId: string, turnId: string): boolean {
    return this.runs.isCompleted({ chatId, turnId });
  }

  finishRunLocally(chatId: string): void {
    this.applyRunEffects(this.runs.transition({ kind: "local-stop", chatId }));
  }

  updateMaxFrameBytes(maxFrameBytes?: number): void {
    this.maxFrameBytes = this.normalizeMaxFrameBytes(maxFrameBytes);
  }

  getRunGeneration(chatId: string): number {
    return this.getRunState(chatId).generation;
  }

  hasUnsettledRun(chatId: string): boolean {
    return this.getRunState(chatId).unsettled;
  }

  getUnsettledRunChatIds(): string[] {
    return this.runs.unresolvedChatIds().filter((chatId) => !this.temporaryChatIds.has(chatId));
  }

  private normalizeMaxFrameBytes(value: number | undefined): number | undefined {
    if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
      return undefined;
    }
    return Math.floor(value);
  }

  canReconcileCanonicalCompletion(
    chatId: string,
    expectedRunGeneration: number,
    completedTurnIds: readonly string[],
    snapshot?: CanonicalRunSnapshot,
  ): boolean {
    return this.runs.canApplyCanonical({
      chatId, generation: expectedRunGeneration, completedTurnIds, snapshot,
    });
  }

  reconcileCanonicalCompletion(
    chatId: string,
    expectedRunGeneration: number,
    completedTurnIds: readonly string[],
    snapshot?: CanonicalRunSnapshot,
  ): boolean {
    const result = this.runs.applyCanonical({
      chatId, generation: expectedRunGeneration, completedTurnIds, snapshot,
    });
    this.applyRunEffects(result.effects);
    return result.accepted;
  }

  fenceCanonicalCompletedTurns(chatId: string, completedTurnIds: readonly string[]): void {
    this.applyRunEffects(this.runs.transition({ kind: "fence", chatId, completedTurnIds }));
  }

  settleCompletedRunLifecycle(chatId: string, completedTurnIds: readonly string[]): void {
    this.applyRunEffects(this.runs.transition({ kind: "settle-completed-lifecycle", chatId, completedTurnIds }));
  }

  hasTranscript(chatId: string): boolean {
    return this.transcriptHandlers.has(chatId);
  }

  getGoalState(chatId: string): GoalStateWsPayload | undefined {
    return this.getRunState(chatId).goalState;
  }

  clearGoalState(chatId: string): void {
    this.runs.clearGoal(chatId);
  }

  private applyRunEffects(effects: readonly RunEffect[]): void {
    for (const effect of effects) {
      if (effect.kind === "run-status" || effect.kind === "completion") {
        const { chatId } = effect;
        const tools = this.runningTools.get(chatId);
        const run = this.getRunState(chatId);
        if (tools && (!run.active || tools.turnId !== run.latestTurnId
          || (tools.turnId && this.isRunCompleted(chatId, tools.turnId)))) {
          this.runningTools.delete(chatId);
          this.toolChanges.emit();
        }
      }
      switch (effect.kind) {
        case "run-status":
          this.runStatus.emit(effect.chatId, effect.state);
          break;
        case "completion":
          this.runCompletion.emit(effect.chatId);
          break;
        case "discard-send":
          this.outbox.discard(effect.chatId, effect.turnId);
          break;
        case "prune-inbound":
        case "prune-lifecycle-inbound": {
          const pending = this.pendingInboundByChat.get(effect.chatId);
          if (!pending) break;
          const turnIds = new Set(effect.turnIds);
          const remaining = pending.filter((event) => (
            !("turn_id" in event)
            || typeof event.turn_id !== "string"
            || !turnIds.has(event.turn_id)
            || (effect.kind === "prune-lifecycle-inbound"
              && event.event !== "goal_status" && event.event !== "recovery_state" && event.event !== "retry_status")
          ));
          if (remaining.length > 0) this.pendingInboundByChat.set(effect.chatId, remaining);
          else this.pendingInboundByChat.delete(effect.chatId);
          if (effect.kind === "prune-inbound") {
            for (const turnId of turnIds) this.clearTurn(effect.chatId, turnId);
          }
          break;
        }
        default: {
          const exhaustive: never = effect;
          return exhaustive;
        }
      }
    }
  }

  onChat(chatId: string, handler: EventHandler): Unsubscribe {
    this.chatHandlers.ensure(chatId).add(handler);
    this.attach(chatId);
    return () => {
      const current = this.chatHandlers.get(chatId);
      if (!current) return;
      current.delete(handler);
      if (current.size === 0) this.chatHandlers.delete(chatId);
    };
  }

  readTurnReply(chatId: string, turnId: string): string | undefined {
    const disconnected = this.disconnectedStreamsByChat.get(chatId);
    const mounted = this.transcriptHandlers.get(chatId);
    return mounted
      ? mounted.readReply?.(turnId, disconnected)
      : pendingTurnReply(this.pendingInboundByChat.get(chatId) ?? [], turnId, disconnected);
  }

  readTurnPrompt(chatId: string, turnId: string): string | undefined {
    return this.turnPromptsByChat.get(chatId)?.get(turnId)
      ?? this.transcriptHandlers.get(chatId)?.readPrompt?.(turnId);
  }

  onTranscript(
    chatId: string,
    handler: EventHandler,
    readReply?: Transcript["readReply"],
    readPrompt?: Transcript["readPrompt"],
  ): Unsubscribe {
    if (this.transcriptHandlers.has(chatId)) {
      throw new Error(`Transcript already subscribed: ${chatId}`);
    }
    const subscription = { handler, readReply, readPrompt };
    this.transcriptHandlers.set(chatId, subscription);
    const pending = this.pendingInboundByChat.get(chatId);
    this.pendingInboundByChat.delete(chatId);
    for (const event of pending ?? []) handler(event);
    this.attach(chatId, { includeStreams: true });
    return () => {
      if (this.transcriptHandlers.get(chatId) === subscription) {
        this.transcriptHandlers.delete(chatId);
      }
    };
  }

  connect(): void { this.connection.connect(); }
  close(): void { this.connection.close(); }
  reconnectNow(): void { this.connection.reconnectNow(); }

  cancelPendingChat(): boolean {
    return this.requests.cancelPendingChat();
  }

  discardTemporaryChat(chatId: string): void {
    if (!this.temporaryChatIds.has(chatId)) return;
    this.rawSend({ type: "discard_temporary_chat", chat_id: chatId });
    this.forgetTemporaryChat(chatId);
  }

  newChat(timeoutMs?: number, workspaceScope?: WorkspaceScopePayload | null): Promise<string> {
    return this.requests.createChat({ type: "new_chat", workspace_scope: workspaceScope ?? undefined }, timeoutMs);
  }

  newTemporaryChat(timeoutMs?: number): Promise<string> {
    return this.requests.createChat({ type: "new_temporary_chat" }, timeoutMs);
  }

  transcribeAudio(...args: Parameters<GatewayRequests["transcribeAudio"]>) {
    return this.requests.transcribeAudio(...args);
  }

  requestMutation<T>(...args: Parameters<GatewayRequests["requestMutation"]>) {
    return this.requests.requestMutation<T>(...args);
  }

  forkChat(
    sourceChatId: string,
    beforeUserIndex: number,
    title?: string,
    timeoutMs?: number,
  ): Promise<string> {
    return this.requests.createChat({
      type: "fork_chat",
      source_chat_id: sourceChatId,
      before_user_index: beforeUserIndex,
      ...(title?.trim() ? { title: title.trim() } : {}),
    }, timeoutMs);
  }

  attach(chatId: string, { includeStreams = false } = {}): void {
    if (this.temporaryChatIds.has(chatId)) return;
    this.knownChats.add(chatId);
    if (this.connection.writableSession) {
      this.rawSend({ type: "attach", chat_id: chatId, ...(includeStreams ? { include_streams: true } : {}) });
    }
  }

  private captureUpload() {
    const session = this.connection.writableSession;
    const capability = this.upload;
    const stillConnected = () => !!session && this.connection.writableSession === session && this.upload === capability;
    const upload = (media: OutboundMedia[]) => uploadAttachments(media, capability,
      typeof window !== "undefined" ? window.location.href : this.currentUrl, stillConnected);
    return { upload, stillConnected };
  }

  async uploadBackground(file: File): Promise<void> {
    const { upload } = this.captureUpload();
    const dataUrl = await new Promise<string>((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => typeof reader.result === "string" ? resolve(reader.result) : reject(new Error("Could not read image"));
      reader.onerror = () => reject(new Error("Could not read image"));
      reader.readAsDataURL(file);
    });
    const [attachment] = await upload([{ data_url: dataUrl, name: file.name }]);
    if (!attachment || !("reference" in attachment)) throw new Error("Could not upload image");
    await this.requestMutation("background.update", { reference: attachment.reference });
  }

  sendAttachments(chatId: string, content: string, media: OutboundMedia[], options?: SendOptions): Promise<void> {
    return this.sendWithReceipt(chatId, content, options, media);
  }

  sendUserShellCommand(chatId: string, content: string, options?: SendOptions): Promise<void> {
    return this.sendWithReceipt(chatId, content, options, "shell");
  }

  private async sendWithReceipt(chatId: string, content: string, options: SendOptions | undefined, input: OutboundMedia[] | "shell") {
    const transfer = input === "shell" ? null : { ...this.captureUpload(), media: input };
    const turnId = options?.turnId ?? crypto.randomUUID();
    if (transfer) {
      this.applyRunEffects(this.runs.transition({
        kind: "submit", chatId, turnId,
        role: options?.startsNewRun === false ? "supplement" : "candidate-owner",
      }));
    }
    try {
      const references = transfer ? await transfer.upload(transfer.media) : undefined;
      if (transfer && !transfer.stillConnected()) throw new Error("Connection changed during attachment send");
      await this.receipts.wait(turnId, () => {
        const sendOptions = transfer ? { ...options, turnId } : { ...options, turnId, userShell: true, startsNewRun: false };
        if (!this.sendMessage(chatId, content, references, sendOptions)) {
          throw new Error(transfer ? "Message exceeds the gateway's WebSocket frame limit; draft retained"
            : "Shell command was not sent; draft retained");
        }
      });
    } catch (error) {
      this.applyRunEffects(this.runs.transition({ kind: "reject", chatId, turnId }));
      this.errors.emitSafely({
        kind: "turn_rejected", chatId, turnId,
        detail: transfer ? "attachment_rejected" : "message_rejected",
        reason: error instanceof Error ? error.message : transfer ? "Attachment send failed" : "Shell command send failed",
      });
      throw error;
    }
  }

  sendMessage(chatId: string, content: string, media?: AttachmentReference[], options?: SendOptions): boolean {
    const slash = content.trimStart().startsWith("/");
    const temporary = this.temporaryChatIds.has(chatId);
    const frame: Outbound = {
      type: "message",
      chat_id: chatId,
      content,
      ...(media && media.length > 0 ? { media } : {}),
      ...(options?.cliApps?.length ? { cli_apps: options.cliApps } : {}),
      ...(options?.mcpPresets?.length ? { mcp_presets: options.mcpPresets } : {}),
      ...(options?.sessionMentions?.length
        ? { session_mentions: options.sessionMentions }
        : {}),
      ...(options?.quotedContext?.trim() ? { quoted_context: options.quotedContext.trim() } : {}),
      ...(options?.intent === "create_automation" ? { intent: options.intent } : {}),
      ...(options?.userShell ? { user_shell: true } : {}),
      ...(!temporary && !options?.userShell && options?.modelOptions
        ? { model_options: options.modelOptions } : {}),
      ...(options?.workspaceScope ? { workspace_scope: options.workspaceScope } : {}),
      ...(options?.turnId ? { turn_id: options.turnId } : {}),
      webui: true,
      ...(slash ? { locale: i18n.resolvedLanguage || resolveInitialLocale() } : {}),
    };
    const role = isSystemCommandTurnId(options?.turnId) ? "system"
      : options?.startsNewRun === false ? "supplement" : "candidate-owner";
    return this.outbox.send(frame, role);
  }

  sendSystemCommand(chatId: string, command: string, { timeoutMs = 5_000, ...options }:
    Pick<SendOptions, "workspaceScope" | "intent"> & { timeoutMs?: number } = {}): Promise<SystemCommandReply> {
    const normalized = command.trim();
    const turnId = `${SYSTEM_COMMAND_TURN_PREFIX}${crypto.randomUUID()}`;
    return new Promise<SystemCommandReply>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.rejectSystemCommand(turnId, "system command timed out");
      }, timeoutMs);
      this.pendingSystemCommands.set(turnId, { chatId, resolve, reject, timer });
      if (!this.sendMessage(chatId, normalized, undefined, { ...options, turnId })) {
        this.rejectSystemCommand(turnId, "Could not send system command");
      }
    });
  }

  setWorkspaceScope(chatId: string, workspaceScope: WorkspaceScopePayload): void {
    if (this.temporaryChatIds.has(chatId)) return;
    this.knownChats.add(chatId);
    this.outbox.setWorkspaceScope(chatId, workspaceScope);
  }

  archiveSessions(keys: string[], archived: boolean): Promise<{ ok: true }> {
    return this.requestMutation("sessions.archive", { keys, archived });
  }

  setSidebarState(state: SidebarStatePayload): Promise<SidebarStatePayload> {
    return this.requestMutation<SidebarStatePayload>("sidebar.update", { state });
  }


  private handleOpen(): void {
    for (const chatId of this.knownChats) {
      this.attach(chatId, { includeStreams: this.transcriptHandlers.has(chatId) });
    }
    this.requests.opened();
    this.outbox.opened();
  }

  private handleMessage(raw: string): void {
    let parsed: InboundEvent;
    try {
      parsed = JSON.parse(raw) as InboundEvent;
      if (decodeNotification(parsed) === null) return;
    } catch {
      if (wsInboundDebugEnabled()) {
        console.warn(
          "[nanobot ws inbound] invalid JSON",
          raw.length > 400 ? `${raw.slice(0, 400)}… (${raw.length} chars)` : raw,
        );
      }
      return;
    }

    if (wsInboundDebugEnabled()) {
      console.log("[nanobot ws inbound]", summarizeInboundWsPayload(parsed));
    }

    if (parsed.event === "tool_activity") {
      this.observeTools(parsed.chat_id, parsed.turn_id ?? null, parsed.tool_events);
      return;
    }

    if (parsed.event === "active_dialogues") {
      if (Array.isArray(parsed.rows) && parsed.rows.every(validDialogueRow)) {
        this.activeDialogues.emit(parsed.rows);
      }
      return;
    }

    if (parsed.event === "webui_response" || parsed.event === "transcription_result" || parsed.event === "transcription_error") {
      this.requests.reply(parsed);
      return;
    }

    if (parsed.event === "history_invalidated") {
      const chatId = parsed.chat_id;
      const key = this.sessionKeyForChat(chatId);
      if (key) {
        this.threadCache.delete(key);
        this.subagentTasks.invalidate(key);
      }
      this.clearChatHistory(chatId);
      this.outbox.discard(chatId);
      this.applyRunEffects(this.runs.transition({ kind: "forget", chatId }));
      this.dispatch(chatId, parsed);
      this.sessionUpdate.emit(chatId, "history_invalidated", undefined);
      return;
    }
    if (parsed.event === "error" && parsed.request_id !== undefined) {
      const detail = [parsed.detail, parsed.reason].filter(Boolean).join(":") || "server error";
      if (this.requests.chatError(parsed.request_id, detail) && parsed.detail === "workspace_scope_rejected") {
        this.errors.emitSafely({ kind: "workspace_scope_rejected", reason: parsed.reason });
      }
      return;
    }

    this.receipts.event(parsed);
    const turnId = "turn_id" in parsed && typeof parsed.turn_id === "string"
      ? parsed.turn_id
      : null;
    const correlatedChatId = "chat_id" in parsed ? parsed.chat_id : undefined;
    const observation = runObservation(parsed, turnId);
    if (observation) {
      const result = this.runs.observe(observation);
      this.applyRunEffects(result.effects);
      if (result.forward === "drop") return;
      if (
        result.forward === "without-owner"
        && (parsed.event === "message_accepted" || parsed.event === "user_message")
      ) {
        parsed = { ...parsed, active_turn_id: undefined, started_at: undefined, starts_turn: false };
      }
    }
    if (isSystemCommandTurnId(turnId)) {
      if (parsed.event === "error") {
        this.rejectSystemCommand(
          turnId,
          [parsed.detail, parsed.reason].filter(Boolean).join(":") || "server error",
        );
      } else if (parsed.event === "message" || parsed.event === "turn_end") {
        this.takeSystemCommand(turnId)?.resolve(parsed.event === "message" ? parsed : undefined);
      }
      return;
    }

    switch (parsed.event) {
      case "message_accepted":
        return this.dispatch(parsed.chat_id, parsed);
      case "ready":
        this.upload = uploadCapability(parsed.upload);
        this.readyChatId = parsed.chat_id;
        this.knownChats.add(parsed.chat_id);
        return this.ready.emitSafely();
      case "pairing_changed":
        return this.pairingChange.emitSafely();
      case "runtime_model_updated":
        return this.runtimeModel.emit(parsed.model_name || null, parsed.model_preset ?? null);
      case "sessions_changed":
        return this.sessionsChanged.emit();
      case "session_updated":
        return this.sessionUpdate.emit(parsed.chat_id, parsed.scope, parsed.workspace_scope);
      case "sidebar_state_updated":
        return this.sidebarUpdate.emit(parsed.state);
      case "error": {
        const { detail, reason, chat_id: chatId, turn_id } = parsed;
        if (detail === "workspace_scope_rejected") {
          this.errors.emitSafely({ kind: detail, reason, chatId, turnId: turn_id });
        } else if (correlatedChatId && turnId) {
          this.errors.emitSafely({ kind: "turn_rejected", detail, reason, chatId: correlatedChatId, turnId });
        }
        break;
      }
    }

    if (parsed.event === "attached") {
      const known = this.knownChats.has(parsed.chat_id) || this.temporaryChatIds.has(parsed.chat_id);
      const matches = this.requests.attached(parsed.request_id, parsed.chat_id);
      if (!matches && parsed.request_id !== undefined && !known) {
        if (parsed.temporary) this.rawSend({ type: "discard_temporary_chat", chat_id: parsed.chat_id });
        return;
      }
      if (parsed.temporary === true) {
        this.temporaryChatIds.add(parsed.chat_id);
      } else {
        this.knownChats.add(parsed.chat_id);
      }
      const live = parsed.live_turn_ids;
      if (Array.isArray(live) && live.every((id) => typeof id === "string" && id.length > 0)) {
        this.applyRunEffects(this.runs.transition({ kind: "reattach", chatId: parsed.chat_id, liveTurnIds: live }));
      }
      this.dispatch(parsed.chat_id, parsed);
      return;
    }

    if (correlatedChatId) {
      if (parsed.event === "goal_status" && parsed.status === "running" && parsed.tool_events?.length) {
        this.observeTools(correlatedChatId, turnId, parsed.tool_events, { hydrate: true });
      } else if (parsed.event === "message" && parsed.tool_events?.length) {
        this.observeTools(correlatedChatId, turnId, parsed.tool_events);
      }
      if (parsed.event === "user_message" && !parsed.provenance?.session_message) {
        const promptTurnId = parsed.active_turn_id ?? parsed.turn_id;
        if (promptTurnId && !isSystemCommandTurnId(promptTurnId) && parsed.text.trim()) {
          this.recordTurnPrompt(correlatedChatId, promptTurnId, parsed.text);
        }
      }
      if ((parsed.event === "turn_end" || parsed.event === "recovery_state")
        && (this.knownChats.has(correlatedChatId) || this.temporaryChatIds.has(correlatedChatId))) {
        const channelSession = isChannelChatAlias(correlatedChatId);
        const sessionKey = channelSession ? this.sessionKeyForChat(correlatedChatId) : null;
        if (!channelSession || sessionKey) {
          for (const handler of this.taskNotices) {
            try { handler({ event: parsed, temporary: this.temporaryChatIds.has(correlatedChatId), ...(sessionKey ? { sessionKey } : {}) }); }
            catch { /* The notification owner reports its own delivery failure. */ }
          }
        }
      }
      this.dispatch(correlatedChatId, parsed);
      if (parsed.event === "turn_end" && parsed.turn_id) this.clearTurn(correlatedChatId, parsed.turn_id);
    }
  }

  private dispatch(chatId: string, ev: InboundEvent): void {
    const transcript = this.transcriptHandlers.get(chatId);
    if (transcript) {
      transcript.handler(ev);
    } else {
      const pending = this.pendingInboundByChat.ensure(chatId);
      pending.push(ev);
      const maxPending = this.temporaryChatIds.has(chatId)
        ? NanobotClient.PENDING_TEMP_INBOUND_MAX
        : NanobotClient.PENDING_INBOUND_MAX;
      const over = pending.length - maxPending;
      if (over > 0) pending.splice(0, over);
    }
    for (const handler of this.chatHandlers.get(chatId) ?? []) handler(ev);
  }

  private handleClose(willReconnect: boolean, code?: number): void {
    this.upload = null;
    if (this.runningTools.size) {
      this.runningTools.clear();
      this.toolChanges.emit();
    }
    this.receipts.close();
    for (const chatId of [...this.temporaryChatIds]) this.forgetTemporaryChat(chatId);
    this.taintPendingDisconnectedStreams();
    this.requests.disconnected(willReconnect);
    for (const id of this.pendingSystemCommands.keys()) this.rejectSystemCommand(id, "socket closed");
    this.outbox.disconnected(code);
  }

  private takeSystemCommand(turnId: string) {
    const pending = this.pendingSystemCommands.get(turnId);
    if (!pending) return;
    clearTimeout(pending.timer);
    this.pendingSystemCommands.delete(turnId);
    this.outbox.discard(pending.chatId, turnId);
    return pending;
  }

  private rejectSystemCommand(turnId: string, detail: string): void {
    this.takeSystemCommand(turnId)?.reject(new Error(detail));
  }

  private taintPendingDisconnectedStreams(): void {
    for (const [chatId, pending] of this.pendingInboundByChat) {
      let tainted = this.disconnectedStreamsByChat.get(chatId);
      for (const ev of pending) {
        if (ev.event !== "delta") continue;
        const key = replyStreamKey(ev.turn_id, ev.stream_id);
        if (key) {
          tainted ??= this.disconnectedStreamsByChat.ensure(chatId);
          tainted.add(key);
        }
      }
    }
  }

  private recordTurnPrompt(chatId: string, turnId: string, text: string): void {
    const prompts = this.turnPromptsByChat.ensure(chatId);
    prompts.delete(turnId);
    prompts.set(turnId, text);
    while (prompts.size > NanobotClient.TURN_PROMPTS_MAX) {
      const oldest = prompts.keys().next().value;
      if (oldest === undefined) break;
      prompts.delete(oldest);
    }
  }

  private clearTurn(chatId: string, turnId: string): void {
    const tainted = this.disconnectedStreamsByChat.get(chatId);
    if (tainted) {
      const prefix = `${turnId}\0`;
      for (const key of tainted) if (key.startsWith(prefix)) tainted.delete(key);
      if (!tainted.size) this.disconnectedStreamsByChat.delete(chatId);
    }
    const prompts = this.turnPromptsByChat.get(chatId);
    prompts?.delete(turnId);
    if (prompts?.size === 0) this.turnPromptsByChat.delete(chatId);
  }

  private clearChatHistory(chatId: string): void {
    this.pendingInboundByChat.delete(chatId);
    this.disconnectedStreamsByChat.delete(chatId);
    this.turnPromptsByChat.delete(chatId);
  }

  private forgetTemporaryChat(chatId: string): void {
    this.temporaryChatIds.delete(chatId);
    this.knownChats.delete(chatId);
    this.chatHandlers.delete(chatId);
    this.transcriptHandlers.delete(chatId);
    this.clearChatHistory(chatId);
    const effects = this.runs.transition({ kind: "forget", chatId });
    this.outbox.discard(chatId);
    this.applyRunEffects(effects);
  }

  private rawSend(frame: Outbound): void {
    if (this.connection.send(JSON.stringify(frame))) this.outbox.otherWritten();
  }
}
