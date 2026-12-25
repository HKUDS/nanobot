import { acceptsCompactionPhase } from "../../../../packages/client-events/notifications";
import { isImageRequestFailure } from "@/lib/model-request-failure";
import type { StreamError } from "@/lib/nanobot-client";
import {
  isReplyBoundary, mountedStreamText, receivedTurnReply, replyStreamKey, type ReplyBoundary,
} from "@/lib/received-turn-reply";
import {
  clearThreadProjectionActivity, closeThreadProjectionAnswer, resetThreadProjectionCursor,
} from "@/lib/thread-event-projection";
import type { ThreadPaging, ThreadTranscript } from "@/lib/thread-transcript";
import type { InboundEvent, RecoveryState, RetryStatus, ThreadProjectionEvent, UIMessage } from "@/lib/types";
import { TurnDelivery } from "./delivery";
import { StreamBatch, type StreamClock } from "./stream-batch";

export interface ThreadSnapshot {
  messages: UIMessage[];
  execSourceMessages: UIMessage[];
  modelRequests: ThreadTranscript["modelRequests"];
  history: ThreadPaging;
  retryStatus: RetryStatus | null;
  recoveryState: RecoveryState | null;
  streamError: StreamError | null;
}

type TurnEnd = Extract<InboundEvent, { event: "turn_end" }>;

function rejection(chatId: string, { turn_id: turnId, detail, reason }: Extract<InboundEvent, { event: "error" }>): StreamError | undefined {
  if (detail === "message_too_big") return { kind: detail, chatId, turnId };
  if (detail === "workspace_scope_rejected") return { kind: detail, reason, chatId, turnId };
  if (turnId) return { kind: "turn_rejected", detail, reason, chatId, turnId };
}

function retryStatus(ev: Extract<InboundEvent, { event: "retry_status" }>): RetryStatus | null {
  if (ev.state === "recovered" || ev.state === "cleared") return null;
  const { state, attempt, error_kind, max_attempts, retry_after_s, turn_id } = ev;
  return { state, attempt, error_kind,
    ...(max_attempts !== undefined ? { max_attempts } : {}),
    ...(retry_after_s !== undefined ? { next_retry_at: Date.now() / 1000 + retry_after_s } : {}),
    ...(turn_id ? { turn_id } : {}),
  };
}

function opensExecSession(event: Extract<InboundEvent, { event: "message" }>) {
  return event.tool_events?.some((tool) => (
    (tool.name === "exec" || (tool as { function?: { name?: unknown } }).function?.name === "exec")
    && tool.phase === "end" && typeof tool.result === "string"
    && tool.result.endsWith("\nInitial wait ended; session remains active.")
  ));
}

/** Lifetime: one transcript generation. Nothing except ThreadTranscript is checkpointed. */
export class LiveThread {
  readonly delivery: TurnDelivery;
  readonly batch: StreamBatch;
  retryStatus: RetryStatus | null = null;
  recoveryState: RecoveryState | null = null;
  streamError: StreamError | null = null;
  // Command lookup must not rescan the transcript on every text frame.
  execSourceMessages: UIMessage[];
  private lastReply?: ReplyBoundary;
  private readonly taintedStreams = new Set<string>();
  private readonly startedInputs = new Set<string>();
  private readonly waiting = new Set<string>();
  private readonly consumed = new Set<string>();
  private visible?: { rows: UIMessage[]; closed: ReadonlySet<string>; result: UIMessage[] };
  private readonly decorated = new WeakMap<UIMessage, UIMessage>();
  private snapshot?: ThreadSnapshot;

  constructor(readonly transcript: ThreadTranscript, clock: StreamClock, publish: () => void) {
    this.delivery = new TurnDelivery(transcript);
    this.execSourceMessages = transcript.messages;
    this.batch = new StreamBatch(clock, () => {
      this.batch.flush(transcript, true);
      publish();
    });
  }

  getSnapshot(): ThreadSnapshot {
    const messages = this.visibleMessages();
    const { modelRequests, paging: history } = this.transcript;
    const { execSourceMessages, retryStatus, recoveryState, streamError } = this;
    const prev = this.snapshot;
    if (prev && prev.messages === messages && prev.execSourceMessages === execSourceMessages
      && prev.history === history && prev.modelRequests === modelRequests && prev.retryStatus === retryStatus
      && prev.recoveryState === recoveryState && prev.streamError === streamError) return prev;
    return this.snapshot = { messages, execSourceMessages, modelRequests, history, retryStatus, recoveryState, streamError };
  }

