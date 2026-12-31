import { useCallback, useEffect, useLayoutEffect, useMemo, useReducer, useState, useSyncExternalStore } from "react";
import { useTranslation } from "react-i18next";
import { nonModelFailureLine } from "../../../packages/client-events/turn-failure";
import { hasPendingActivity, ThreadSession } from "@/application/thread/thread-session";
import { useToast } from "@/components/ui/toast";
import { useStreamBatch } from "@/hooks/useStreamBatch";
import { ApiError, fetchWebuiThread, fetchWebuiThreadTraceDetail } from "@/lib/api";
import { fetchLatestWebuiThread } from "@/lib/latest-thread-request";
import { modelFailureLine, resolveModelRequestFailureCopy } from "@/lib/model-request-failure";
import { playTurnCompleteSound } from "@/lib/notification-sound";
import type { ThreadMessageCache } from "@/lib/thread-message-cache";
import type { UIMessage } from "@/lib/types";
import { useClient } from "@/providers/ClientProvider";

export { createSendingMessage } from "@/application/thread/delivery";
export type { SendAttachment, SendOptions } from "@/application/composer/message";

const EMPTY_INITIAL_MESSAGES: UIMessage[] = [];
const EMPTY_COMPLETED_TURN_IDS: readonly string[] = [];

export function useNanobotStream(
  chatId: string | null,
  initialMessages: UIMessage[] = EMPTY_INITIAL_MESSAGES,
  hasPendingToolCalls = false,
  onTurnEnd?: () => void,
  onStreamDetach?: (messages: UIMessage[]) => void,
  completedTurnIds: readonly string[] = EMPTY_COMPLETED_TURN_IDS,
  history?: { key: string | null; cache?: ThreadMessageCache; temporary?: boolean; readOnly?: boolean },
  historyActiveTurnId: string | null = null,
) {
  const { client, getToken } = useClient();
  const { i18n } = useTranslation();
  const showToast = useToast();
  const clock = useStreamBatch();
  const key = history?.key ?? null;
  const cache = history?.cache;
  const temporary = history?.temporary === true;
  const readOnly = history?.readOnly === true;
  // Initial rows seed a new scope. A late hydration hint may restore a run but cannot replace live rows.
  const session = useMemo(() => new ThreadSession({
    client, chatId, clock, initialMessages, cache, temporary, readOnly,
    history: key ? {
      key,
      latest: (signal) => fetchLatestWebuiThread(client, getToken(), key, chatId, signal).catch((error: unknown) => {
        if (error instanceof ApiError && error.status === 404) return null;
        throw error;
      }),
      older: (before, signal) => fetchWebuiThread(getToken(), key, { before, signal, limit: 120 }),
      detail: (ref) => fetchWebuiThreadTraceDetail(getToken(), key, ref),
    } : undefined,
  }), [cache, chatId, client, clock, getToken, key, readOnly, temporary]);

  useLayoutEffect(() => {
    session.effects = {
      onDetach: onStreamDetach,
      onTurnEnd() { playTurnCompleteSound(); onTurnEnd?.(); },
      onFailure(failure) {
        const message = failure.failure_kind === "model"
          ? modelFailureLine(failure.failure_error_kind, i18n)
            ?? resolveModelRequestFailureCopy({ errorKind: failure.failure_error_kind }, i18n.t).title
          : nonModelFailureLine(failure.failure_kind, i18n.resolvedLanguage ?? i18n.language);
        showToast?.({ tone: "error", message });
      },
    };
  }, [session, i18n, showToast, onStreamDetach, onTurnEnd]);

  const { runStore, stops } = client;
  const { active: isStreaming, startedAt: runStartedAt, goalState } = useSyncExternalStore(
    useCallback((notify) => runStore.subscribe(chatId, notify), [chatId, runStore]),
    () => runStore.getSnapshot(chatId),
  );
  const stopPending = useSyncExternalStore(
    useCallback((notify) => stops.subscribe(chatId, notify), [chatId, stops]),
    () => stops.getSnapshot(chatId),
  );
  const initialStreaming = useMemo(() => hasPendingActivity(initialMessages, completedTurnIds), [completedTurnIds, initialMessages]);
  useEffect(() => {
    if (hasPendingToolCalls || initialStreaming) session.restorePending(historyActiveTurnId);
  }, [session, hasPendingToolCalls, historyActiveTurnId, initialStreaming]);

  // Keep stream publications at normal React priority. The previous view remains explicitly scoped
  // until effect cleanup checkpoints its pending frame and the next session attaches.
  const [view, setView] = useState(() => ({ session, snapshot: session.getSnapshot() }));
  useEffect(() => session.attach((snapshot) => {
    setView((previous) => previous.snapshot === snapshot ? previous : { session, snapshot });
  }), [session]);
  // Coalesce refresh requests after the current client dispatch. A new latest reader installed
  // inside onSessionUpdate would receive that very update and invalidate its own request.
  const [refresh, refreshHistory] = useReducer((revision: number) => revision + 1, 0);
  useEffect(() => { if (refresh) session.refreshHistory(); }, [refresh]);
  const transcribeAudio = useCallback((dataUrl: string, options?: { durationMs?: number }) =>
    client.transcribeAudio(dataUrl, options), [client]);

  return {
    ...view.session.getSnapshot(),
    answerStream: view.session.answerStream,
    messagesKey: view.session.messagesKey,
    messagesReady: view.session === session,
    isStreaming, stopPending, runStartedAt, goalState,
    continueRecovery: session.continueRecovery,
    dismissRecovery: session.dismissRecovery,
    send: session.send,
    recallTurn: session.recallTurn,
    transcribeAudio,
    stop: session.stop,
    refreshHistory,
    loadOlder: session.loadOlder,
    loadTraceDetails: session.loadTraceDetails,
    dismissStreamError: session.dismissStreamError,
  };
}
