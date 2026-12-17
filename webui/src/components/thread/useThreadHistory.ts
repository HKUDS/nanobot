import type { MutableRefObject } from "react";
import { useCallback, useEffect, useMemo, useRef } from "react";
import { usePromptHistory } from "@/hooks/usePromptHistory";
import { execSessionCommands } from "@/components/thread/activity/exec-session-model";
import type { useNanobotStream } from "@/hooks/useNanobotStream";
import type { SearchMessageTarget } from "@/lib/api";
import { projectThreadEvents } from "@/lib/thread-event-projection";
import { projectWebuiThreadMessages } from "@/lib/thread-display-projection";
import type { ThreadMessageCache } from "@/lib/thread-message-cache";
import { useClient } from "@/providers/ClientProvider";

type Stream = ReturnType<typeof useNanobotStream>;

interface ThreadHistoryOptions {
  historyKey: string | null;
  waitingForSession: boolean;
  searchTarget?: SearchMessageTarget;
  messageCacheRef: MutableRefObject<ThreadMessageCache>;
}

/** Publish both windows to search and expand deferred traces in both projections. */
export function useThreadHistory(
  { historyKey, waitingForSession, searchTarget, messageCacheRef }: ThreadHistoryOptions,
  { messages, messagesReady, execSourceMessages, loadTraceDetails: loadBodyTraceDetails, history }: Pick<
    Stream, "messages" | "messagesReady" | "execSourceMessages" | "loadTraceDetails" | "history"
  >,
) {
  const { loading, error: historyError, version: historyVersion, historyGeneration } = history;
  const displayMessages = useMemo(() => projectWebuiThreadMessages(messages), [messages]);
  const initialHistoryLoading = loading || (waitingForSession && !historyError && !displayMessages.length);
  const promptNavigation = usePromptHistory(historyKey, historyVersion, displayMessages, historyGeneration,
    messagesReady && !initialHistoryLoading ? searchTarget : undefined);
  const sessionCommands = useMemo(
    () => messagesReady ? execSessionCommands(execSourceMessages ?? [], promptNavigation.window?.messages ?? []) : new Map<string, string>(),
    [execSourceMessages, messagesReady, promptNavigation.window?.messages],
  );
  const expandNavigationTraceDetail = promptNavigation.expandTraceDetail;
  useEffect(() => {
    if (!historyKey || !messagesReady) return;
    messageCacheRef.current.setLoadedMessages(historyKey, promptNavigation.window
      ? [displayMessages, promptNavigation.window.messages] : [displayMessages]);
  }, [historyKey, messagesReady, displayMessages, promptNavigation.window]);
  useEffect(() => {
    const cache = messageCacheRef.current;
    return () => { if (historyKey) cache.deleteLoadedMessages(historyKey); };
  }, [historyKey]);

  const loadTraceDetails = useCallback(async (refs: string[]) => {
    const details = await loadBodyTraceDetails(refs);
    for (const detail of details) {
      const projected = projectThreadEvents(detail.events);
      expandNavigationTraceDetail(detail.ref, projected);
    }
  }, [expandNavigationTraceDetail, loadBodyTraceDetails]);

  return { displayMessages, initialHistoryLoading, promptNavigation, sessionCommands, loadTraceDetails };
}

export function useThreadHistoryRefresh(
  chatId: string | null,
  historyKey: string | null,
  turnActive: boolean,
  { history, refreshHistory }: Pick<Stream, "history" | "refreshHistory">,
) {
  const { client } = useClient();
  const { loading, error: historyError, hasPendingToolCalls } = history;
  useEffect(() => {
    if (!historyKey || !chatId) return;
    return client.onSessionUpdate((updatedChatId, scope) => {
      if (updatedChatId !== chatId) return;
      if (scope === "metadata" || scope === "subagents") return;
      // A turn-end thread refresh can arrive while the viewport is easing the
      // final layout change. User-driven scrolling already disables following,
      // so keep an active programmatic follow alive across canonical hydration.
      refreshHistory();
    });
  }, [chatId, client, historyKey, refreshHistory]);

  const wasPageHiddenRef = useRef(document.visibilityState === "hidden");
  useEffect(() => {
    const refreshOnReturn = () => {
      if (document.visibilityState === "hidden") {
        wasPageHiddenRef.current = true;
        return;
      }
      if (!wasPageHiddenRef.current) return;
      wasPageHiddenRef.current = false;
      if (!historyKey || !chatId || client.status !== "open" || loading) return;
      if (
        !turnActive
        && !hasPendingToolCalls
        && !client.hasUnsettledRun(chatId)
        && !historyError
      ) {
        return;
      }
      refreshHistory();
    };
    document.addEventListener("visibilitychange", refreshOnReturn);
    return () => document.removeEventListener("visibilitychange", refreshOnReturn);
  }, [
    chatId,
    client,
    hasPendingToolCalls,
    historyKey,
    historyError,
    loading,
    refreshHistory,
    turnActive,
  ]);

  useEffect(() => {
    let refreshOnNextOpen = client.status !== "open";
    return client.onStatus((status) => {
      if (status !== "open") {
        refreshOnNextOpen = true;
        return;
      }
      if (refreshOnNextOpen) refreshHistory();
      refreshOnNextOpen = false;
    });
  }, [client, refreshHistory]);
}
