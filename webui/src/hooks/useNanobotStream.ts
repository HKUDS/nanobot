import { acceptsCompactionPhase } from "../../../packages/client-events/notifications";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useStreamBatch } from "@/hooks/useStreamBatch";

import { useClient } from "@/providers/ClientProvider";
import { hasPendingAgentActivity } from "@/lib/activity-timeline";
import { ApiError, fetchWebuiThread, fetchWebuiThreadTraceDetail } from "@/lib/api";
import { fetchLatestWebuiThread } from "@/lib/latest-thread-request";
import { useTranslation } from "react-i18next";
import { useToast } from "@/components/ui/toast";
import { nonModelFailureLine } from "../../../packages/client-events/turn-failure";
import { emptyFinalMessageKey, resolveModelRequestFailureCopy, isImageRequestFailure } from "@/lib/model-request-failure";
import { persistedCanonicalRunState } from "@/lib/canonical-run-snapshot";
import { historyContentSnapshot, sameHistoryContent } from "@/lib/thread-display-projection";
import { webuiThreadCache } from "@/lib/webui-thread-cache";
import { isReplyBoundary, mountedStreamText, mountedTurnPrompt, receivedTurnReply, replyStreamKey, type ReplyBoundary } from "@/lib/received-turn-reply";
import { ThreadTranscript, type ThreadPaging, type ThreadRead, type ThreadTranscriptSnapshot } from "@/lib/thread-transcript";
import type { ThreadMessageCache } from "@/lib/thread-message-cache";
import type { StreamError } from "@/lib/nanobot-client";
import {
  clearThreadProjectionActivity,
  closeThreadProjectionAnswer,
  finalizeStreamedTurn,
  resetThreadProjectionCursor,
  turnFieldsFromEvent,
} from "@/lib/thread-event-projection";
import type {
  ThreadProjectionEvent,
  UIMessageTurnFields,
} from "@/lib/thread-event-projection";
import { formatQuotedUserMessage } from "@/lib/user-message-quote";
import { playTurnCompleteSound } from "@/lib/notification-sound";
import type {
  InboundEvent,
  OutboundCliAppMention,
  OutboundMcpPresetMention,
  OutboundMedia,
  SessionMention,
  SessionModelOptions,
  GoalStateWsPayload,
  MessageDeliveryStatus,
  RecoveryState,
  RetryStatus,
  UIMediaAttachment,
  UIMessage,
  UIModelRequestSnapshot,
  WorkspaceScopePayload,
} from "@/lib/types";

type PendingStreamEvent =
  | { kind: "delta"; text: string; turn: UIMessageTurnFields; streamId?: string; source?: UIMessage["source"]; responseSources?: UIMessage["responseSources"]; responseInputIds?: string[] }
  | { kind: "reasoning"; text: string; turn: UIMessageTurnFields; streamId?: string };

const EMPTY_INITIAL_MESSAGES: UIMessage[] = [];
const EMPTY_COMPLETED_TURN_IDS: readonly string[] = [];

/** Payload passed to ``send`` when the user attaches one or more files.
 *
 * ``media`` is handed to the wire client verbatim; ``preview`` powers the
 * optimistic user bubble. Keeping the two separate lets the bubble re-use the
 * local data URL even after the server persists the file under a different
 * name. */
export interface SendAttachment {
  media: OutboundMedia;
  preview: UIMediaAttachment;
}

export interface SendOptions {
  modelOptions?: SessionModelOptions;
  intent?: "create_automation";
  cliApps?: OutboundCliAppMention[];
  mcpPresets?: OutboundMcpPresetMention[];
  sessionMentions?: SessionMention[];
  quotedContext?: string;
  workspaceScope?: WorkspaceScopePayload | null;
  sideChannel?: boolean;
  createLocalTrigger?: boolean;
  userShell?: boolean;
  finalizeActiveTurn?: boolean;
  /** Append guidance to the running turn without detaching its active answer segment. */
  continueActiveTurn?: boolean;
}

export interface SubmittedTurn {
  delivery?: Promise<void>;
  turnId: string;
  sideChannel: boolean;
}

function eventTurnId(ev: InboundEvent): string | undefined {
  return "turn_id" in ev && typeof ev.turn_id === "string" ? ev.turn_id : undefined;
}

function sameStringArray(
  left: readonly string[] | undefined,
  right: readonly string[] | undefined,
): boolean {
  if (left === right) return true;
  if (!left || !right || left.length !== right.length) return false;
  for (let index = 0; index < left.length; index += 1) {
    if (left[index] !== right[index]) return false;
  }
  return true;
}

function sameResponseSources(
  left: UIMessage["responseSources"],
  right: UIMessage["responseSources"],
): boolean {
  if (left === right) return true;
  if (!left || !right || left.length !== right.length) return false;
  for (let index = 0; index < left.length; index += 1) {
    const a = left[index];
    const b = right[index];
    if (
      a !== b
      && (a.provider !== b.provider
        || a.model !== b.model
        || a.preset !== b.preset
        || a.fallback !== b.fallback)
    ) {
      return false;
    }
  }
  return true;
}

function transitionTurnDelivery(
  messages: UIMessage[],
  turnId: string,
  status: MessageDeliveryStatus,
): UIMessage[] {
  let hasMatch = false;
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const message = messages[i];
    if (
      message.role === "user"
      && message.turnId === turnId
      && message.deliveryStatus !== status
      && !(status === "accepted" && message.deliveryStatus !== "sending")
    ) {
      hasMatch = true;
      break;
    }
  }
  if (!hasMatch) return messages;
  return messages.map((message) => {
    if (
      message.role !== "user"
      || message.turnId !== turnId
      || message.deliveryStatus === status
      || (status === "accepted" && message.deliveryStatus !== "sending")
    ) {
      return message;
    }
    return { ...message, deliveryStatus: status };
  });
}

function createTranscript(messages: UIMessage[], saved: ThreadTranscriptSnapshot | undefined, historyKey: string | null, temporary: boolean) {
  const owner = new ThreadTranscript(messages, saved, { recordLiveContributions: !temporary });
  // The first paint must not enter the welcome layout while history is pending.
  owner.paging = { ...owner.paging, loading: !!historyKey && owner.paging.version === 0,
    hasMoreBefore: historyKey ? owner.paging.hasMoreBefore : false };
  return owner;
}

