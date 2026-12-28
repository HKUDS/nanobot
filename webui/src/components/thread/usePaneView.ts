import { useEffect, useMemo, useState } from "react";
import { paneView, type PaneTarget } from "@/application/pane/view";
import type { useThreadDelivery } from "./useThreadDelivery";
import type { useThreadSession } from "./useThreadSession";
import { LazyThreadConversationViewport } from "./lazy-thread-viewport";

export function usePaneView(
  target: PaneTarget,
  draftKey: string,
  { openingMessage, landingChatId }: ReturnType<typeof useThreadDelivery>,
  { history: { displayMessages, initialHistoryLoading, loadTraceDetails }, stream, turnActive, currentRunStartedAt }: ReturnType<typeof useThreadSession>,
) {
  const { chatId, historyKey, temporary } = target;
  const { history, messagesReady, refreshHistory } = stream;
  const input = {
    target, draftKey, landingChatId, openingDraftKey: openingMessage?.draftKey,
    hasOpeningPrompt: !!openingMessage?.prompt, hasMessages: displayMessages.length > 0,
    loading: initialHistoryLoading, failed: !!history.error,
  };
  const [previous, setPrevious] = useState(() => paneView(null, input).identity);
  const view = paneView(previous, input);
  if (view.identity !== previous) setPrevious(view.identity);
  useEffect(() => {
    if (view.identity.coldStart) void LazyThreadConversationViewport.preload().catch(() => {});
  }, [view.identity.coldStart]);
  const firstPrompt = view.showFirstPrompt ? openingMessage?.prompt : undefined;
  const viewportMessages = useMemo(() => firstPrompt ? [firstPrompt] : displayMessages, [firstPrompt, displayMessages]);
  // Editing and older-page controls always belong to the attached transcript,
  // not to a first prompt that is still being handed off from the welcome view.
  const editing = {
    chatId, busy: turnActive, historyVersion: history.version, lastMessage: displayMessages.at(-1), messages: displayMessages, refreshHistory,
    enabled: !!chatId && !temporary && messagesReady && historyKey === `websocket:${chatId}`,
  };
  const conversation = {
    messages: viewportMessages, messagesKey: stream.messagesKey, fromWelcome: view.landingChat,
    conversationKey: historyKey, conversationReady: messagesReady, runStartedAt: currentRunStartedAt,
    retryStatus: stream.retryStatus, initialLoading: initialHistoryLoading, initialError: history.error, onRetryInitial: refreshHistory,
    forkBoundaryMessageCount: history.forkBoundaryMessageCount, userMessageOffset: history.userMessageOffset,
    hasMoreBefore: history.hasMoreBefore, loadingOlder: history.loadingOlder, olderError: history.olderError,
    onLoadOlder: stream.loadOlder, traceDetailScope: historyKey, onLoadTraceDetails: messagesReady ? loadTraceDetails : undefined,
  };
  return { ...view, firstPrompt, viewportMessages, conversation, editing };
}
