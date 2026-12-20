import { useCallback, useEffect, useMemo, useRef } from "react";
import { useNanobotStream } from "@/hooks/useNanobotStream";
import type { SearchMessageTarget } from "@/lib/api";
import type { UIMessage } from "@/lib/types";
import { ThreadMessageCache } from "@/lib/thread-message-cache";
import { useClient } from "@/providers/ClientProvider";
import { useThreadHistory } from "./useThreadHistory";

function latestActiveTurnId(messages: UIMessage[], runStartedAt: number | null): string | null {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (message.isStreaming && message.turnId) return message.turnId;
  }
  if (runStartedAt === null) return null;
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (
      message.role !== "user"
      && message.turnId
      && message.createdAt >= runStartedAt * 1000
    ) return message.turnId;
  }
  return null;
}

interface ThreadSessionOptions {
  chatId: string | null;
  historyKey: string | null;
  openingHistoryKey: string | null;
  waitingForSession: boolean;
  setSubmittedViewportTurn: (turn: { chatId: string; turnId: string }) => void;
  temporary: boolean;
  temporaryChatIds: readonly string[];
  messageCache?: ThreadMessageCache;
  searchTarget?: SearchMessageTarget;
  onTurnEnd?: () => void;
  onForkChat?: (sourceChatId: string, beforeUserIndex: number) => Promise<string | null>;
}

/** Keep the stream, its history windows and the viewport on the same conversation. */
export function useThreadSession({
  chatId, historyKey, openingHistoryKey, waitingForSession, temporary, temporaryChatIds,
  messageCache, searchTarget, onTurnEnd, onForkChat, setSubmittedViewportTurn,
}: ThreadSessionOptions) {
  const { client } = useClient();
  // Only native deep links can infer their stream ID before catalog hydration.
  const streamChatId = chatId ?? (openingHistoryKey?.startsWith("websocket:") ? openingHistoryKey.slice("websocket:".length) : null);
  const activeViewportTurnByChatIdRef = useRef<Map<string, string>>(new Map());
  const knownTemporaryChatIdsRef = useRef(new Set<string>());
  const localMessageCacheRef = useRef(new ThreadMessageCache(
    (key) => knownTemporaryChatIdsRef.current.has(key),
  ));
  const messageCacheRef = useRef(messageCache ?? localMessageCacheRef.current);
  messageCacheRef.current = messageCache ?? localMessageCacheRef.current;
  const sessionKeyByChatIdRef = useRef<Map<string, string>>(new Map());
  const handleTurnEnd = useCallback(() => {
    if (chatId) activeViewportTurnByChatIdRef.current.delete(chatId);
    onTurnEnd?.();
  }, [chatId, onTurnEnd]);
  const stream = useNanobotStream(
    streamChatId, undefined, false, handleTurnEnd, undefined, undefined,
    { key: historyKey, cache: messageCacheRef.current, temporary },
  );
  const { messagesReady, runStartedAt, isStreaming, history: { activeTurnId: historyActiveTurnId } } = stream;
  const history = useThreadHistory({ historyKey, waitingForSession, searchTarget, messageCacheRef }, stream);
  const { displayMessages } = history;

  useEffect(() => {
    if (chatId && historyKey) sessionKeyByChatIdRef.current.set(chatId, historyKey);
  }, [chatId, historyKey]);

  useEffect(() => {
    const retained = new Set(temporaryChatIds);
    for (const chatId of retained) knownTemporaryChatIdsRef.current.add(chatId);
    for (const cachedChatId of knownTemporaryChatIdsRef.current) {
      if (!retained.has(cachedChatId)) {
        // Shared caches are retained/pruned by the app, not by individual panes.
        if (!messageCache) messageCacheRef.current.delete(cachedChatId);
        activeViewportTurnByChatIdRef.current.delete(cachedChatId);
        knownTemporaryChatIdsRef.current.delete(cachedChatId);
      }
    }
  }, [messageCache, temporaryChatIds]);

  const currentRunStartedAt = messagesReady ? runStartedAt : null;
  const turnActive = messagesReady && isStreaming;
  const restoredViewportTurnId = useMemo(
    () => turnActive ? latestActiveTurnId(displayMessages, currentRunStartedAt) : null,
    [currentRunStartedAt, displayMessages, turnActive],
  );
  const rememberedViewportTurnId = chatId
    ? activeViewportTurnByChatIdRef.current.get(chatId) ?? null
    : null;
  const canonicalRunTurnId = chatId && messagesReady && turnActive
    ? client.getRunTurnId(chatId)
    : null;
  const viewportTurnId = messagesReady && turnActive
    ? canonicalRunTurnId
      ?? rememberedViewportTurnId
      ?? historyActiveTurnId
      ?? restoredViewportTurnId
    : null;
  useEffect(() => {
    if (!chatId || !messagesReady || turnActive) return;
    activeViewportTurnByChatIdRef.current.delete(chatId);
  }, [chatId, messagesReady, turnActive]);

  const handleForkFromMessage = useCallback(
    async (beforeUserIndex: number) => {
      if (!chatId || !onForkChat) return;
      const forkedChatId = await onForkChat(chatId, beforeUserIndex);
      if (!forkedChatId) return;
      messageCacheRef.current.delete(`websocket:${forkedChatId}`);
    },
    [chatId, onForkChat],
  );

  return {
    stream, history, turnActive, currentRunStartedAt, viewportTurnId, handleForkFromMessage,
    // A delivery can settle after navigation. Keep the pane's live cache and turn map,
    // not the values from the render that started the request.
    delivery: {
      chatId, temporary, sendToThread: stream.send, recallTurn: stream.recallTurn,
      draftKeyFor: (id: string) => sessionKeyByChatIdRef.current.get(id) ?? `websocket:${id}`,
      isTemporary: (id: string) => knownTemporaryChatIdsRef.current.has(id),
      discardCachedMessages: (key: string) => messageCacheRef.current.delete(key),
      recordSubmittedTurn(id: string, turnId: string) {
        activeViewportTurnByChatIdRef.current.set(id, turnId);
        setSubmittedViewportTurn({ chatId: id, turnId });
      },
    },
  };
}

export function useThreadQueueCompletions(chatId: string | null, { completedTurnIds, hasPendingToolCalls }: Pick<
  ReturnType<typeof useNanobotStream>["history"], "completedTurnIds" | "hasPendingToolCalls"
>) {
  const { client } = useClient();
  const lastRunTurnId = chatId ? client.getRunTurnId(chatId) : null;
  const completedRunTurnId = chatId && lastRunTurnId && client.isRunCompleted(chatId, lastRunTurnId)
    ? lastRunTurnId : null;
  return useMemo(() => {
    const canonical = hasPendingToolCalls ? [] : completedTurnIds;
    // Live terminal facts can release the queue before the history refresh finishes.
    return completedRunTurnId && !canonical.includes(completedRunTurnId)
      ? [...canonical, completedRunTurnId] : canonical;
  }, [completedTurnIds, completedRunTurnId, hasPendingToolCalls]);
}