  private visibleMessages() {
    const { messages: rows, closedAssistantIds: closed } = this.transcript.projection;
    if (!closed.size && !this.waiting.size && !this.consumed.size) return rows;
    if (this.visible?.rows === rows && this.visible.closed === closed) return this.visible.result;
    const result = rows.map((row) => {
      const answerClosed = row.isStreaming && closed.has(row.id);
      const input = row.role === "user" && row.inputId;
      const processingStatus = input && this.waiting.has(input) ? "pending"
        : input && this.consumed.has(input) ? "consumed" : undefined;
      if (!answerClosed && !processingStatus) return row;
      const cached = this.decorated.get(row);
      if (cached && cached.processingStatus === processingStatus) return cached;
      const next: UIMessage = answerClosed ? { ...row, answerClosed } : { ...row, processingStatus };
      this.decorated.set(row, next);
      return next;
    });
    this.visible = { rows, closed, result };
    return result;
  }

  private clearInputs() {
    this.waiting.clear();
    this.consumed.clear();
    this.visible = undefined;
  }

  private trackInputs(ev: InboundEvent) {
    if ((ev.event === "message_accepted" || ev.event === "user_message") && ev.waiting_for_model) {
      const id = ev.event === "user_message" ? ev.input_id : `user:${ev.turn_id}`;
      if (!id || this.startedInputs.has(id) || this.waiting.has(id)) return;
      this.waiting.add(id);
      this.consumed.clear();
      this.visible = undefined;
    } else if (ev.event === "model_request" && ev.phase === "started" && Array.isArray(ev.response_input_ids)) {
      let changed = false;
      for (const id of ev.response_input_ids) {
        this.startedInputs.add(id);
        if (!this.waiting.delete(id)) continue;
        if (!changed) this.consumed.clear();
        this.consumed.add(id);
        changed = true;
      }
      if (changed) this.visible = undefined;
    }
  }

  replayAfterReplacement(previous: LiveThread, revision: number) {
    previous.transcript.replayAfterReplacement(revision, this.transcript);
    // The subscription survives an implicit history replacement. A notice may
    // still read the last stream boundary before turn_end clears it.
    this.lastReply = previous.lastReply;
    for (const key of previous.taintedStreams) this.taintedStreams.add(key);
  }

  readReply(turnId: string, disconnected?: ReadonlySet<string>) {
    return receivedTurnReply(turnId, this.lastReply, (end) => {
      const key = replyStreamKey(end.turn_id, end.stream_id);
      if (key && (this.taintedStreams.has(key) || disconnected?.has(key))) return;
      return mountedStreamText(this.transcript.messages, end);
    });
  }

  disconnect() {
    this.lastReply = undefined;
    this.clearInputs();
    this.flush();
    for (const row of this.transcript.messages) {
      if (row.role !== "assistant" || !row.isStreaming) continue;
      const key = replyStreamKey(row.turnId, row.streamId);
      if (key) this.taintedStreams.add(key);
    }
    this.transcript.markDisconnected();
  }

  settle() {
    this.flush();
    const owner = this.transcript;
    const settled = owner.messages.some((row) => row.isStreaming)
      ? owner.messages.map((row) => row.isStreaming ? { ...row, isStreaming: false } : row)
      : owner.messages;
    owner.projection = resetThreadProjectionCursor(owner.projection, settled);
  }

  flush() { this.batch.flush(this.transcript); }

  reject(error: StreamError) {
    this.streamError = error;
    if (error.kind === "model_request_failed" || !error.turnId) return;
    this.batch.discard(error.turnId);
    if (this.delivery.withdraw(error.turnId, error)) this.execSourceMessages = this.transcript.messages;
  }

  recall(turnId: string) {
    this.batch.discard(turnId);
    if (this.streamError?.turnId === turnId) this.streamError = null;
    const removed = this.delivery.withdraw(turnId);
    if (removed) this.execSourceMessages = this.transcript.messages;
    return removed;
  }

  private closeAnswer() {
    this.transcript.projection = clearThreadProjectionActivity(closeThreadProjectionAnswer(this.transcript.projection));
  }

  private project(event: ThreadProjectionEvent, sideChannel?: boolean) {
    this.transcript.project(event, { createId: () => crypto.randomUUID(), now: Date.now(), sideChannel });
  }

