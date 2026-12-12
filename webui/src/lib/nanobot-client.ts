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
  OutboundCliAppMention,
  OutboundMcpPresetMention,
  OutboundMedia,
  SessionMention,
  SessionModelOptions,
  SidebarStatePayload,
  GoalStateWsPayload,
  WorkspaceScopePayload,
} from "./types";
import { webuiThreadCache } from "./webui-thread-cache";
import { pendingTurnReply, replyStreamKey } from "./received-turn-reply";
import { createHostWebSocket } from "./runtime";
import { isChannelChatAlias } from "./session-identity";
import { ClientRunLedger } from "./client-run-ledger";
import type { CanonicalRunSnapshot, RunEffect, RunObservation, RunState } from "./client-run-ledger";

export type { CanonicalRunSnapshot, RunState } from "./client-run-ledger";

/** WebSocket readyState constants, referenced by value to stay portable
 * across runtimes that don't expose a global ``WebSocket`` (tests, SSR). */
const WS_OPEN = 1;
const WS_CLOSING = 2;
const HOST_SOCKET_URL_PREFIX = "nanobot-host://";

function createDefaultSocket(url: string): WebSocket {
  if (url.startsWith(HOST_SOCKET_URL_PREFIX)) {
    return createHostWebSocket(url);
  }
  return new WebSocket(url);
}

const WS_DEBUG_CACHE_TTL_MS = 1_000;
let wsDebugCache: { checkedAt: number; enabled: boolean } | null = null;

/** Inbound WebSocket ``console.log`` / parse-failure ``console.warn``.
 *
 * - **Dev** (non-production bundle): **on by default** — messages appear at default log level.
 * - **Production**: off unless ``localStorage.setItem('nanobot_debug_ws','1')`` (or ``true``).
 * - **Silence anywhere**: ``localStorage.setItem('nanobot_debug_ws','0')`` (or ``false`` / ``off``).
 * Values are cached briefly so toggling takes effect without reload while avoiding
 * synchronous ``localStorage`` reads on every streamed delta frame.
 */
function wsInboundDebugEnabled(): boolean {
  if (typeof globalThis === "undefined") return false;
  if (import.meta.env.MODE === "test") return false;
  const now = Date.now();
  if (wsDebugCache && now - wsDebugCache.checkedAt < WS_DEBUG_CACHE_TTL_MS) {
    return wsDebugCache.enabled;
  }
  let enabled: boolean;
  try {
    const ls = (globalThis as unknown as { localStorage?: Storage }).localStorage;
    const raw = ls?.getItem("nanobot_debug_ws")?.trim().toLowerCase() ?? "";
    if (raw === "0" || raw === "false" || raw === "off" || raw === "no") {
      enabled = false;
    } else if (raw === "1" || raw === "true" || raw === "on" || raw === "yes") {
      enabled = true;
    } else {
      enabled = !import.meta.env.PROD;
    }
  } catch {
    enabled = !import.meta.env.PROD;
  }
  wsDebugCache = { checkedAt: now, enabled };
  return enabled;
}

