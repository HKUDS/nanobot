import { type MutableRefObject, useCallback, useEffect, useMemo, useRef } from "react";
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
  const { window, expandTraceDetail } = promptNavigation;
  const sessionCommands = useMemo(
    () => messagesReady ? execSessionCommands(execSourceMessages ?? [], window?.messages ?? []) : new Map<string, string>(),
    [execSourceMessages, messagesReady, window?.messages],
  );
  useEffect(() => {
    if (!historyKey || !messagesReady) return;
    messageCacheRef.current.setLoadedMessages(historyKey, window ? [displayMessages, window.messages] : [displayMessages]);
  }, [historyKey, messagesReady, displayMessages, window]);
  useEffect(() => {
    const cache = messageCacheRef.current;
    return () => { if (historyKey) cache.deleteLoadedMessages(historyKey); };
  }, [historyKey]);

  const loadTraceDetails = useCallback(async (refs: string[]) => {
    for (const { ref, events } of await loadBodyTraceDetails(refs)) expandTraceDetail(ref, projectThreadEvents(events));
  }, [expandTraceDetail, loadBodyTraceDetails]);

  return { displayMessages, initialHistoryLoading, promptNavigation, sessionCommands, loadTraceDetails };
}

export function useThreadHistoryRefresh(
  chatId: string | null,
  historyKey: string | null,
  turnActive: boolean,
  { history, refreshHistory }: Pick<Stream, "history" | "refreshHistory">,
) {
  const { client } = useClient();
  const session = historyKey && chatId;
  useEffect(() => {
    if (!session) return;
    return client.onSessionUpdate((updatedChatId, scope) => {
      if (updatedChatId === session && scope !== "metadata" && scope !== "subagents") refreshHistory();
    });
  }, [session, client, refreshHistory]);

  const hidden = useRef(document.visibilityState === "hidden");
  const { loading, error, hasPendingToolCalls } = history;
  useEffect(() => {
    const refreshOnReturn = () => {
      const wasHidden = hidden.current;
      hidden.current = document.visibilityState === "hidden";
      if (!wasHidden || hidden.current || !session || client.status !== "open" || loading) return;
      if (turnActive || hasPendingToolCalls || client.hasUnsettledRun(session) || error) refreshHistory();
    };
    document.addEventListener("visibilitychange", refreshOnReturn);
    return () => document.removeEventListener("visibilitychange", refreshOnReturn);
  }, [session, client, loading, error, hasPendingToolCalls, turnActive, refreshHistory]);

  useEffect(() => {
    let disconnected = client.status !== "open";
    return client.onStatus(status => {
      if (disconnected && status === "open") refreshHistory();
      disconnected = status !== "open";
    });
  }, [client, refreshHistory]);
}
