import { useEffect, useMemo, useState } from "react";
import { paneView, type PaneTarget } from "@/application/pane/view";
import type { useThreadDelivery } from "./useThreadDelivery";
import type { useThreadSession } from "./useThreadSession";
import { LazyThreadConversationViewport } from "./lazy-thread-viewport";

export function usePaneView(
  target: PaneTarget,
  draftKey: string,
  { openingMessage, landingChatId }: ReturnType<typeof useThreadDelivery>,
  { history: { displayMessages, initialHistoryLoading }, stream }: ReturnType<typeof useThreadSession>,
) {
  const input = {
    target, draftKey, landingChatId, openingDraftKey: openingMessage?.draftKey,
    hasOpeningPrompt: !!openingMessage?.prompt, hasMessages: displayMessages.length > 0,
    loading: initialHistoryLoading, failed: !!stream.history.error,
  };
  const [previous, setPrevious] = useState(() => paneView(null, input).identity);
  const view = paneView(previous, input);
  if (view.identity !== previous) setPrevious(view.identity);
  useEffect(() => {
    if (view.identity.coldStart) void LazyThreadConversationViewport.preload().catch(() => {});
  }, [view.identity.coldStart]);
  const firstPrompt = view.showFirstPrompt ? openingMessage?.prompt : undefined;
  const viewportMessages = useMemo(() => firstPrompt ? [firstPrompt] : displayMessages, [firstPrompt, displayMessages]);
  return { ...view, firstPrompt, viewportMessages };
}