function summarizeInboundWsPayload(ev: InboundEvent): unknown {
  const kind = (ev as { event?: string }).event;
  if (kind === "ready") return { ...ev, upload: "[redacted]" };
  if (kind !== "delta" && kind !== "reasoning_delta") return ev;
  const row = { ...(ev as object) } as Record<string, unknown>;
  const text = typeof row.text === "string" ? row.text : "";
  const max = 240;
  if (text.length > max) {
    row.text = `${text.slice(0, max)}… (${text.length} chars)`;
  }
  return row;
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
export interface TaskNotice {
  event: Extract<InboundEvent, { event: "turn_end" | "recovery_state" }>;
  temporary: boolean;
  sessionKey?: string;
}
type StatusHandler = (status: ConnectionStatus) => void;
type RunCompletionHandler = (chatId: string) => void;
type RuntimeModelHandler = (modelName: string | null, modelPreset?: string | null) => void;
type SessionUpdateScope = "metadata" | "thread" | string;
type SessionUpdateHandler = (
  chatId: string,
  scope?: SessionUpdateScope,
  workspaceScope?: WorkspaceScopePayload,
) => void;
type SidebarStateUpdateHandler = (state: SidebarStatePayload) => void;
type PairingChangeHandler = () => void;
type RunStatusHandler = (chatId: string, state: RunState) => void;

/** Structured errors surfaced to the UI.
 *
 * Most entries are transport-level or protocol-level faults. Runtime and
 * workspace failures are promoted here when they must remain visible outside
 * the message stream.
 */
export type StreamError =
  /** Server rejected the inbound frame as too large (WS close code 1009).
   * This is the transport fallback after text and attachment policies have
   * already been checked independently. */
  | { kind: "message_too_big"; chatId?: string; turnId?: string }
  | {
      kind: "workspace_scope_rejected";
      reason?: string;
      chatId?: string;
      turnId?: string;
    }
  | {
      kind: "turn_rejected";
      detail?: string;
      reason?: string;
      chatId: string;
      turnId: string;
    }
  | {
      kind: "model_request_failed";
      chatId: string;
      turnId?: string;
      errorKind?: string;
      attempts?: number;
    };

type ErrorHandler = (error: StreamError) => void;

interface PendingRequest<T> {
  resolve: (value: T) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

interface PendingWebUIRequest extends PendingRequest<unknown> {
  replayFrame?: string;
}

class WebUIMutationError extends Error {
  status: number;

  constructor(status: number, message: string) {
    super(message);
    this.status = status;
    this.name = "WebUIMutationError";
  }
}

export class ChatCreationCancelledError extends Error {
  constructor(message = "chat creation cancelled") {
    super(message);
    this.name = "ChatCreationCancelledError";
  }
}

type ChatRequestFrame = Extract<Outbound, { type: "new_chat" | "new_temporary_chat" | "fork_chat" }>;

interface PendingChatRequest extends PendingRequest<string> {
  frame: ChatRequestFrame & { request_id: string };
  phase: "queued" | "sent";
}

const SYSTEM_COMMAND_TURN_PREFIX = "webui-system:";
const TURN_REJECTION_DETAILS = new Set([
  "access_denied",
  "attachment_rejected",
  "message_rejected",
  "missing content",
  "workspace_scope_rejected",
]);

export function isSystemCommandTurnId(value: string | null | undefined): value is string {
  return typeof value === "string" && value.startsWith(SYSTEM_COMMAND_TURN_PREFIX);
}

export interface NanobotClientOptions {
  url: string;
  reconnect?: boolean;
  /** Maximum UTF-8 bytes accepted for one websocket message. */
  maxFrameBytes?: number;
  /** Refresh authentication; discard side effects when the connection's signal aborts. */
  onReauth?: (signal: AbortSignal) => Promise<string | null>;
  socketFactory?: (url: string) => WebSocket;
  maxBackoffMs?: number;
}

function runObservation(event: InboundEvent): RunObservation | null {
  if (!("chat_id" in event) || !event.chat_id) return null;
  const turnId = "turn_id" in event && typeof event.turn_id === "string" ? event.turn_id : null;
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
    case "turn_end":
      return { ...base, kind: "completed" };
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
      // Supersession resolves the old recovery, not the new user turn that caused it.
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

/**
 * Singleton WebSocket client that multiplexes chat streams.
 *
 * One socket carries many chat_ids: the server tags every outbound event with
 * ``chat_id``, and this class fans those events out to handlers registered
 * per chat. Reconnects are transparent and re-attach every known chat_id.
 */
export class NanobotClient {
  private socket: WebSocket | null = null;
  private upload: UploadCapability | null = null;
  private receipts = new DeliveryReceipts();
  private statusHandlers = new Set<StatusHandler>();
  private runtimeModelHandlers = new Set<RuntimeModelHandler>();
  private sessionsChangedHandlers = new Set<() => void>();
  private sessionUpdateHandlers = new Set<SessionUpdateHandler>();
  private sidebarStateUpdateHandlers = new Set<SidebarStateUpdateHandler>();
  private activeDialogueHandlers = new Set<(rows: ActiveDialogueRow[]) => void>();
  private runStatusHandlers = new Set<RunStatusHandler>();
  private runCompletionHandlers = new Set<RunCompletionHandler>();
  private errorHandlers = new Set<ErrorHandler>();
  private taskNoticeHandlers = new Set<(notice: TaskNotice) => void>();
  private pairingChangeHandlers = new Set<PairingChangeHandler>();
  private readyHandlers = new Set<() => void>();
  private chatHandlers = new Map<string, Set<EventHandler>>();
  private transcriptHandlers = new Map<string, {
    handler: EventHandler;
    readReply?: (turnId: string, disconnectedStreams?: ReadonlySet<string>) => string | undefined;
    readPrompt?: (turnId: string) => string | undefined;
  }>();
  /** Inbound frames received while the transcript owner is absent, regardless of observers. */
  private pendingInboundByChat = new Map<string, InboundEvent[]>();
  /** Unmounted streams that saw a transport disconnect before completion and may have missed middle deltas. */
  private disconnectedStreamsByChat = new Map<string, Set<string>>();
  /** Latest user prompt per active turn for optional notification titles across mounted/unmounted chats. */
  private turnPromptsByChat = new Map<string, Map<string, string>>();
  private static readonly TURN_PROMPTS_MAX = 32;
  private static readonly PENDING_INBOUND_MAX = 2000;
  private static readonly PENDING_TEMP_INBOUND_MAX = 20_000;
  private knownChats = new Set<string>();
  /** Temporary chats are connection-owned and intentionally not reattached. */
  private temporaryChatIds = new Set<string>();
  private sessionKeysByAlias = new Map<string, string>();
  private readonly runs = new ClientRunLedger();
  /** Last tracked application frame written, for conservative transport-error attribution. */
  private lastSocketMessageSend: { chatId: string; turnId: string } | null = null;
  private goalStateByChatId = new Map<string, GoalStateWsPayload>();
  private pendingChatRequest: PendingChatRequest | null = null;
  private pendingTranscriptions = new Map<string, PendingRequest<string>>();
  private pendingSystemCommands = new Map<string, PendingRequest<SystemCommandReply>>();
  private pendingWebUIRequests = new Map<string, PendingWebUIRequest>();
  private sendQueue: Outbound[] = [];
  private reconnectAttempts = 0;
  private reconnectController: AbortController | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly shouldReconnect: boolean;
  private readonly maxBackoffMs: number;
  private maxFrameBytes: number | undefined;
  private socketFactory: (url: string) => WebSocket;
  private currentUrl: string;
  private status_: ConnectionStatus = "idle";
  private readyChatId: string | null = null;
  // Set by ``close()`` so the onclose handler knows the drop was intentional
  // and must not schedule a reconnect or flip status back to "reconnecting".
  private intentionallyClosed = false;

  constructor(private options: NanobotClientOptions) {
    this.shouldReconnect = options.reconnect ?? true;
    this.maxBackoffMs = options.maxBackoffMs ?? 15_000;
    this.maxFrameBytes = this.normalizeMaxFrameBytes(options.maxFrameBytes);
    this.socketFactory = options.socketFactory ?? createDefaultSocket;
    this.currentUrl = options.url;
  }

  get status(): ConnectionStatus {
    return this.status_;
  }

  get defaultChatId(): string | null {
    return this.readyChatId;
  }

  /** Channel aliases are scoped to this client's session list, never decoded. */
  setChannelSessions(sessions: readonly ChatSummary[]): void {
    this.sessionKeysByAlias = new Map(sessions
      .filter(({ kind }) => kind === "channel")
      .map(({ chatId, key }) => [chatId, key]));
  }

  sessionKeyForChat(chatId: string): string | null {
    return isChannelChatAlias(chatId) ? this.sessionKeysByAlias.get(chatId) ?? null : `websocket:${chatId}`;
  }

  /** Stable browser preference namespace without authentication or query parameters. */
  get preferenceScope(): string {
    const url = new URL(this.currentUrl, window.location.href);
    return `${url.protocol}//${url.host}${url.pathname}`;
  }

  /** Set the URL and optional socket factory for the next connection. */
  updateUrl(url: string, socketFactory?: (url: string) => WebSocket): void {
    this.currentUrl = url;
    if (socketFactory) {
      this.socketFactory = socketFactory;
    }
  }

  onStatus(handler: StatusHandler): Unsubscribe {
    this.statusHandlers.add(handler);
    handler(this.status_);
    return () => {
      this.statusHandlers.delete(handler);
    };
  }

  onRuntimeModelUpdate(handler: RuntimeModelHandler): Unsubscribe {
    this.runtimeModelHandlers.add(handler);
    return () => {
      this.runtimeModelHandlers.delete(handler);
    };
  }

  onSessionsChanged(handler: () => void): Unsubscribe {
    this.sessionsChangedHandlers.add(handler);
    return () => { this.sessionsChangedHandlers.delete(handler); };
  }

  onSessionUpdate(handler: SessionUpdateHandler): Unsubscribe {
    this.sessionUpdateHandlers.add(handler);
    return () => {
      this.sessionUpdateHandlers.delete(handler);
    };
  }

  onPairingChange(handler: PairingChangeHandler): Unsubscribe {
    this.pairingChangeHandlers.add(handler);
    return () => { this.pairingChangeHandlers.delete(handler); };
  }

  onReady(handler: () => void): Unsubscribe {
    this.readyHandlers.add(handler);
    return () => { this.readyHandlers.delete(handler); };
  }

  onActiveDialogues(handler: (rows: ActiveDialogueRow[]) => void): Unsubscribe {
    this.activeDialogueHandlers.add(handler);
    return () => { this.activeDialogueHandlers.delete(handler); };
  }

  requestActiveDialogues(): void {
    if (this.status_ === "open") this.rawSend({ type: "get_active_dialogues" });
  }

  updateActiveDialogue(key: string, intent: ActiveDialogueIntent): void {
    if (this.status_ !== "open" || (key.startsWith("websocket:") && this.temporaryChatIds.has(key.slice(10)))) return;
    this.rawSend({ type: "update_active_dialogue", key, ...intent });
  }

  onSidebarStateUpdate(handler: SidebarStateUpdateHandler): Unsubscribe {
    this.sidebarStateUpdateHandlers.add(handler);
    return () => {
      this.sidebarStateUpdateHandlers.delete(handler);
    };
  }

  onRunStatus(handler: RunStatusHandler): Unsubscribe {
    this.runStatusHandlers.add(handler);
    for (const { chatId, state } of this.runs.states()) {
      handler(chatId, state);
    }
    return () => {
      this.runStatusHandlers.delete(handler);
    };
  }

  /** Temporary chats expire on disconnect; a channel alias can be reassigned. */
  canOpenTaskNotification(chatId: string, temporary: boolean, sessionKey?: string): boolean {
    if (this.status_ !== "open") return false;
    if (temporary) return this.temporaryChatIds.has(chatId);
    return this.knownChats.has(chatId) && this.sessionKeyForChat(chatId) === (sessionKey ?? `websocket:${chatId}`);
  }

  /** Live lifecycle events, independent of mounted chats. Never replays history. */
  onTaskNotice(handler: (notice: TaskNotice) => void): Unsubscribe {
    this.taskNoticeHandlers.add(handler);
    return () => { this.taskNoticeHandlers.delete(handler); };
  }

  onError(handler: ErrorHandler): Unsubscribe {
    this.errorHandlers.add(handler);
    return () => {
      this.errorHandlers.delete(handler);
    };
  }

  getRunState(chatId: string): RunState {
    return this.runs.view(chatId);
  }

  /** Restore pending history only within its original lifecycle generation. */
  restorePendingRun(chatId: string, generation: number, turnId: string | null): void {
    this.applyRunEffects(this.runs.transition({ kind: "restore-pending", chatId, generation, turnId }));
  }

  /** Canonical lifecycle turn currently owning the run, retained after completion. */
  getRunTurnId(chatId: string): string | null {
    return this.runs.view(chatId).latestTurnId;
  }

  isRunCompleted(chatId: string, turnId: string): boolean {
    return this.runs.isCompleted({ chatId, turnId });
  }

  /** End the local optimistic run without confirming gateway cancellation. */
  finishRunLocally(chatId: string): void {
    this.applyRunEffects(this.runs.transition({ kind: "local-stop", chatId }));
  }

  updateMaxFrameBytes(maxFrameBytes?: number): void {
    this.maxFrameBytes = this.normalizeMaxFrameBytes(maxFrameBytes);
  }

  getRunGeneration(chatId: string): number {
    return this.runs.view(chatId).generation;
  }

  hasUnsettledRun(chatId: string): boolean {
    return this.runs.view(chatId).unsettled;
  }

  onRunCompletion(handler: RunCompletionHandler): Unsubscribe {
    this.runCompletionHandlers.add(handler);
    return () => this.runCompletionHandlers.delete(handler);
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

  /** Pure preflight; it neither settles runs nor prunes queued frames. */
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

  /** Preserve explicit completion fences even when a newer run prevents adoption. */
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

  /** Settle explicit completions without claiming coverage of live content. */
  settleCompletedRunLifecycle(chatId: string, completedTurnIds: readonly string[]): void {
    this.applyRunEffects(this.runs.transition({ kind: "settle-completed-lifecycle", chatId, completedTurnIds }));
  }

  /** Whether a mounted transcript owns delivery for this chat. */
  hasTranscript(chatId: string): boolean {
    return this.transcriptHandlers.has(chatId);
  }

  /** Last ``goal_state`` payload for *chatId*, if any frame has arrived this connection. */
  getGoalState(chatId: string): GoalStateWsPayload | undefined {
    return this.goalStateByChatId.get(chatId);
  }

  private legacyRejectionTarget(ev: Extract<InboundEvent, { event: "error" }>): {
    chatId: string;
    turnId: string;
  } | null {
    if (!ev.detail || !TURN_REJECTION_DETAILS.has(ev.detail)) return null;
    if (
      ev.detail === "workspace_scope_rejected"
      && ev.chat_id === undefined
      && this.pendingChatRequest
    ) return null;
    return this.runs.soleSentTurn(this.lastSocketMessageSend, ev.chat_id);
  }

  private applyRunEffects(effects: readonly RunEffect[]): void {
    for (const effect of effects) {
      switch (effect.kind) {
        case "run-status":
          this.emitRunStatus(effect.chatId, effect.state);
          break;
        case "completion":
          for (const handler of this.runCompletionHandlers) handler(effect.chatId);
          break;
        case "discard-send":
          this.sendQueue = this.sendQueue.filter((frame) => !(
            frame.type === "message"
            && frame.chat_id === effect.chatId
            && frame.turn_id === effect.turnId
          ));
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
            for (const turnId of turnIds) {
              this.clearDisconnectedStreams(effect.chatId, turnId);
              this.clearTurnPrompt(effect.chatId, turnId);
            }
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

  private recordGoalStateSnapshot(chatId: string, ev: InboundEvent): void {
    if (ev.event === "goal_state") {
      this.goalStateByChatId.set(chatId, ev.goal_state);
      return;
    }
    if (ev.event === "turn_end" && ev.goal_state != null && typeof ev.goal_state === "object") {
      this.goalStateByChatId.set(chatId, ev.goal_state);
    }
  }

  /** Observe live chat events without consuming transcript replay. Auto-attaches. */
  onChat(chatId: string, handler: EventHandler): Unsubscribe {
    let handlers = this.chatHandlers.get(chatId);
    if (!handlers) {
      handlers = new Set();
      this.chatHandlers.set(chatId, handlers);
    }
    handlers.add(handler);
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

  /** Own transcript delivery: consume the pending tail once, then receive live events. */
  onTranscript(
    chatId: string,
    handler: EventHandler,
    readReply?: (turnId: string, disconnectedStreams?: ReadonlySet<string>) => string | undefined,
    readPrompt?: (turnId: string) => string | undefined,
  ): Unsubscribe {
    if (this.transcriptHandlers.has(chatId)) {
      throw new Error(`Transcript already subscribed: ${chatId}`);
    }
    const subscription = { handler, readReply, readPrompt };
    this.transcriptHandlers.set(chatId, subscription);
    const pending = this.pendingInboundByChat.get(chatId);
    this.pendingInboundByChat.delete(chatId);
    for (const event of pending ?? []) handler(event);
    this.attach(chatId);
    return () => {
      if (this.transcriptHandlers.get(chatId) === subscription) {
        this.transcriptHandlers.delete(chatId);
      }
    };
  }

  connect(): void {
    if (this.socket && this.socket.readyState < WS_CLOSING) return;
    this.cancelReconnect();
    this.intentionallyClosed = false;
    this.setStatus("connecting");
    const sock = this.socketFactory(this.currentUrl);
    this.socket = sock;
    sock.onopen = () => { if (this.socket === sock) this.handleOpen(); };
    sock.onmessage = (ev) => { if (this.socket === sock) this.handleMessage(ev); };
    sock.onerror = () => { if (this.socket === sock) this.setStatus("error"); };
    sock.onclose = (ev) => { if (this.socket === sock) this.handleClose(ev); };
  }

  close(): void {
    this.intentionallyClosed = true;
    const sock = this.socket;
    // Settle connection-owned work now, not in a possibly delayed close callback.
    this.handleClose();
    try {
      sock?.close();
    } catch {
      // Local cleanup has already completed.
    }
  }

  /** Immediately attempt reconnection, bypassing any pending backoff delay. */
  reconnectNow(): void {
    if (this.intentionallyClosed) return;
    if (this.socket?.readyState === WS_OPEN) return;
    this.cancelReconnect();
    this.reconnectAttempts = 0;
    if (this.socket) {
      const sock = this.socket;
      this.socket = null;
      try {
        sock.close();
      } catch {
        // Ignore errors from closing a stale connecting socket.
      }
    }
    if (!this.options.onReauth) {
      this.connect();
      return;
    }
    const controller = new AbortController();
    this.reconnectController = controller;
    this.setStatus("connecting");
    void (async () => {
      let refreshed: string | null = null;
      try {
        refreshed = await this.options.onReauth!(controller.signal);
      } catch {
        // fall through to retry with current URL
      }
      if (controller.signal.aborted || this.intentionallyClosed) return;
      if (refreshed) this.currentUrl = refreshed;
      this.connect();
    })();
  }

  /** Cancel an in-flight new_chat / fork_chat request so the composer is not wedged. */
  cancelPendingChat(): boolean {
    const pending = this.pendingChatRequest;
    if (!pending) return false;
    this.pendingChatRequest = null;
    clearTimeout(pending.timer);
    pending.reject(new ChatCreationCancelledError());
    return true;
  }

  discardTemporaryChat(chatId: string): void {
    if (!this.temporaryChatIds.has(chatId)) return;
    if (this.socket?.readyState === WS_OPEN) {
      this.rawSend({ type: "discard_temporary_chat", chat_id: chatId });
    }
    this.forgetTemporaryChat(chatId);
  }

  /** Ask the server to provision a new chat_id; resolves with the assigned id. */
  newChat(timeoutMs: number = 5_000, workspaceScope?: WorkspaceScopePayload | null): Promise<string> {
    return this.requestChat({
      type: "new_chat",
      ...(workspaceScope ? { workspace_scope: workspaceScope } : {}),
    }, timeoutMs, "newChat");
  }

  /** Ask the WebUI gateway to create a connection-owned non-persistent chat. */
  newTemporaryChat(timeoutMs: number = 5_000): Promise<string> {
    return this.requestChat({ type: "new_temporary_chat" }, timeoutMs, "newTemporaryChat");
  }

  private requestChat(frame: ChatRequestFrame, timeoutMs: number, name: string): Promise<string> {
    if (this.intentionallyClosed) return Promise.reject(new Error("socket closed"));
    if (this.pendingChatRequest) return Promise.reject(new Error("newChat already in flight"));
    return new Promise<string>((resolve, reject) => {
      const pending: PendingChatRequest = {
        frame: { ...frame, request_id: crypto.randomUUID() },
        phase: "queued", resolve, reject,
        timer: setTimeout(() => {
          const sent = pending.phase === "sent";
          this.pendingChatRequest = null;
          reject(new Error(`${name} timed out${sent ? "; creation outcome is unknown" : " before sending"}`));
        }, timeoutMs),
      };
      this.pendingChatRequest = pending;
      this.sendPendingChat();
    });
  }

  private sendPendingChat(): void {
    const pending = this.pendingChatRequest;
    if (!pending || pending.phase !== "queued" || this.socket?.readyState !== WS_OPEN) return;
    try {
      this.socket.send(JSON.stringify(pending.frame));
      pending.phase = "sent";
      this.lastSocketMessageSend = null;
    } catch {
      this.rejectPendingChat("Could not send chat request");
    }
  }

  private rejectPendingChat(detail: string): void {
    const pending = this.pendingChatRequest;
    if (!pending) return;
    this.pendingChatRequest = null;
    clearTimeout(pending.timer);
    pending.reject(new Error(detail));
  }

  transcribeAudio(
    dataUrl: string,
    options?: { durationMs?: number; timeoutMs?: number },
  ): Promise<string> {
    const requestId = crypto.randomUUID();
    const timeoutMs = options?.timeoutMs ?? 120_000;
    return new Promise<string>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingTranscriptions.delete(requestId);
        reject(new Error("transcription timed out"));
      }, timeoutMs);
      this.pendingTranscriptions.set(requestId, { resolve, reject, timer });
      this.queueSend({
        type: "transcribe_audio",
        request_id: requestId,
        data_url: dataUrl,
        ...(options?.durationMs !== undefined ? { duration_ms: options.durationMs } : {}),
      });
    });
  }

  /**
   * Send one WebUI mutation over the authenticated socket. Pending requests are
   * replayed with the same request_id after reconnect so the gateway can join or
   * replay the original operation, except gateway.stop: confirmation applies to
   * this connection only. A client-side timeout still ends all retries.
   */
  requestMutation<T>(
    action: string,
    payload: Record<string, unknown> = {},
    timeoutMs: number = 20_000,
  ): Promise<T> {
    const socket = this.socket;
    if (!socket || socket.readyState !== WS_OPEN) {
      return Promise.reject(
        new WebUIMutationError(503, "WebUI connection is not open"),
      );
    }
    const requestId = crypto.randomUUID();
    const frame: Outbound = {
      type: "webui_request",
      request_id: requestId,
      action,
      payload,
    };
    if (!this.frameFitsTransport(frame)) {
      return Promise.reject(
        new WebUIMutationError(413, "WebUI mutation payload is too large"),
      );
    }

    return new Promise<T>((resolve, reject) => {
      let serializedFrame: string;
      try {
        serializedFrame = JSON.stringify(frame);
      } catch {
        reject(new WebUIMutationError(503, "Could not encode WebUI request"));
        return;
      }
      const timer = setTimeout(() => {
        this.pendingWebUIRequests.delete(requestId);
        reject(
          new WebUIMutationError(
            504,
            `WebUI request timed out after ${timeoutMs}ms`,
          ),
        );
      }, timeoutMs);
      this.pendingWebUIRequests.set(requestId, {
        resolve: (value) => resolve(value as T),
        reject,
        timer,
        replayFrame: action === "gateway.stop" ? undefined : serializedFrame,
      });
      try {
        socket.send(serializedFrame);
      } catch {
        clearTimeout(timer);
        this.pendingWebUIRequests.delete(requestId);
        reject(new WebUIMutationError(503, "Could not send WebUI request"));
      }
    });
  }

  /** Ask the server to create a non-destructive fork before a user-message index. */
  forkChat(
    sourceChatId: string,
    beforeUserIndex: number,
    title?: string,
    timeoutMs: number = 5_000,
  ): Promise<string> {
    return this.requestChat({
      type: "fork_chat",
      source_chat_id: sourceChatId,
      before_user_index: beforeUserIndex,
      ...(title?.trim() ? { title: title.trim() } : {}),
    }, timeoutMs, "forkChat");
  }

  attach(chatId: string): void {
    if (this.temporaryChatIds.has(chatId)) return;
    this.knownChats.add(chatId);
    if (this.socket?.readyState === WS_OPEN) {
      this.queueSend({ type: "attach", chat_id: chatId });
    }
  }

  async uploadBackground(file: File): Promise<void> {
    const socket = this.socket;
    const capability = this.upload;
    const stillConnected = () => this.socket === socket
      && socket?.readyState === WS_OPEN && this.upload === capability;
    const dataUrl = await new Promise<string>((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => typeof reader.result === "string" ? resolve(reader.result) : reject(new Error("Could not read image"));
      reader.onerror = () => reject(new Error("Could not read image"));
      reader.readAsDataURL(file);
    });
    const [attachment] = await uploadAttachments([{ data_url: dataUrl, name: file.name }], capability,
      typeof window !== "undefined" ? window.location.href : this.currentUrl, stillConnected);
    if (!attachment || !("reference" in attachment)) throw new Error("Could not upload image");
    await this.requestMutation("background.update", { reference: attachment.reference });
  }

  async sendAttachments(
    chatId: string, content: string, media: OutboundMedia[],
    options?: Parameters<NanobotClient["sendMessage"]>[3],
  ): Promise<void> {
    const socket = this.socket;
    const capability = this.upload;
    const turnId = options?.turnId ?? crypto.randomUUID();
    const stillConnected = () => this.socket === socket
      && socket?.readyState === WS_OPEN && this.upload === capability;
    this.applyRunEffects(this.runs.transition({
      kind: "submit", chatId, turnId,
      role: options?.startsNewRun === false ? "supplement" : "candidate-owner",
    }));
    try {
      const references = await uploadAttachments(media, capability,
        typeof window !== "undefined" ? window.location.href : this.currentUrl,
        stillConnected);
      if (!stillConnected()) throw new Error("Connection changed during attachment send");
      await this.receipts.wait(turnId, () => {
        if (!this.sendMessage(chatId, content, references, { ...options, turnId })) {
          throw new Error("Message exceeds the gateway's WebSocket frame limit; draft retained");
        }
      });
    } catch (error) {
      this.applyRunEffects(this.runs.transition({ kind: "reject", chatId, turnId }));
      this.emitError({ kind: "turn_rejected", chatId, turnId, detail: "attachment_rejected",
        reason: error instanceof Error ? error.message : "Attachment send failed" });
      throw error;
    }
  }

  async sendUserShellCommand(
    chatId: string, content: string, options?: Parameters<NanobotClient["sendMessage"]>[3],
  ): Promise<void> {
    const turnId = options?.turnId ?? crypto.randomUUID();
    try {
      await this.receipts.wait(turnId, () => {
        if (!this.sendMessage(chatId, content, undefined, { ...options, turnId, userShell: true, startsNewRun: false })) {
          throw new Error("Shell command was not sent; draft retained");
        }
      });
    } catch (error) {
      this.applyRunEffects(this.runs.transition({ kind: "reject", chatId, turnId }));
      this.emitError({ kind: "turn_rejected", chatId, turnId, detail: "message_rejected",
        reason: error instanceof Error ? error.message : "Shell command send failed" });
      throw error;
    }
  }

  sendMessage(
    chatId: string,
    content: string,
    media?: AttachmentReference[],
    options?: {
      cliApps?: OutboundCliAppMention[];
      mcpPresets?: OutboundMcpPresetMention[];
      sessionMentions?: SessionMention[];
      quotedContext?: string;
      intent?: "create_automation";
      userShell?: boolean;
      modelOptions?: SessionModelOptions;
      workspaceScope?: WorkspaceScopePayload | null;
      turnId?: string;
      /** False for side-channel or injected messages that do not own a lifecycle. */
      startsNewRun?: boolean;
    },
  ): boolean {
    if (options?.userShell && this.socket?.readyState !== WS_OPEN) return false;
    const temporary = this.temporaryChatIds.has(chatId);
    if (!temporary) this.knownChats.add(chatId);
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
      ...(content.trimStart().startsWith("/") ? { locale: i18n.resolvedLanguage || resolveInitialLocale() } : {}),
    };
    if (!this.frameFitsTransport(frame)) {
      if (options?.turnId && isSystemCommandTurnId(options.turnId)) {
        this.rejectSystemCommand(options.turnId, "message_too_big");
      }
      this.emitError({
        kind: "message_too_big",
        chatId,
        ...(options?.turnId ? { turnId: options.turnId } : {}),
      });
      return false;
    }
    if (options?.turnId && !isSystemCommandTurnId(options.turnId)) {
      if (options.startsNewRun !== false && content.trim()) {
        this.recordTurnPrompt(chatId, options.turnId, content);
      }
      this.applyRunEffects(this.runs.transition({
        kind: "submit",
        chatId,
        turnId: options.turnId,
        role: options.startsNewRun === false ? "supplement" : "candidate-owner",
      }));
    }
    if (options?.userShell) return this.rawSend(frame);
    this.queueSend(frame);
    return true;
  }

  sendSystemCommand(chatId: string, command: string, { timeoutMs = 5_000, ...options }: {
    timeoutMs?: number; workspaceScope?: WorkspaceScopePayload | null; intent?: "create_automation";
  } = {}): Promise<SystemCommandReply> {
    const normalized = command.trim();
    const turnId = `${SYSTEM_COMMAND_TURN_PREFIX}${crypto.randomUUID()}`;
    return new Promise<SystemCommandReply>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingSystemCommands.delete(turnId);
        reject(new Error("system command timed out"));
      }, timeoutMs);
      this.pendingSystemCommands.set(turnId, { resolve, reject, timer });
      this.sendMessage(chatId, normalized, undefined, { ...options, turnId });
    });
  }

  setWorkspaceScope(chatId: string, workspaceScope: WorkspaceScopePayload): void {
    if (this.temporaryChatIds.has(chatId)) return;
    this.knownChats.add(chatId);
    this.queueSend({
      type: "set_workspace_scope",
      chat_id: chatId,
      workspace_scope: workspaceScope,
    });
  }

  archiveSessions(keys: string[], archived: boolean): Promise<{ ok: true }> {
    return this.requestMutation("sessions.archive", { keys, archived });
  }

  setSidebarState(state: SidebarStatePayload): Promise<SidebarStatePayload> {
    return this.requestMutation<SidebarStatePayload>("sidebar.update", { state });
  }


  private setStatus(status: ConnectionStatus): void {
    if (this.status_ === status) return;
    this.status_ = status;
    for (const handler of this.statusHandlers) handler(status);
  }

  private handleOpen(): void {
    this.setStatus("open");
    this.reconnectAttempts = 0;
    for (const chatId of this.knownChats) {
      this.rawSend({ type: "attach", chat_id: chatId });
    }
    for (const pending of this.pendingWebUIRequests.values()) {
      if (pending.replayFrame) this.rawSendSerialized(pending.replayFrame);
    }
    const queued = this.sendQueue.splice(0);
    for (const frame of queued) this.rawSend(frame);
    this.sendPendingChat();
  }

  private handleMessage(ev: MessageEvent): void {
    let parsed: InboundEvent;
    try {
      parsed = JSON.parse(typeof ev.data === "string" ? ev.data : "") as InboundEvent;
      if (decodeNotification(parsed) === null) return;
    } catch {
      if (wsInboundDebugEnabled()) {
        const raw = typeof ev.data === "string" ? ev.data : String(ev.data);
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

    if (parsed.event === "active_dialogues") {
      if (Array.isArray(parsed.rows) && parsed.rows.every(validDialogueRow)) {
        for (const handler of this.activeDialogueHandlers) handler(parsed.rows);
      }
      return;
    }

    if (parsed.event === "webui_response") {
      const pending = this.pendingWebUIRequests.get(parsed.request_id);
      if (!pending) return;
      clearTimeout(pending.timer);
      this.pendingWebUIRequests.delete(parsed.request_id);
      if (parsed.ok) {
        pending.resolve(parsed.result);
      } else {
        const status = Number.isFinite(parsed.error?.status)
          ? parsed.error.status
          : 500;
        const message = parsed.error?.message || "WebUI mutation failed";
        pending.reject(new WebUIMutationError(status, message));
      }
      return;
    }

    if (parsed.event === "history_invalidated") {
      const chatId = parsed.chat_id;
      const key = this.sessionKeyForChat(chatId);
      if (key) webuiThreadCache.delete(key);
      this.pendingInboundByChat.delete(chatId);
      this.disconnectedStreamsByChat.delete(chatId);
      this.turnPromptsByChat.delete(chatId);
      this.goalStateByChatId.delete(chatId);
      this.applyRunEffects(this.runs.transition({ kind: "forget", chatId }));
      this.dispatch(chatId, parsed);
      this.emitSessionUpdate(chatId, "history_invalidated");
      return;
    }
    if (parsed.event === "error" && parsed.request_id !== undefined) {
      const pending = this.pendingChatRequest;
      if (pending && pending.phase !== "queued" && pending.frame.request_id === parsed.request_id) {
        this.rejectPendingChat([parsed.detail, parsed.reason].filter(Boolean).join(":") || "server error");
        if (parsed.detail === "workspace_scope_rejected") {
          this.emitError({ kind: "workspace_scope_rejected", reason: parsed.reason });
        }
      }
      return;
    }

    if (parsed.event === "error" && !parsed.turn_id) {
      const fallback = this.legacyRejectionTarget(parsed);
      if (fallback) {
        parsed = {
          ...parsed,
          chat_id: parsed.chat_id ?? fallback.chatId,
          turn_id: fallback.turnId,
        };
      }
    }
    if (
      (parsed.event === "goal_status" || parsed.event === "turn_end")
      && !parsed.turn_id
      // An external turn is anonymous, not a legacy report about a WebUI send.
      && !isChannelChatAlias(parsed.chat_id)
    ) {
      const fallbackTurnId = this.runs.soleUnsettledTurn(parsed.chat_id);
      if (fallbackTurnId) parsed = { ...parsed, turn_id: fallbackTurnId };
    }

    this.receipts.event(parsed);
    const turnId = "turn_id" in parsed && typeof parsed.turn_id === "string"
      ? parsed.turn_id
      : null;
    const correlatedChatId = "chat_id" in parsed ? parsed.chat_id : undefined;
    const observation = runObservation(parsed);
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
    if (parsed.event === "message_accepted") {
      if (!isSystemCommandTurnId(turnId)) {
        this.dispatch(parsed.chat_id, parsed);
      }
      return;
    }
    if (isSystemCommandTurnId(turnId)) {
      if (parsed.event === "error") {
        this.rejectSystemCommand(
          turnId,
          [parsed.detail, parsed.reason].filter(Boolean).join(":") || "server error",
        );
      } else if (parsed.event === "message" || parsed.event === "turn_end") {
        this.resolveSystemCommand(turnId, parsed.event === "message" ? parsed : undefined);
      }
      return;
    }

    if (parsed.event === "error" && correlatedChatId && turnId) {
      if (parsed.detail !== "workspace_scope_rejected") {
        this.emitError({
          kind: "turn_rejected",
          detail: parsed.detail,
          reason: parsed.reason,
          chatId: correlatedChatId,
          turnId,
        });
      }
    }

    if (parsed.event === "ready") {
      this.upload = uploadCapability(parsed.upload);
      this.readyChatId = parsed.chat_id;
      this.knownChats.add(parsed.chat_id);
      for (const handler of this.readyHandlers) {
        try { handler(); } catch { /* One listener must not block another ready consumer. */ }
      }
      return;
    }

    if (parsed.event === "attached") {
      const pending = this.pendingChatRequest;
      const known = this.knownChats.has(parsed.chat_id) || this.temporaryChatIds.has(parsed.chat_id);
      const matches = pending?.phase === "sent" && parsed.request_id === pending.frame.request_id;
      if (matches) {
        clearTimeout(pending.timer);
        this.pendingChatRequest = null;
        pending.resolve(parsed.chat_id);
      }
      if (!matches && parsed.request_id !== undefined && !known) {
        // A late success is not a new user selection; temporary resources need disposal.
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

    if (parsed.event === "pairing_changed") {
      for (const handler of this.pairingChangeHandlers) {
        try { handler(); } catch { /* One listener must not block another pairing refresh. */ }
      }
      return;
    }

    if (parsed.event === "runtime_model_updated") {
      this.emitRuntimeModelUpdate(parsed.model_name || null, parsed.model_preset ?? null);
      return;
    }

    if (parsed.event === "transcription_result") {
      this.resolveTranscription(parsed.request_id, parsed.text);
      return;
    }

    if (parsed.event === "transcription_error") {
      this.rejectTranscription(parsed.request_id, parsed.detail || "error");
      return;
    }

    if (parsed.event === "sessions_changed") {
      for (const handler of this.sessionsChangedHandlers) handler();
      return;
    }

    if (parsed.event === "session_updated") {
      this.emitSessionUpdate(parsed.chat_id, parsed.scope, parsed.workspace_scope);
      return;
    }

    if (parsed.event === "sidebar_state_updated") {
      this.emitSidebarStateUpdate(parsed.state);
      return;
    }

    if (parsed.event === "error" && parsed.detail === "workspace_scope_rejected") {
      this.emitError({
        kind: "workspace_scope_rejected",
        reason: parsed.reason,
        chatId: parsed.chat_id,
        turnId: parsed.turn_id,
      });
    }

    if (correlatedChatId) {
      if (parsed.event === "user_message" && !parsed.provenance?.session_message) {
        const promptTurnId = parsed.active_turn_id ?? parsed.turn_id;
        if (promptTurnId && !isSystemCommandTurnId(promptTurnId) && parsed.text.trim()) {
          this.recordTurnPrompt(correlatedChatId, promptTurnId, parsed.text);
        }
      }
      this.recordGoalStateSnapshot(correlatedChatId, parsed);
      if ((parsed.event === "turn_end" || parsed.event === "recovery_state")
        && (this.knownChats.has(correlatedChatId) || this.temporaryChatIds.has(correlatedChatId))) {
        const channelSession = isChannelChatAlias(correlatedChatId);
        const sessionKey = this.sessionKeysByAlias.get(correlatedChatId);
        if (!channelSession || sessionKey) {
          for (const handler of this.taskNoticeHandlers) {
            // Optional browser features must not interrupt delivery or cleanup.
            try { handler({ event: parsed, temporary: this.temporaryChatIds.has(correlatedChatId), ...(sessionKey ? { sessionKey } : {}) }); }
            catch { /* The notification owner reports its own delivery failure. */ }
          }
        }
      }
      this.dispatch(correlatedChatId, parsed);
      if (parsed.event === "turn_end" && parsed.turn_id) {
        this.clearDisconnectedStreams(correlatedChatId, parsed.turn_id);
        this.clearTurnPrompt(correlatedChatId, parsed.turn_id);
      }
    }
  }

  private emitRuntimeModelUpdate(modelName: string | null, modelPreset?: string | null): void {
    for (const handler of this.runtimeModelHandlers) {
      handler(modelName, modelPreset);
    }
  }

  private emitSessionUpdate(
    chatId: string,
    scope?: SessionUpdateScope,
    workspaceScope?: WorkspaceScopePayload,
  ): void {
    for (const handler of this.sessionUpdateHandlers) {
      handler(chatId, scope, workspaceScope);
    }
  }

  private emitSidebarStateUpdate(state: SidebarStatePayload): void {
    for (const handler of this.sidebarStateUpdateHandlers) {
      handler(state);
    }
  }

  private emitRunStatus(chatId: string, state: RunState): void {
    for (const handler of this.runStatusHandlers) {
      handler(chatId, state);
    }
  }

  private dispatch(chatId: string, ev: InboundEvent): void {
    const transcript = this.transcriptHandlers.get(chatId);
    if (transcript) {
      transcript.handler(ev);
    } else {
      let pending = this.pendingInboundByChat.get(chatId);
      if (!pending) {
        pending = [];
        this.pendingInboundByChat.set(chatId, pending);
      }
      pending.push(ev);
      // Temporary chats have no canonical history to recover evicted events from,
      // but still keep a generous upper bound so an unmounted chat cannot OOM the tab.
      const maxPending = this.temporaryChatIds.has(chatId)
        ? NanobotClient.PENDING_TEMP_INBOUND_MAX
        : NanobotClient.PENDING_INBOUND_MAX;
      const over = pending.length - maxPending;
      if (over > 0) pending.splice(0, over);
    }
    for (const handler of this.chatHandlers.get(chatId) ?? []) handler(ev);
  }

  private handleClose(event?: { code?: number }): void {
    this.cancelReconnect();
    this.upload = null;
    this.receipts.close();
    this.socket = null;
    this.clearTemporaryChats();
    this.taintPendingDisconnectedStreams();
    const willReconnect = !this.intentionallyClosed && this.shouldReconnect;
    this.rejectPendingChat("socket closed");
    this.rejectAllTranscriptions("socket closed");
    for (const [id, pending] of this.pendingWebUIRequests) {
      if (willReconnect && pending.replayFrame) continue;
      clearTimeout(pending.timer);
      pending.reject(new WebUIMutationError(503, "Socket closed before WebUI response"));
      this.pendingWebUIRequests.delete(id);
    }
    for (const pending of this.pendingSystemCommands.values()) {
      clearTimeout(pending.timer);
      pending.reject(new Error("socket closed"));
    }
    this.pendingSystemCommands.clear();
    // Surface structured reasons *before* reconnect logic so the UI can
    // display the error even while the client transparently reconnects.
    // Browsers populate ``CloseEvent.code`` with the wire-level close code;
    // 1009 = Message Too Big (server's max frame guard).
    if (event?.code === 1009) {
      const rejected = this.runs.soleSentTurn(this.lastSocketMessageSend);
      if (rejected) {
        this.applyRunEffects(this.runs.transition({ kind: "reject", ...rejected }));
        this.emitError({ kind: "message_too_big", ...rejected });
        this.dispatch(rejected.chatId, {
          event: "error",
          detail: "message_too_big",
          chat_id: rejected.chatId,
          turn_id: rejected.turnId,
        });
      } else {
        // A close frame cannot identify one message among multiplexed sends.
        this.emitError({ kind: "message_too_big" });
      }
    }
    this.applyRunEffects(this.runs.transition({ kind: "transport-lost" }));
    this.lastSocketMessageSend = null;
    if (!willReconnect) {
      this.setStatus("closed");
      return;
    }
    this.scheduleReconnect();
  }

  private emitError(error: StreamError): void {
    for (const handler of this.errorHandlers) {
      try {
        handler(error);
      } catch {
        // A failing subscriber must not prevent reconnect after handleClose.
      }
    }
  }

  private resolveTranscription(requestId: string, text: string): void {
    const pending = this.pendingTranscriptions.get(requestId);
    if (!pending) return;
    clearTimeout(pending.timer);
    this.pendingTranscriptions.delete(requestId);
    pending.resolve(text);
  }

  private rejectTranscription(requestId: string | undefined, detail: string): void {
    if (!requestId) {
      this.rejectAllTranscriptions(detail);
      return;
    }
    const pending = this.pendingTranscriptions.get(requestId);
    if (!pending) return;
    clearTimeout(pending.timer);
    this.pendingTranscriptions.delete(requestId);
    pending.reject(new Error(detail));
  }

  private rejectAllTranscriptions(detail: string): void {
    for (const [requestId, pending] of this.pendingTranscriptions) {
      clearTimeout(pending.timer);
      pending.reject(new Error(detail));
      this.pendingTranscriptions.delete(requestId);
    }
  }

  private resolveSystemCommand(turnId: string, reply: SystemCommandReply): void {
    const pending = this.pendingSystemCommands.get(turnId);
    if (!pending) return;
    clearTimeout(pending.timer);
    this.pendingSystemCommands.delete(turnId);
    pending.resolve(reply);
  }

  private rejectSystemCommand(turnId: string, detail: string): void {
    const pending = this.pendingSystemCommands.get(turnId);
    if (!pending) return;
    clearTimeout(pending.timer);
    this.pendingSystemCommands.delete(turnId);
    pending.reject(new Error(detail));
  }

  private cancelReconnect(): void {
    this.reconnectController?.abort();
    this.reconnectController = null;
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.reconnectTimer = null;
  }

  private scheduleReconnect(): void {
    const controller = new AbortController();
    this.reconnectController = controller;
    this.setStatus("reconnecting");
    const attempt = this.reconnectAttempts++;
    const delay = Math.min(500 * 2 ** attempt, this.maxBackoffMs);
    this.reconnectTimer = setTimeout(async () => {
      this.reconnectTimer = null;
      if (controller.signal.aborted) return;
      let refreshed: string | null = null;
      if (this.options.onReauth) {
        try {
          refreshed = await this.options.onReauth(controller.signal);
        } catch {
          // fall through to retry with current URL
        }
      }
      if (controller.signal.aborted) return;
      if (refreshed) this.currentUrl = refreshed;
      this.connect();
    }, delay);
  }

  private queueSend(frame: Outbound): void {
    if (this.socket?.readyState === WS_OPEN) {
      this.rawSend(frame);
    } else {
      this.sendQueue.push(frame);
    }
  }

  private clearTemporaryChats(): void {
    for (const chatId of [...this.temporaryChatIds]) {
      this.forgetTemporaryChat(chatId);
    }
  }

  private taintPendingDisconnectedStreams(): void {
    for (const [chatId, pending] of this.pendingInboundByChat) {
      let tainted = this.disconnectedStreamsByChat.get(chatId);
      for (const ev of pending) {
        if (ev.event !== "delta") continue;
        const key = replyStreamKey(ev.turn_id, ev.stream_id);
        if (!key) continue;
        if (!tainted) {
          tainted = new Set();
          this.disconnectedStreamsByChat.set(chatId, tainted);
        }
        tainted.add(key);
      }
    }
  }

  private clearDisconnectedStreams(chatId: string, turnId: string): void {
    const tainted = this.disconnectedStreamsByChat.get(chatId);
    if (!tainted) return;
    const prefix = `${turnId}\0`;
    for (const key of tainted) if (key.startsWith(prefix)) tainted.delete(key);
    if (tainted.size === 0) this.disconnectedStreamsByChat.delete(chatId);
  }

  private recordTurnPrompt(chatId: string, turnId: string, text: string): void {
    let prompts = this.turnPromptsByChat.get(chatId);
    if (!prompts) {
      prompts = new Map();
      this.turnPromptsByChat.set(chatId, prompts);
    }
    prompts.delete(turnId);
    prompts.set(turnId, text);
    while (prompts.size > NanobotClient.TURN_PROMPTS_MAX) {
      const oldest = prompts.keys().next().value;
      if (oldest === undefined) break;
      prompts.delete(oldest);
    }
  }

  private clearTurnPrompt(chatId: string, turnId: string): void {
    const prompts = this.turnPromptsByChat.get(chatId);
    if (!prompts) return;
    prompts.delete(turnId);
    if (prompts.size === 0) this.turnPromptsByChat.delete(chatId);
  }

  private forgetTemporaryChat(chatId: string): void {
    this.temporaryChatIds.delete(chatId);
    this.knownChats.delete(chatId);
    this.chatHandlers.delete(chatId);
    this.transcriptHandlers.delete(chatId);
    this.pendingInboundByChat.delete(chatId);
    this.disconnectedStreamsByChat.delete(chatId);
    this.turnPromptsByChat.delete(chatId);
    const effects = this.runs.transition({ kind: "forget", chatId });
    this.goalStateByChatId.delete(chatId);
    this.sendQueue = this.sendQueue.filter((frame) => (
      !("chat_id" in frame) || frame.chat_id !== chatId
    ));
    if (this.lastSocketMessageSend?.chatId === chatId) this.lastSocketMessageSend = null;
    this.applyRunEffects(effects);
  }

  private frameFitsTransport(frame: Outbound): boolean {
    if (this.maxFrameBytes === undefined) return true;
    return new TextEncoder().encode(JSON.stringify(frame)).byteLength <= this.maxFrameBytes;
  }

  private rawSend(frame: Outbound): boolean {
    if (!this.socket) return false;
    try {
      this.socket.send(JSON.stringify(frame));
      this.lastSocketMessageSend = null;
      if (frame.type === "message" && frame.turn_id) {
        const ref = { chatId: frame.chat_id, turnId: frame.turn_id };
        if (this.runs.hasPendingSend(ref)) {
          this.applyRunEffects(this.runs.transition({ kind: "written", ...ref }));
          this.lastSocketMessageSend = ref;
        }
      }
      return true;
    } catch {
      // Shell commands require a new explicit submission, never reconnect replay.
      if (frame.type !== "message" || !frame.user_shell) this.sendQueue.push(frame);
      return false;
    }
  }

  private rawSendSerialized(serializedFrame: string): void {
    if (!this.socket) return;
    try {
      this.socket.send(serializedFrame);
    } catch {
      // The pending request remains available for the next successful reconnect.
    }
  }
}
