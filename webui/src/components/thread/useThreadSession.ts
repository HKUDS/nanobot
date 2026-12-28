import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { Pane } from "@/application/pane/pane";
import type { PaneTarget } from "@/application/pane/view";
import { useNanobotStream } from "@/hooks/useNanobotStream";
import type { SearchMessageTarget } from "@/lib/api";
import type { UIMessage } from "@/lib/types";
import { ThreadMessageCache } from "@/lib/thread-message-cache";
import { useClient } from "@/providers/ClientProvider";
import { useThreadHistory } from "./useThreadHistory";

function latestActiveTurnId(messages: UIMessage[], runStartedAt: number | null): string | null {
  let latest: string | null = null;
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const { turnId, isStreaming, role, createdAt } = messages[index];
    if (!turnId) continue;
    if (isStreaming) return turnId;
    if (!latest && role !== "user" && runStartedAt !== null && createdAt >= runStartedAt * 1000) latest = turnId;
  }
  return latest;
}

interface ThreadSessionOptions {
  turns: Pick<Pane, "recordSubmittedTurn" | "forgetPendingTurn" | "pendingTurn">;
  temporaryChatIds: readonly string[];
  temporaryReadOnly?: boolean;
  messageCache?: ThreadMessageCache;
  searchTarget?: SearchMessageTarget;
  onTurnEnd?: () => void;
  onForkChat?: (sourceChatId: string, beforeUserIndex: number) => Promise<string | null>;
}

export function useThreadSession(
  { chatId, streamChatId, historyKey, waitingForSession, temporary }: PaneTarget,
  { turns, temporaryChatIds, temporaryReadOnly = false, messageCache, searchTarget, onTurnEnd, onForkChat }: ThreadSessionOptions,
) {
  const { client } = useClient();
  const knownTemporaryChatIdsRef = useRef(new Set<string>());
  const [localMessageCache] = useState(() => new ThreadMessageCache(
    (key) => knownTemporaryChatIdsRef.current.has(key),
  ));
  const messageCacheRef = useRef(messageCache ?? localMessageCache);
  messageCacheRef.current = messageCache ?? localMessageCache;
  const sessionKeyByChatIdRef = useRef<Map<string, string>>(new Map());
  const handleTurnEnd = useCallback(() => {
    if (chatId) turns.forgetPendingTurn(chatId);
    onTurnEnd?.();
  }, [chatId, onTurnEnd, turns]);
  const stream = useNanobotStream(
    streamChatId, undefined, false, handleTurnEnd, undefined, undefined,
    { key: historyKey, cache: messageCacheRef.current, temporary, readOnly: temporary && temporaryReadOnly },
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
        if (!messageCache) messageCacheRef.current.delete(cachedChatId);
        turns.forgetPendingTurn(cachedChatId);
        knownTemporaryChatIdsRef.current.delete(cachedChatId);
      }
    }
  }, [messageCache, temporaryChatIds, turns]);

  const currentRunStartedAt = messagesReady ? runStartedAt : null;
  const turnActive = messagesReady && isStreaming;
  const restoredViewportTurnId = useMemo(
    () => turnActive ? latestActiveTurnId(displayMessages, currentRunStartedAt) : null,
    [currentRunStartedAt, displayMessages, turnActive],
  );
  const canonicalRunTurnId = chatId && turnActive ? client.getRunTurnId(chatId) : null;
  const composerTurnId = turnActive && chatId ? canonicalRunTurnId ?? historyActiveTurnId : null;
  const viewportTurnId = turnActive
    ? canonicalRunTurnId ?? turns.pendingTurn(chatId) ?? historyActiveTurnId ?? restoredViewportTurnId
    : null;
  useEffect(() => {
    if (!chatId || !messagesReady || turnActive) return;
    turns.forgetPendingTurn(chatId);
  }, [chatId, messagesReady, turnActive, turns]);

  const handleForkFromMessage = useCallback(
    async (beforeUserIndex: number) => {
      if (!chatId || !onForkChat) return;
      const forkedChatId = await onForkChat(chatId, beforeUserIndex);
      if (!forkedChatId) return;
      messageCacheRef.current.delete(`websocket:${forkedChatId}`);
    },
    [chatId, onForkChat],
  );

  // Transcript publications do not change the destination or its send callbacks.
  const delivery = useMemo(() => ({
    chatId, temporary, sendToThread: stream.send, recallTurn: stream.recallTurn,
    draftKeyFor: (id: string) => sessionKeyByChatIdRef.current.get(id) ?? `websocket:${id}`,
    isTemporary: (id: string) => knownTemporaryChatIdsRef.current.has(id),
    discardCachedMessages: (key: string) => messageCacheRef.current.delete(key),
    recordSubmittedTurn: turns.recordSubmittedTurn,
  }), [chatId, stream.send, stream.recallTurn, temporary, turns]);

  return { stream, history, turnActive, currentRunStartedAt, viewportTurnId, composerTurnId, handleForkFromMessage,
    delivery, messageCache: messageCacheRef.current };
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
    return completedRunTurnId && !canonical.includes(completedRunTurnId)
      ? [...canonical, completedRunTurnId] : canonical;
  }, [completedTurnIds, completedRunTurnId, hasPendingToolCalls]);
}