  private endTurn(ev: TurnEnd, sideChannel: boolean) {
    if (!ev.turn_id || this.lastReply?.turn_id === ev.turn_id) this.lastReply = undefined;
    if (ev.turn_id) {
      const prefix = `${ev.turn_id}\0`;
      for (const key of this.taintedStreams) if (key.startsWith(prefix)) this.taintedStreams.delete(key);
      this.transcript.sideChannelTurnIds.delete(ev.turn_id);
    }
    if (!sideChannel && (ev.outcome === "cancelled" || ev.outcome === "failed" || ev.outcome === "interrupted")) {
      this.clearInputs();
    }
    this.retryStatus = null;
    const { failure_attempts: attempts, failure_error_kind: errorKind } = ev;
    if (ev.outcome === "failed" && ev.failure_kind === "model" && !isImageRequestFailure(errorKind)) {
      this.streamError = { kind: "model_request_failed", chatId: ev.chat_id,
        ...(ev.turn_id ? { turnId: ev.turn_id } : {}),
        ...(typeof errorKind === "string" ? { errorKind } : {}),
        ...(typeof attempts === "number" && Number.isInteger(attempts) && attempts > 0 ? { attempts } : {}),
      };
    }
    this.project(ev, sideChannel);
  }

  private recover(chatId: string, state: RecoveryState | undefined, attached: boolean) {
    const rejected = state?.reason === "input_rejected" && (attached || state.status === "recovered");
    this.recoveryState = rejected ? null : state ?? null;
    if (!state) return;
    if (rejected && !attached) {
      this.streamError = { kind: "model_request_failed", chatId, errorKind: state.failure_error_kind };
    } else if (state.reason === "model_request_failed" || state.status === "resuming") {
      this.streamError = null;
    }
    if (state.status === "awaiting_user" || state.status === "failed" || (!attached && state.status === "recovered")) {
      if (!attached) this.retryStatus = null;
      this.closeAnswer();
    }
  }

  receive(chatId: string, ev: InboundEvent, activeTurn?: string | null) {
    if (isReplyBoundary(ev)) this.lastReply = ev;
    if (ev.event === "error") {
      const error = rejection(chatId, ev);
      if (error) this.reject(error);
      return;
    }
    const turnId = "turn_id" in ev ? ev.turn_id : undefined;
    if (turnId) this.delivery.acknowledge(turnId, ev.event === "message_accepted" ? ev.media_urls : undefined);
    this.trackInputs(ev);
    if (ev.event === "message_accepted") return;
    if (ev.event === "delta" || ev.event === "reasoning_delta" || ev.event === "stream_end"
      || ev.event === "message" || ev.event === "file_edit") this.retryStatus = null;
    if ((ev.event === "delta" || ev.event === "reasoning_delta") && ev.text_from_seq === undefined) {
      if (!this.transcript.represented(ev)) this.batch.enqueue(ev);
      return;
    }
    if (ev.event === "stream_end" && this.transcript.represented(ev)) return;

    // All other projection and lifecycle boundaries observe the preceding text in wire order.
    this.flush();
    const side = turnId !== undefined && this.transcript.sideChannelTurnIds.has(turnId);
    switch (ev.event) {
      case "user_message": case "model_request": case "file_edit": case "reasoning_end":
      case "delta": case "reasoning_delta": case "stream_end":
        this.project(ev);
        break;
      case "message":
        this.project(ev, side);
        if (opensExecSession(ev)) this.execSourceMessages = this.transcript.messages;
        if (side && turnId) this.transcript.sideChannelTurnIds.delete(turnId);
        break;
      case "context_compaction": {
        this.closeAnswer();
        const previous = this.transcript.messages.find((row) => row.id === `compaction-${ev.compaction_id}`);
        if (acceptsCompactionPhase(previous?.compaction?.phase, ev.phase)) this.project(ev);
        break;
      }
      case "turn_end":
        this.endTurn(ev, side);
        break;
      case "goal_status":
        if (ev.status === "running") this.streamError = null;
        else this.retryStatus = null;
        break;
      case "retry_status":
        if (!ev.turn_id || !activeTurn || ev.turn_id === activeTurn) this.retryStatus = retryStatus(ev);
        break;
      case "recovery_state": {
        const { status, recovery_id, reason, attempts, can_continue, failure_error_kind, failure_provider,
          failure_model, failure_detail, reply_preserved } = ev;
        this.recover(chatId, { status, recovery_id, reason, attempts, can_continue, failure_error_kind,
          failure_provider, failure_model, failure_detail, reply_preserved }, false);
        break;
      }
      case "attached":
        this.recover(chatId, ev.recovery_state, true);
        break;
    }
  }
}