export function useNanobotStream(
  chatId: string | null,
  initialMessages: UIMessage[] = EMPTY_INITIAL_MESSAGES,
  hasPendingToolCalls = false,
  onTurnEnd?: () => void,
  onStreamDetach?: (messages: UIMessage[]) => void,
  completedTurnIds: readonly string[] = EMPTY_COMPLETED_TURN_IDS,
  history?: { key: string | null; cache?: ThreadMessageCache; temporary?: boolean },
  historyActiveTurnId: string | null = null,
): {
  messages: UIMessage[];
  /** Stable across text-only updates; refreshed at exec/history boundaries. */
  execSourceMessages: UIMessage[];
  modelRequests: ReadonlyMap<string, UIModelRequestSnapshot>;
  /** Conversation owning these messages, including while a selection is handing over. */
  messagesKey: string | null;
  /** Whether ``messages`` belongs to the current ``chatId`` after a session switch. */
  messagesReady: boolean;
  isStreaming: boolean;
  stopPending: boolean;
  /** Unix epoch seconds when the current user turn started (WebSocket ``goal_status``). */
  runStartedAt: number | null;
  retryStatus: RetryStatus | null;
  /** Latest sustained goal for this ``chatId`` (``goal_state`` WS events). */
  goalState: GoalStateWsPayload | undefined;
  recoveryState: RecoveryState | null;
  continueRecovery: () => Promise<void>;
  dismissRecovery: () => Promise<void>;
  send: (
    content: string,
    images?: SendAttachment[],
    options?: SendOptions,
  ) => SubmittedTurn | null;
  recallTurn: (turnId: string) => void;
  transcribeAudio: (dataUrl: string, options?: { durationMs?: number }) => Promise<string>;
  stop: () => void;
  history: ThreadPaging;
  refreshHistory: () => void;
  loadOlder: () => Promise<void>;
  loadTraceDetails: (refs: string[]) => Promise<Array<{ ref: string; events: ThreadProjectionEvent[] }>>;
  /** Latest transport-level fault raised since the last ``dismissStreamError``.
   * ``null`` when there is nothing to show. */
  streamError: StreamError | null;
  dismissStreamError: () => void;
} {
  const { client, getToken } = useClient();
  const { i18n } = useTranslation();
  const showToast = useToast();
  const historyKey = history?.key ?? null;
  const historyChatId = historyKey?.startsWith("websocket:") ? historyKey.slice("websocket:".length) : null;
  const temporary = history?.temporary === true;
  const messageCache = history?.cache;
  const messageCacheKey = historyKey ?? chatId;
  const [initialTranscript] = useState(() => createTranscript(initialMessages,
    messageCacheKey ? messageCache?.get(messageCacheKey) : undefined, historyKey, temporary));
  const transcriptRef = useRef(initialTranscript);
  const [historyState, setHistoryState] = useState(initialTranscript.paging);
  const publishHistory = useCallback(() => setHistoryState(transcriptRef.current.paging), []);
  const [refreshSeq, setRefreshSeq] = useState(0);
  const refreshHistory = useCallback(() => setRefreshSeq((value) => value + 1), []);
  const [runState, setRunState] = useState(() => chatId ? client.getRunState(chatId) : null);
  const isStreaming = runState?.active ?? false;
  const [stopPending, setStopPending] = useState(false);
  const stopTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const clearStop = useCallback(() => {
    if (stopTimer.current !== null) clearTimeout(stopTimer.current);
    stopTimer.current = null;
    setStopPending(false);
  }, []);
  useEffect(() => { clearStop(); return clearStop; }, [chatId, client, clearStop]);
  const runStartedAt = runState?.startedAt ?? null;
  const historyRunGenerationRef = useRef({ chatId, generation: chatId ? client.getRunGeneration(chatId) : 0 });
  if (historyRunGenerationRef.current.chatId !== chatId) {
    historyRunGenerationRef.current = { chatId, generation: chatId ? client.getRunGeneration(chatId) : 0 };
  }
  const [messages, setRenderedMessages] = useState<UIMessage[]>(initialTranscript.messages);
  const [closedAssistantIds, setClosedAssistantIds] = useState(initialTranscript.projection.closedAssistantIds);
  const [liveInputs, setLiveInputs] = useState<{
    chatId: string;
    client: typeof client;
    waiting: ReadonlySet<string>;
    consumed: ReadonlySet<string>;
  } | null>(null);
  const [execSourceMessages, setExecSourceMessages] = useState<UIMessage[]>(initialTranscript.messages);
  const [modelRequests, setModelRequests] = useState(initialTranscript.modelRequests);
  const messagesRef = useRef(messages);
  const sendingTurnIdsRef = useRef<Set<string>>(
    new Set(
      initialTranscript.messages
        .filter((m) => m.role === "user" && m.deliveryStatus === "sending" && m.turnId)
        .map((m) => m.turnId!),
    ),
  );
  // Keep received state ahead of React's batched render: navigation can unmount
  // this hook after a stream flush but before the queued render commits.
  const setMessages = useCallback<React.Dispatch<React.SetStateAction<UIMessage[]>>>((update) => {
    const next = typeof update === "function" ? update(messagesRef.current) : update;
    const prev = messagesRef.current;
    messagesRef.current = next;
    if (next !== prev || transcriptRef.current.projection.messages !== next) {
      transcriptRef.current.projection = { ...transcriptRef.current.projection, messages: next };
    }
    if (next !== prev) {
      setRenderedMessages(next);
    }
    setClosedAssistantIds(transcriptRef.current.projection.closedAssistantIds);
    setModelRequests(transcriptRef.current.modelRequests);
    setHistoryState(transcriptRef.current.paging);
  }, []);
  const [messageScope, setMessageScope] = useState({ chatId, historyKey, client });
  const initialStreaming = useMemo(() => {
    if (completedTurnIds.length === 0) return hasPendingAgentActivity(initialMessages);
    const completedInitialTurns = new Set(completedTurnIds);
    return hasPendingAgentActivity(initialMessages.filter((message) => (
      !message.turnId || !completedInitialTurns.has(message.turnId)
    )));
  }, [completedTurnIds, initialMessages]);
  const [retryStatus, setRetryStatus] = useState<RetryStatus | null>(null);
  const [goalState, setGoalState] = useState<GoalStateWsPayload | undefined>(undefined);
  const [recoveryState, setRecoveryState] = useState<RecoveryState | null>(null);
  const [streamError, setStreamError] = useState<StreamError | null>(null);

  const dismissStreamError = useCallback(() => setStreamError(null), []);

  const isSideChannelEvent = useCallback((ev: InboundEvent) => {
    const turnId = eventTurnId(ev);
    return turnId !== undefined && transcriptRef.current.sideChannelTurnIds.has(turnId);
  }, []);

  const clearActivitySegment = useCallback(() => {
    transcriptRef.current.projection = clearThreadProjectionActivity(transcriptRef.current.projection);
  }, []);

  const closeActiveAssistantStream = useCallback(() => {
    const hadActiveAssistant = transcriptRef.current.projection.activeAssistantId !== null;
    transcriptRef.current.projection = closeThreadProjectionAnswer(transcriptRef.current.projection);
    return hadActiveAssistant;
  }, []);

  const applyPendingStreamEvents = useCallback(
    (prev: UIMessage[], events: PendingStreamEvent[]): UIMessage[] => {
      transcriptRef.current.projection = { ...transcriptRef.current.projection, messages: prev };
      for (let index = 0; index < events.length; index++) {
        const event = events[index];
        const chunks = [event.text];
        const parts = [event];
        const members = event.turn.turnSeq === undefined ? [] : [event.turn.turnSeq];
        let turn = event.turn;
        while (index + 1 < events.length) {
          const nextEvent = events[index + 1];
          if (nextEvent.kind !== event.kind
            || nextEvent.turn.turnId !== event.turn.turnId
            || nextEvent.turn.turnPhase !== event.turn.turnPhase
            || nextEvent.streamId !== event.streamId
            || (nextEvent.kind === "delta" && event.kind === "delta"
              && (nextEvent.source !== event.source
                || !sameResponseSources(nextEvent.responseSources, event.responseSources)
                || !sameStringArray(nextEvent.responseInputIds, event.responseInputIds)))) break;
          chunks.push(nextEvent.text);
          parts.push(nextEvent);
          if (nextEvent.turn.turnSeq !== undefined) members.push(nextEvent.turn.turnSeq);
          turn = { ...turn, ...nextEvent.turn };
          index++;
        }
        const text = chunks.join("");
        const projectedEvent: ThreadProjectionEvent = event.kind === "delta"
          ? {
              event: "delta",
              chat_id: chatId ?? "",
              text,
              turn_id: turn.turnId,
              turn_phase: turn.turnPhase,
              turn_seq: turn.turnSeq,
              source: event.source,
              response_sources: event.responseSources,
              response_input_ids: event.responseInputIds,
              stream_id: event.streamId,
            }
          : {
              event: "reasoning_delta",
              chat_id: chatId ?? "",
              text,
              turn_id: turn.turnId,
              turn_phase: turn.turnPhase,
              turn_seq: turn.turnSeq,
            };
        projectedEvent.stream_id = event.streamId;
        if (turn.turnId && members.length) {
          const ranges: Array<[number, number]> = [];
          for (const seq of members) {
            const last = ranges[ranges.length - 1];
            if (last && last[1] + 1 === seq) last[1] = seq;
            else ranges.push([seq, seq]);
          }
          projectedEvent.projection_receipts = [{ turn_id: turn.turnId, ranges }];
        }
        const contributions = parts.map((part) => ({
          ...projectedEvent, text: part.text, turn_id: part.turn.turnId, turn_phase: part.turn.turnPhase,
          turn_seq: part.turn.turnSeq, stream_id: part.streamId, projection_receipts: undefined,
        }));
        transcriptRef.current.project(projectedEvent, {
          createId: () => crypto.randomUUID(), now: Date.now(), startSeq: event.turn.turnSeq, contributions,
        });
      }
      return transcriptRef.current.messages;
    },
    [chatId],
  );

  const publishStreamBatch = useCallback((events: PendingStreamEvent[]) => {
    setMessages((prev) => applyPendingStreamEvents(prev, events));
  }, [applyPendingStreamEvents, setMessages]);
  const { enqueue: enqueueStreamEvent, drain: drainStreamEvents, discard: discardStreamEvents } = useStreamBatch(publishStreamBatch);

  const applyStreamError = useCallback((err: StreamError) => {
    // One multiplexed client serves every thread. A correlated send fault
    // belongs only to its target chat. An uncorrelated transport close can
    // still be shown in the mounted thread, but cannot roll back any turn.
    if (!chatId || (err.chatId && err.chatId !== chatId)) return;
    setStreamError(err);
    if (err.kind === "model_request_failed") return;
    if (!err.turnId) return;

    const rejectedTurnId = err.turnId;
    discardStreamEvents((event) => event.turn.turnId === rejectedTurnId);
    transcriptRef.current.sideChannelTurnIds.delete(rejectedTurnId);
    setMessages((prev) => {
      const rejectedRows = prev.filter((message) => message.turnId === rejectedTurnId);
      if (rejectedRows.length === 0) return prev;
      const rejectedIds = new Set(rejectedRows.map((message) => message.id));
      const rejectedSegments = new Set(
        rejectedRows
          .map((message) => message.activitySegmentId)
          .filter((segmentId): segmentId is string => typeof segmentId === "string"),
      );
      const projection = transcriptRef.current.projection;
      const closedAssistantIds = new Set(projection.closedAssistantIds);
      for (const id of rejectedIds) closedAssistantIds.delete(id);
      const nextMessages = prev.flatMap<UIMessage>((message) => {
        if (message.turnId !== rejectedTurnId) return [message];
        if (message.role !== "user") return [];
        return [{
          ...message,
          deliveryStatus: "failed" as const,
          deliveryErrorKind: err.kind,
          deliveryErrorDetail: err.kind === "turn_rejected" ? err.detail : undefined,
        }];
      });
      transcriptRef.current.projection = {
        ...projection,
        messages: nextMessages,
        activeAssistantId: projection.activeAssistantId
          && rejectedIds.has(projection.activeAssistantId)
          ? null
          : projection.activeAssistantId,
        closedAssistantIds,
        activitySegmentId: projection.activitySegmentId
          && rejectedSegments.has(projection.activitySegmentId)
          ? null
          : projection.activitySegmentId,
        fileEditSegmentId: projection.fileEditSegmentId
          && rejectedSegments.has(projection.fileEditSegmentId)
          ? null
          : projection.fileEditSegmentId,
      };
      transcriptRef.current.rejectTurn(rejectedTurnId);
      setExecSourceMessages(nextMessages);
      return nextMessages;
    });
  }, [chatId, discardStreamEvents, setMessages]);

  const recallTurn = useCallback((turnId: string) => {
    discardStreamEvents((event) => event.turn.turnId === turnId);
    sendingTurnIdsRef.current.delete(turnId);
    transcriptRef.current.sideChannelTurnIds.delete(turnId);
    setStreamError((current) => (current?.turnId === turnId ? null : current));
    setMessages((prev) => {
      const removedRows = prev.filter((message) => message.turnId === turnId);
      if (removedRows.length === 0) return prev;
      const removedIds = new Set(removedRows.map((message) => message.id));
      const removedSegments = new Set(
        removedRows
          .map((message) => message.activitySegmentId)
          .filter((segmentId): segmentId is string => typeof segmentId === "string"),
      );
      const projection = transcriptRef.current.projection;
      const closedAssistantIds = new Set(projection.closedAssistantIds);
      for (const id of removedIds) closedAssistantIds.delete(id);
      const nextMessages = prev.filter((message) => message.turnId !== turnId);
      transcriptRef.current.projection = {
        ...projection,
        messages: nextMessages,
        activeAssistantId:
          projection.activeAssistantId && removedIds.has(projection.activeAssistantId)
            ? null
            : projection.activeAssistantId,
        closedAssistantIds,
        activitySegmentId:
          projection.activitySegmentId && removedSegments.has(projection.activitySegmentId)
            ? null
            : projection.activitySegmentId,
        fileEditSegmentId:
          projection.fileEditSegmentId && removedSegments.has(projection.fileEditSegmentId)
            ? null
            : projection.fileEditSegmentId,
      };
      transcriptRef.current.rejectTurn(turnId);
      if (messageCacheKey) messageCache?.set(messageCacheKey, transcriptRef.current.save());
      setExecSourceMessages(nextMessages);
      return nextMessages;
    });
  }, [discardStreamEvents, messageCache, messageCacheKey, setMessages]);

  useEffect(() => client.onError(applyStreamError), [applyStreamError, client]);

  const flushPendingStreamEvents = useCallback((end?: Extract<ThreadProjectionEvent, { event: "stream_end" }>) => {
    const events = drainStreamEvents();
    if (events.length === 0 && !end) return;
    setMessages((prev) => {
      const nextMessages = events.length > 0 ? applyPendingStreamEvents(prev, events) : prev;
      transcriptRef.current.projection = { ...transcriptRef.current.projection, messages: nextMessages };
      if (end) transcriptRef.current.project(end, {
        createId: () => crypto.randomUUID(), now: Date.now(),
      });
      return transcriptRef.current.messages;
    });
  }, [applyPendingStreamEvents, drainStreamEvents, setMessages]);

  useEffect(() => {
    if (!chatId) return;
    return client.onRunStatus((runChatId, state) => {
      if (runChatId !== chatId) return;
      setRunState(state);
      if (state.active) return;
      clearStop();
      flushPendingStreamEvents();
      setMessages((prev) => {
        const settled = prev.map((message) => (
          message.isStreaming ? { ...message, isStreaming: false } : message
        ));
        transcriptRef.current.projection = resetThreadProjectionCursor(
          transcriptRef.current.projection,
          settled,
        );
        return settled;
      });
    });
  }, [chatId, client, clearStop, flushPendingStreamEvents, setMessages]);

  // Reset local state when switching chats. Do not reset on every
  // ``initialMessages`` update: a brand-new chat can receive an empty/404
  // history response after the optimistic first message has already rendered.
  useEffect(() => {
    transcriptRef.current = createTranscript(initialMessages, messageCacheKey ? messageCache?.get(messageCacheKey) : undefined, historyKey, temporary);
    sendingTurnIdsRef.current = new Set(
      transcriptRef.current.messages
        .filter((m) => m.role === "user" && m.deliveryStatus === "sending" && m.turnId)
        .map((m) => m.turnId!),
    );
    setMessages(transcriptRef.current.messages);
    setExecSourceMessages(transcriptRef.current.messages);
    setMessageScope({ chatId, historyKey, client });
    setRunState(chatId ? client.getRunState(chatId) : null);
    setStreamError(null);
    setRetryStatus(null);
    setGoalState(chatId ? client.getGoalState(chatId) : undefined);
    setRecoveryState(null);
    drainStreamEvents();
  }, [chatId, client, historyKey, messageCacheKey, temporary, drainStreamEvents, setMessages]);

  useEffect(() => {
    if (!chatId || (!hasPendingToolCalls && !initialStreaming)) return;
    client.restorePendingRun(chatId, historyRunGenerationRef.current.generation, historyActiveTurnId);
  }, [chatId, client, hasPendingToolCalls, historyActiveTurnId, initialStreaming]);

  const applyProjectionEvent = useCallback((
    event: ThreadProjectionEvent,
    options?: { sideChannel?: boolean },
  ) => {
    setMessages((prev) => {
      transcriptRef.current.projection = { ...transcriptRef.current.projection, messages: prev };
      const next = transcriptRef.current.project(event, { createId: () => crypto.randomUUID(), now: Date.now(),
        sideChannel: options?.sideChannel });
      if (event.event === "message" && event.tool_events?.some((tool) => (
        (tool.name === "exec" || (tool as { function?: { name?: unknown } }).function?.name === "exec")
        && tool.phase === "end" && typeof tool.result === "string"
        && tool.result.endsWith("\nInitial wait ended; session remains active.")
      ))) setExecSourceMessages(next);
      return next;
    });
  }, [setMessages]);

  const olderReadRef = useRef<{
    owner: ThreadTranscript; read: ThreadRead; controller: AbortController;
  } | null>(null);
  const cancelOlderRead = useCallback(() => {
    const pending = olderReadRef.current;
    if (!pending) return;
    olderReadRef.current = null;
    pending.controller.abort();
    pending.owner.finishRead(pending.read);
    if (transcriptRef.current === pending.owner) publishHistory();
  }, [publishHistory]);
  const detailRequestsRef = useRef(new WeakMap<ThreadTranscript, Map<string, Promise<{ ref: string; events: ThreadProjectionEvent[] } | null>>>());
  const reconcileCanonical = useCallback((generation: number, canonical: ReturnType<typeof persistedCanonicalRunState>, accepted: boolean) => {
    if (!chatId) return;
    const settle = !canonical.snapshot.hasPendingToolCalls
      && client.canReconcileCanonicalCompletion(chatId, generation, canonical.completedTurnIds, canonical.snapshot);
    if (accepted && settle && client.reconcileCanonicalCompletion(chatId, generation,
      canonical.completedTurnIds, canonical.snapshot)) {
      setRetryStatus(null);
    } else client.fenceCanonicalCompletedTurns(chatId, canonical.completedTurnIds);
  }, [chatId, client]);
  const settleFragment = useCallback((owner: ThreadTranscript) => {
    if (!chatId || !owner.fragmentCompletedTurnIds.length) return;
    client.settleCompletedRunLifecycle(chatId, owner.fragmentCompletedTurnIds);
    if (!client.getRunState(chatId)?.active) setRetryStatus(null);
  }, [chatId, client]);

  const reconnectBoundary = useRef<{ owner: ThreadTranscript; revision: number } | null>(null);
  const invalidatedRead = useRef<{ owner: ThreadTranscript; read: ThreadRead } | null>(null);
  const resetHistory = useCallback(() => {
    drainStreamEvents();
    cancelOlderRead();
    const owner = new ThreadTranscript();
    transcriptRef.current = owner;
    sendingTurnIdsRef.current.clear();
    // A live tail can arrive before React starts the replacement HTTP read.
    // Its baseline is the empty transcript at the ordered WS boundary.
    invalidatedRead.current = { owner, read: owner.begin("initial") };
    setMessages(owner.messages);
    setExecSourceMessages(owner.messages);
    setLiveInputs(null);
    setRetryStatus(null);
    setRecoveryState(null);
    setGoalState(undefined);
    setStreamError(null);
    return owner;
  }, [cancelOlderRead, drainStreamEvents, setMessages]);
  const invalidateHistory = useCallback(() => {
    resetHistory();
    refreshHistory();
  }, [resetHistory, refreshHistory]);

  useEffect(() => {
    if (chatId || !historyChatId) return;
    return client.onChat(historyChatId, (event) => {
      if (event.event === "history_invalidated") invalidateHistory();
    });
  }, [chatId, client, historyChatId, invalidateHistory]);

  useEffect(() => {
    if (!historyKey) return;
    const controller = new AbortController();
    const generation = chatId ? client.getRunGeneration(chatId) : 0;
    let disposed = false;
    let superseded = false;
    let publishing = false;
    const startRevision = transcriptRef.current.liveRevision;
    const install = (body: Awaited<ReturnType<typeof fetchWebuiThread>>, ownRead: boolean, seed = false) => {
      if (disposed || (ownRead && (superseded || transcriptRef.current !== readOwner))) return;
      flushPendingStreamEvents();
      const previous = transcriptRef.current;
      const pageGeneration = body?.page?.history_generation;
      const changed = pageGeneration && previous.paging.historyGeneration && pageGeneration !== previous.paging.historyGeneration;
      const owner = changed ? resetHistory() : previous;
      const decision = invalidatedRead.current?.owner === owner ? invalidatedRead.current.read
        : ownRead ? read : owner.begin(seed ? "initial" : "latest");
      const canonical = body ? persistedCanonicalRunState(body) : null;
      const accepted = owner.accept(body, decision);
      if (changed && accepted) {
        // The response identifies the replacement; it is not the WS ordering boundary.
        // Replay only newer contributions, against the page's installed receipts.
        const boundary = reconnectBoundary.current;
        previous.replayLiveAfter(boundary?.owner === previous ? boundary.revision : startRevision, owner);
      }
      if (accepted) {
        invalidatedRead.current = null;
        reconnectBoundary.current = null;
      }
      // Commit the received owner before cache listeners/ledger callbacks can reenter.
      setMessages(owner.messages);
      setExecSourceMessages(owner.messages);
      if (accepted) messageCache?.set(historyKey, owner.save());
      if (ownRead) {
        publishing = true;
        if (body) webuiThreadCache.set(historyKey, body);
        else webuiThreadCache.delete(historyKey);
        publishing = false;
      }
      if (chatId && canonical && (ownRead || !seed)) {
        if (body?.page?.record_range) {
          if (accepted) settleFragment(owner);
        } else if (!owner.hasPendingFragmentGap) {
          // A published reconnect page supersedes this owner's shared read.
          // The owner must reconcile its completion facts after that handoff too.
          reconcileCanonical(generation, canonical, accepted);
        }
      }
    };
    const cached = webuiThreadCache.get(historyKey);
    if (cached && transcriptRef.current.paging.version === 0) install(cached, false, true);
    // A restored projection or cached seed already has history. Revalidate it
    // as latest so a safe disjoint window can replace its durable baseline.
    const readOwner = transcriptRef.current;
    const read = readOwner.begin(readOwner.paging.version > 0 ? "latest" : "initial");
    publishHistory();
    const unsubscribe = webuiThreadCache.subscribe(historyKey, (body) => {
      if (publishing) return;
      superseded = true;
      controller.abort();
      cancelOlderRead();
      install(body, false);
    });
    void fetchLatestWebuiThread(client, getToken(), historyKey, chatId, controller.signal)
      .then((body) => install(body, true))
      .catch((error: unknown) => {
        if (disposed || superseded || controller.signal.aborted || transcriptRef.current !== readOwner) return;
        if (error instanceof ApiError && error.status === 404) install(null, true);
        else { readOwner.finishRead(read, (error as Error).message); publishHistory(); }
      });
    return () => { disposed = true; controller.abort(); cancelOlderRead(); unsubscribe(); };
  }, [cancelOlderRead, chatId, client, flushPendingStreamEvents, getToken, historyKey, messageCache, publishHistory, reconcileCanonical, refreshSeq, resetHistory, setMessages, settleFragment]);

  const loadOlder = useCallback(async () => {
    const owner = transcriptRef.current;
    const before = owner.paging.beforeCursor;
    if (!historyKey || !before || !owner.paging.hasMoreBefore || owner.paging.loadingOlder) return;
    const read = owner.begin("older");
    const controller = new AbortController();
    const operation = { owner, read, controller };
    olderReadRef.current = operation;
    publishHistory();
    try {
      while (true) {
        const body = await fetchWebuiThread(getToken(), historyKey, {
          before: operation.read.before!, limit: 120, signal: controller.signal,
        });
        if (olderReadRef.current !== operation || transcriptRef.current !== owner) return;
        if (body?.page?.history_generation && owner.paging.historyGeneration && body.page.history_generation !== owner.paging.historyGeneration) {
          // A non-latest page cannot replace the current owner's baseline.
          owner.finishRead(operation.read);
          publishHistory();
          refreshHistory();
          return;
        }
        flushPendingStreamEvents();
        const previousContent = historyContentSnapshot(owner.messages, owner.paging.forkBoundaryMessageCount);
        const accepted = owner.accept(body, operation.read);
        const needsContent = accepted && owner.paging.hasMoreBefore
          && (owner.hasPendingFragmentGap
            || sameHistoryContent(previousContent, historyContentSnapshot(owner.messages, owner.paging.forkBoundaryMessageCount)));
        // Keep one pull pending across bookkeeping pages and staged fragments.
        // Begin the continuation before publishing accept()'s intermediate state.
        if (needsContent) operation.read = owner.begin("older");
        setMessages(owner.messages);
        setExecSourceMessages(owner.messages);
        if (accepted) {
          messageCache?.set(historyKey, owner.save());
          settleFragment(owner);
        }
        if (!needsContent) break;
      }
    } catch (error) {
      if (olderReadRef.current === operation && transcriptRef.current === owner) {
        owner.finishRead(operation.read, (error as Error).message);
        publishHistory();
      }
    } finally {
      if (olderReadRef.current === operation) olderReadRef.current = null;
    }
  }, [chatId, client, flushPendingStreamEvents, getToken, historyKey, messageCache, publishHistory, refreshHistory, setMessages, settleFragment]);

  useEffect(() => {
    const bridging = transcriptRef.current.hasPendingFragmentGap;
    if (historyKey && historyState.version > 0 && historyState.hasMoreBefore
      && !historyState.loading && !historyState.loadingOlder && !historyState.olderError
      && (bridging || (messages.length === 0 && !historyState.error))) void loadOlder();
  }, [historyKey, historyState, loadOlder, messages.length]);

  const loadTraceDetails = useCallback(async (refs: string[]) => {
    const owner = transcriptRef.current;
    if (!historyKey) return [];
    let requests = detailRequestsRef.current.get(owner);
    if (!requests) {
      requests = new Map();
      detailRequestsRef.current.set(owner, requests);
    }
    const ownerRequests = requests;
    const details = await Promise.all(refs.map((ref) => {
      const id = `${historyKey}:${ref}`;
      const existing = ownerRequests.get(id);
      if (existing) return existing;
      const request = fetchWebuiThreadTraceDetail(getToken(), historyKey, ref).then((detail) => {
        if (transcriptRef.current !== owner) return null;
        flushPendingStreamEvents();
        owner.expandDetail(ref, detail.events);
        setMessages(owner.messages);
        setExecSourceMessages(owner.messages);
        return { ref, events: detail.events };
      }).catch((error: unknown) => {
        if (transcriptRef.current !== owner) return null;
        throw error;
      }).finally(() => ownerRequests.delete(id));
      ownerRequests.set(id, request);
      return request;
    }));
    return details.filter((detail) => detail !== null);
  }, [flushPendingStreamEvents, getToken, historyKey, setMessages]);

  useEffect(() => {
    if (!chatId) return;

    // A request may start before its acceptance frame reaches this tab.
    const startedInputs = new Set<string>();
    const notifyFailure = (failure: { failure_kind?: string; failure_error_kind?: string }) => {
      const emptyFinal = emptyFinalMessageKey(failure.failure_error_kind);
      const message = failure.failure_kind === "model"
        ? emptyFinal ? i18n.t(emptyFinal) : resolveModelRequestFailureCopy({ errorKind: failure.failure_error_kind }, i18n.t).title
        : nonModelFailureLine(failure.failure_kind, i18n.resolvedLanguage ?? i18n.language);
      showToast?.({ tone: "error", message });
    };
    const handle = (ev: InboundEvent) => {
      if (ev.event === "history_invalidated") {
        startedInputs.clear();
        invalidateHistory();
        return;
      }
      if (ev.event === "turn_failure_notice") {
        notifyFailure(ev);
        return;
      }
      if (ev.event === "error") {
        if (ev.detail === "message_too_big") {
          applyStreamError({
            kind: "message_too_big",
            chatId,
            turnId: ev.turn_id,
          });
        } else if (ev.detail === "workspace_scope_rejected") {
          applyStreamError({
            kind: "workspace_scope_rejected",
            reason: ev.reason,
            chatId,
            turnId: ev.turn_id,
          });
        } else if (ev.turn_id) {
          applyStreamError({
            kind: "turn_rejected",
            detail: ev.detail,
            reason: ev.reason,
            chatId,
            turnId: ev.turn_id,
          });
        }
        return;
      }
      const turnId = eventTurnId(ev);
      if (turnId && sendingTurnIdsRef.current.has(turnId)) {
        sendingTurnIdsRef.current.delete(turnId);
        setMessages((prev) => transitionTurnDelivery(prev, turnId, "accepted"));
      }
      if ((ev.event === "message_accepted" || ev.event === "user_message") && ev.waiting_for_model === true) {
        const id = ev.event === "user_message" ? ev.input_id : `user:${ev.turn_id}`;
        if (id && !startedInputs.has(id)) {
          setLiveInputs((prev) => {
            const current = prev?.chatId === chatId && prev.client === client ? prev : null;
            return { chatId, client, waiting: new Set([...(current?.waiting ?? []), id]), consumed: new Set() };
          });
        }
      }
      if (ev.event === "message_accepted") {
        if (ev.media_urls?.length) {
          setMessages((prev) => prev.map((message) => (
            message.role === "user" && message.turnId === ev.turn_id
              ? { ...message, media: ev.media_urls }
              : message
          )));
        }
        return;
      }
      if (ev.event === "user_message") {
        flushPendingStreamEvents();
        applyProjectionEvent(ev);
        return;
      }
      if (ev.event === "model_request") {
        if (ev.phase === "started" && Array.isArray(ev.response_input_ids)) {
          const ids = ev.response_input_ids;
          ids.forEach((id) => startedInputs.add(id));
          setLiveInputs((prev) => {
            if (prev?.chatId !== chatId || prev.client !== client) return prev;
            const consumed = new Set(ids.filter((id) => prev.waiting.has(id)));
            if (!consumed.size) return prev;
            return { ...prev, waiting: new Set([...prev.waiting].filter((id) => !consumed.has(id))), consumed };
          });
        }
        flushPendingStreamEvents();
        applyProjectionEvent(ev);
        return;
      }
      const sideChannelEvent = isSideChannelEvent(ev);
      if (ev.event === "context_compaction") {
        flushPendingStreamEvents();
        closeActiveAssistantStream();
        clearActivitySegment();
        const previous = transcriptRef.current.messages.find((row) => row.id === `compaction-${ev.compaction_id}`);
        if (acceptsCompactionPhase(previous?.compaction?.phase, ev.phase)) applyProjectionEvent(ev);
        return;
      }
      if (
        ev.event === "delta"
        || ev.event === "message"
        || ev.event === "file_edit"
        || ev.event === "reasoning_delta"
        || ev.event === "stream_end"
      ) setRetryStatus(null);
      if ((ev.event === "delta" || ev.event === "reasoning_delta") && ev.text_from_seq !== undefined) {
        // A cumulative attach frame replaces the prefix, never batch it with incremental text.
        flushPendingStreamEvents();
        applyProjectionEvent(ev);
        return;
      }
      if (ev.event === "delta") {
        if (transcriptRef.current.represented(ev)) return;
        const chunk = typeof ev.text === "string" ? ev.text : "";
        if (!chunk) return;
        enqueueStreamEvent({
          kind: "delta",
          text: chunk,
          turn: turnFieldsFromEvent(ev, "answer"),
          streamId: ev.stream_id,
          source: ev.source,
          responseSources: ev.response_sources,
          responseInputIds: ev.response_input_ids,
        });
        return;
      }

      if (ev.event === "reasoning_delta") {
        if (transcriptRef.current.represented(ev)) return;
        const chunk = ev.text;
        if (!chunk) return;
        enqueueStreamEvent({
          kind: "reasoning",
          text: chunk,
          turn: turnFieldsFromEvent(ev, "reasoning"),
          streamId: ev.stream_id,
        });
        return;
      }

      if (ev.event === "stream_end") {
        if (transcriptRef.current.represented(ev)) return;
        flushPendingStreamEvents(ev);
        if (ev.resuming) {
          return;
        }
        // ``stream_end`` closes the current answer segment, not the turn.
        // Tools and follow-up model segments may still arrive before the
        // definitive ``turn_end`` event.
        return;
      }

      flushPendingStreamEvents();

      if (ev.event === "reasoning_end") {
        applyProjectionEvent(ev);
        return;
      }

      if (ev.event === "goal_state") {
        setGoalState(ev.goal_state);
        return;
      }

      if (ev.event === "goal_status") {
        if (ev.status === "running") setStreamError(null);
        else setRetryStatus(null);
        return;
      }

      if (ev.event === "retry_status") {
        const activeTurnId = client.getRunTurnId(chatId);
        if (ev.turn_id && activeTurnId && ev.turn_id !== activeTurnId) return;
        if (ev.state === "recovered" || ev.state === "cleared") {
          setRetryStatus(null);
        } else {
          const retryAfterSeconds =
            typeof ev.retry_after_s === "number" &&
            Number.isFinite(ev.retry_after_s) &&
            ev.retry_after_s >= 0
              ? ev.retry_after_s
              : undefined;
          setRetryStatus({
            state: ev.state,
            attempt: ev.attempt,
            error_kind: ev.error_kind,
            ...(typeof ev.max_attempts === "number"
              ? { max_attempts: ev.max_attempts }
              : {}),
            ...(retryAfterSeconds !== undefined
              ? { next_retry_at: Date.now() / 1000 + retryAfterSeconds }
              : {}),
            ...(ev.turn_id ? { turn_id: ev.turn_id } : {}),
          });
        }
        return;
      }

      if (ev.event === "turn_end") {
        if (!sideChannelEvent && (ev.outcome === "cancelled" || ev.outcome === "failed" || ev.outcome === "interrupted")) {
          setLiveInputs(null);
        }
        if (typeof ev.turn_id === "string") transcriptRef.current.sideChannelTurnIds.delete(ev.turn_id);
        if ("goal_state" in ev && ev.goal_state != null && typeof ev.goal_state === "object") {
          setGoalState(ev.goal_state);
        }
        setRetryStatus(null);
        if (ev.outcome === "failed" && ev.failure_kind !== "model") notifyFailure(ev);
        const modelRequestFailed = ev.outcome === "failed" && ev.failure_kind === "model";
        const failureAttempts =
          typeof ev.failure_attempts === "number"
          && Number.isInteger(ev.failure_attempts)
          && ev.failure_attempts > 0
            ? ev.failure_attempts
            : undefined;
        const modelFailure = modelRequestFailed
          ? {
              kind: "model_request_failed" as const,
              chatId,
              ...(ev.turn_id ? { turnId: ev.turn_id } : {}),
              ...(typeof ev.failure_error_kind === "string"
                ? { errorKind: ev.failure_error_kind }
                : {}),
              ...(failureAttempts !== undefined ? { attempts: failureAttempts } : {}),
            }
          : null;
        // Recovery decides whether an image failure needs an action card or just a toast.
        if (modelFailure && !isImageRequestFailure(modelFailure.errorKind)) setStreamError(modelFailure);
        applyProjectionEvent(ev, { sideChannel: sideChannelEvent });
        playTurnCompleteSound();
        onTurnEnd?.();
        return;
      }

      if (ev.event === "recovery_state") {
        const next: RecoveryState = {
          status: ev.status,
          recovery_id: ev.recovery_id,
          ...(ev.reason ? { reason: ev.reason } : {}),
          ...(typeof ev.attempts === "number" ? { attempts: ev.attempts } : {}),
          ...(typeof ev.can_continue === "boolean"
            ? { can_continue: ev.can_continue }
            : {}),
          ...(typeof ev.failure_error_kind === "string"
            ? { failure_error_kind: ev.failure_error_kind }
            : {}),
          ...(typeof ev.failure_provider === "string"
            ? { failure_provider: ev.failure_provider }
            : {}),
          ...(typeof ev.failure_model === "string"
            ? { failure_model: ev.failure_model }
            : {}),
          ...(typeof ev.failure_detail === "string"
            ? { failure_detail: ev.failure_detail }
            : {}),
          ...(typeof ev.reply_preserved === "boolean"
            ? { reply_preserved: ev.reply_preserved }
            : {}),
        };
        const inputRejected = ev.status === "recovered" && ev.reason === "input_rejected";
        setRecoveryState(inputRejected ? null : next);
        if (inputRejected) {
          setStreamError({ kind: "model_request_failed", chatId, errorKind: next.failure_error_kind });
        } else if (ev.reason === "model_request_failed" || ev.status === "resuming") {
          setStreamError(null);
        }
        if (
          ev.status === "awaiting_user"
          || ev.status === "recovered"
          || ev.status === "failed"
        ) {
          setRetryStatus(null);
          drainStreamEvents();
          closeActiveAssistantStream();
          clearActivitySegment();
        }
        return;
      }

      if (ev.event === "attached") {
        setRecoveryState(ev.recovery_state?.reason === "input_rejected" ? null : ev.recovery_state ?? null);
        if (
          ev.recovery_state?.reason === "model_request_failed"
          || ev.recovery_state?.status === "resuming"
        ) {
          setStreamError(null);
        }
        if (
          ev.recovery_state?.status === "awaiting_user"
          || ev.recovery_state?.status === "failed"
        ) {
          drainStreamEvents();
          closeActiveAssistantStream();
          clearActivitySegment();
        }
        return;
      }

      if (ev.event === "message") {
        applyProjectionEvent(ev, { sideChannel: sideChannelEvent });
        if (sideChannelEvent && typeof ev.turn_id === "string") {
          transcriptRef.current.sideChannelTurnIds.delete(ev.turn_id);
        }
        return;
      }
      if (ev.event === "file_edit") {
        applyProjectionEvent(ev);
        return;
      }
    };

    let lastReply: ReplyBoundary | undefined;
    const taintedStreams = new Set<string>();
    const taintStreamingRows = () => {
      for (const row of transcriptRef.current.messages) {
        if (row.role !== "assistant" || !row.isStreaming) continue;
        const key = replyStreamKey(row.turnId, row.streamId);
        if (key) taintedStreams.add(key);
      }
    };
    const unsubStatus = client.onStatus((status) => {
      if (status !== "open") {
        lastReply = undefined;
        clearStop();
        setLiveInputs(null);
        flushPendingStreamEvents();
        taintStreamingRows();
        const owner = transcriptRef.current;
        reconnectBoundary.current = { owner, revision: owner.liveRevision };
      }
    });
    const unsub = client.onTranscript(chatId, (event) => {
      if (isReplyBoundary(event)) lastReply = event;
      else if (event.event === "history_invalidated") {
        lastReply = undefined;
        taintedStreams.clear();
      } else if (event.event === "turn_end") {
        if (!event.turn_id || lastReply?.turn_id === event.turn_id) lastReply = undefined;
        if (event.turn_id) {
          const prefix = `${event.turn_id}\0`;
          for (const key of taintedStreams) if (key.startsWith(prefix)) taintedStreams.delete(key);
        }
      }
      handle(event);
    }, (turnId, disconnected) => receivedTurnReply(turnId, lastReply, (end) => {
      const key = replyStreamKey(end.turn_id, end.stream_id);
      if (key && (taintedStreams.has(key) || disconnected?.has(key))) return;
      return mountedStreamText(transcriptRef.current.messages, end);
    }), (turnId) => mountedTurnPrompt(transcriptRef.current.messages, turnId));
    return () => {
      unsubStatus();
      unsub();
      setLiveInputs(null);
      // Navigation may happen before the throttled paint. Snapshot the pending
      // deltas synchronously while they still belong to this subscription.
      const pending = drainStreamEvents();
      const snapshot = pending.length > 0
        ? applyPendingStreamEvents(messagesRef.current, pending)
        : messagesRef.current;
      onStreamDetach?.(snapshot);
      if (pending.length > 0) setMessages(snapshot);
      if (messageCacheKey) messageCache?.set(messageCacheKey, transcriptRef.current.save());
    };
  }, [
    applyProjectionEvent,
    applyPendingStreamEvents,
    applyStreamError,
    chatId,
    closeActiveAssistantStream,
    client,
    clearStop,
    clearActivitySegment,
    drainStreamEvents,
    flushPendingStreamEvents,
    isSideChannelEvent,
    i18n,
    showToast,
    onTurnEnd,
    onStreamDetach,
    messageCache,
    messageCacheKey,
    invalidateHistory,
    enqueueStreamEvent,
    setMessages,
  ]);

  const send = useCallback(
    (content: string, images?: SendAttachment[], options?: SendOptions) => {
      if (!chatId) return null;
      const hasAttachments = !!images && images.length > 0;
      // Text is optional when files are attached — the agent will still see
      // them via ``media`` paths.
      if (!hasAttachments && !content.trim()) return null;

      setStreamError(null);
      const sideChannel = options?.sideChannel === true;
      const finalizeActiveTurn = options?.finalizeActiveTurn === true;
      const continueActiveTurn = options?.continueActiveTurn === true;
      const outboundContent = options?.quotedContext
        ? formatQuotedUserMessage(content, options.quotedContext)
        : content;
      flushPendingStreamEvents();
      if (finalizeActiveTurn) {
        client.finishRunLocally(chatId);
        setRetryStatus(null);
      }
      const turnId = crypto.randomUUID();
      const userMessageId = crypto.randomUUID();
      if (sideChannel) transcriptRef.current.sideChannelTurnIds.add(turnId);
      const previews = hasAttachments ? images!.map(({ preview }) => (
        preview.kind === "video" && preview.url?.startsWith("data:")
          ? { kind: preview.kind, name: preview.name }
          : preview
      )) : undefined;
      setMessages((prev) => {
        let projection = { ...transcriptRef.current.projection, messages: prev };
        if ((!sideChannel && !continueActiveTurn) || finalizeActiveTurn) {
          projection = resetThreadProjectionCursor(projection, prev);
        } else if (continueActiveTurn) {
          // Guidance belongs to the active backend turn. Preserve the answer
          // cursor so its resuming stream_end can finalize the text already
          // shown before the new user row, while starting fresh activity after it.
          projection = clearThreadProjectionActivity(projection);
        }
        const base = finalizeActiveTurn ? finalizeStreamedTurn(prev) : prev;
        sendingTurnIdsRef.current.add(turnId);
        const next: UIMessage[] = [
          ...base,
          {
            id: userMessageId,
            inputId: `user:${turnId}`,
            role: "user" as const,
            content: outboundContent,
            turnId,
            turnPhase: "user",
            turnSeq: 0,
            deliveryStatus: "sending" as const,
            createdAt: Date.now(),
            ...(previews ? { media: previews } : {}),
            ...(options?.cliApps?.length ? { cliApps: options.cliApps } : {}),
            ...(options?.mcpPresets?.length ? { mcpPresets: options.mcpPresets } : {}),
            ...(options?.sessionMentions?.length
              ? { sessionMentions: options.sessionMentions }
              : {}),
            },
        ];
        transcriptRef.current.projection = { ...projection, messages: next };
        transcriptRef.current.registerInput(next[next.length - 1]);
        return next;
      });
      const wireMedia = hasAttachments ? images!.map((i) => i.media) : undefined;
      const clientOptions = {
        ...options,
        turnId,
        ...((sideChannel || continueActiveTurn) ? { startsNewRun: false } : {}),
      };
      delete clientOptions.quotedContext;
      delete clientOptions.sideChannel;
      delete clientOptions.finalizeActiveTurn;
      delete clientOptions.continueActiveTurn;
      const delivery = options?.userShell
        ? client.sendUserShellCommand(chatId, outboundContent, clientOptions)
        : wireMedia?.length
          ? client.sendAttachments(chatId, outboundContent, wireMedia, clientOptions)
          : undefined;
      if (!delivery && client.sendMessage(chatId, outboundContent, undefined, clientOptions) === false) return null;
      // Every caller may keep this promise to retain its draft until accepted.
      // Also observe it here for queued/landing sends without an active composer.
      void delivery?.catch(() => {});
      return { turnId, sideChannel, delivery };
    },
    [chatId, clearActivitySegment, client, flushPendingStreamEvents, setMessages],
  );

  const stop = useCallback(() => {
    if (!chatId || client.status !== "open" || stopTimer.current !== null || !client.getRunState(chatId).active) return;
    if (!client.sendMessage(chatId, "/stop")) return;
    // The command is fire-and-forget. Allow retry if no terminal update arrives,
    // but never retire the run or advance its queue on a local timer.
    stopTimer.current = setTimeout(clearStop, 5_000);
    setStopPending(true);
  }, [chatId, client, clearStop]);

  const transcribeAudio = useCallback(
    (dataUrl: string, options?: { durationMs?: number }) =>
      client.transcribeAudio(dataUrl, options),
    [client],
  );

  const recoveryAction = useCallback(async (action: "continue" | "dismiss") => {
    if (!chatId || !recoveryState) return;
    await client.requestMutation(`recovery.${action}`, {
      chat_id: chatId,
      recovery_id: recoveryState.recovery_id,
    });
  }, [chatId, client, recoveryState]);

  const continueRecovery = useCallback(
    () => recoveryAction("continue"),
    [recoveryAction],
  );
  const dismissRecovery = useCallback(
    () => recoveryAction("dismiss"),
    [recoveryAction],
  );

  const visibleMessages = useMemo(() => {
    const inputs = liveInputs?.chatId === messageScope.chatId && liveInputs?.client === messageScope.client
      ? liveInputs : null;
    if (!closedAssistantIds.size && !inputs?.waiting.size && !inputs?.consumed.size) return messages;
    return messages.map((row): UIMessage => {
      if (row.isStreaming && closedAssistantIds.has(row.id)) return { ...row, answerClosed: true };
      if (row.role !== "user" || !row.inputId || !inputs) return row;
      if (inputs.waiting.has(row.inputId)) return { ...row, processingStatus: "pending" };
      if (inputs.consumed.has(row.inputId)) return { ...row, processingStatus: "consumed" };
      return row;
    });
  }, [closedAssistantIds, liveInputs, messageScope, messages]);

  return {
    messages: visibleMessages,
    execSourceMessages,
    modelRequests,
    messagesKey: messageScope.historyKey ?? messageScope.chatId,
    messagesReady: messageScope.chatId === chatId && messageScope.historyKey === historyKey && messageScope.client === client,
    isStreaming,
    stopPending,
    runStartedAt,
    retryStatus,
    goalState,
    recoveryState,
    continueRecovery,
    dismissRecovery,
    send,
    recallTurn,
    transcribeAudio,
    stop,
    history: historyState,
    refreshHistory,
    loadOlder,
    loadTraceDetails,
    streamError,
    dismissStreamError,
  };
}
