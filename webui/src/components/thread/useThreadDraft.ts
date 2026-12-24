import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { TFunction } from "i18next";
import type { SendAttachment, SendOptions } from "@/hooks/useNanobotStream";
import type { useThreadSession } from "./useThreadSession";
import { ComposerDraftStore, mergeDraftQuotes, type ComposerDraft, type DraftQuotes } from "@/lib/composer-draft";
import type { QuoteSelection } from "./AssistantSelectionAction";
import { useToast, type ToastController } from "@/components/ui/toast";
import type { ChatSummary } from "@/lib/types";

interface ThreadDraftOptions {
  session: ChatSummary | null;
  temporaryChatEnabled: boolean;
  draftStore?: ComposerDraftStore;
}

export function useThreadDraft(
  { session, temporaryChatEnabled, draftStore }: ThreadDraftOptions,
  target: ReturnType<typeof useThreadSession>["delivery"],
  t: TFunction,
) {
  const {
    chatId, temporary, sendToThread, recallTurn, recordSubmittedTurn,
    draftKeyFor, isTemporary, discardCachedMessages,
  } = target;
  const showThreadToast = useToast();
  const showThreadToastRef = useRef(showThreadToast);
  showThreadToastRef.current = showThreadToast;
  const sendErrorToastRef = useRef<ToastController | null>(null);
  const [localDraftStore] = useState(() => new ComposerDraftStore());
  const activeDraftStore = draftStore ?? localDraftStore;
  const draftKey = session?.key ?? (temporaryChatEnabled ? "new:temporary" : "new:chat");
  const persistDraft = Boolean(draftStore) && (session ? !temporary : !temporaryChatEnabled);
  const [quote, setQuote] = useState<{ key: string; value: DraftQuotes } | null>(null);
  const quotedContext = quote?.key === draftKey
    ? quote.value
    : activeDraftStore.get(draftKey, persistDraft)?.quotedContext ?? null;
  const setQuotedContext = useCallback((value: DraftQuotes) => {
    setQuote({ key: draftKey, value });
  }, [draftKey]);
  const [composerFocusSignal, setComposerFocusSignal] = useState(0);
  const [restoredDraft, setRestoredDraft] = useState<{ chatId: string; revision: number } | null>(null);
  useEffect(() => {
    setRestoredDraft((previous) => (previous && previous.chatId !== chatId ? null : previous));
    return () => {
      sendErrorToastRef.current?.dismiss();
      sendErrorToastRef.current = null;
    };
  }, [chatId]);

  const quotedUnits = useMemo(() => Array.isArray(quotedContext)
    ? new Set(quotedContext.map(item => item.source?.unit).filter((unit): unit is string => !!unit))
    : undefined, [quotedContext]);
  const handleQuoteSelection = useCallback<QuoteSelection>((text, source, focus) => {
    setQuotedContext(mergeDraftQuotes(quotedContext, [{ text, source }]));
    if (focus) setComposerFocusSignal((value) => value + 1);
  }, [quotedContext, setQuotedContext]);

  const chatIdRef = useRef(chatId);
  chatIdRef.current = chatId;
  const watchAttachmentDelivery = useCallback((
    targetChatId: string,
    turnId: string,
    delivery: Promise<void>,
    payload: {
      content: string;
      images: SendAttachment[];
      options?: SendOptions;
      outgoingDraft?: ComposerDraft;
    },
  ) => {
    void delivery.catch((error: unknown) => {
      const message = error instanceof Error ? error.message : String(error);
      const targetKey = draftKeyFor(targetChatId);
      const targetTemporary = isTemporary(targetChatId)
        || (chatIdRef.current === targetChatId && temporary);
      const persistTarget = Boolean(draftStore) && !targetTemporary;
      const current = activeDraftStore.get(targetKey, persistTarget);
      const composerEmpty = !current?.text
        && !current?.attachments.length
        && !current?.sessionMentions.length
        && !current?.quotedContext;
      if (composerEmpty && payload.outgoingDraft) {
        if (chatIdRef.current === targetChatId) recallTurn(turnId);
        else discardCachedMessages(targetKey);
        activeDraftStore.set(targetKey, payload.outgoingDraft, persistTarget);
        if (chatIdRef.current === targetChatId) {
          setQuote({ key: targetKey, value: payload.outgoingDraft.quotedContext });
          setRestoredDraft((previous) => ({
            chatId: targetChatId,
            revision: (previous?.chatId === targetChatId ? previous.revision : 0) + 1,
          }));
          sendErrorToastRef.current = showThreadToastRef.current?.({
            tone: "error",
            message,
          }) ?? null;
        }
        return;
      }
      if (chatIdRef.current === targetChatId) {
        sendErrorToastRef.current = showThreadToastRef.current?.({
          tone: "error",
          message,
          action: {
            label: t("common.retry"),
            run: () => {
              if (chatIdRef.current !== targetChatId) return;
              recallTurn(turnId);
              const resent = sendToThread(payload.content, payload.images, payload.options);
              if (!resent) return;
              if (!resent.sideChannel && payload.options?.continueActiveTurn !== true) {
                recordSubmittedTurn(targetChatId, resent.turnId);
              }
              if (resent.delivery) {
                watchAttachmentDelivery(targetChatId, resent.turnId, resent.delivery, payload);
              }
            },
          },
        }) ?? null;
      }
    });
  }, [activeDraftStore, draftStore, recallTurn, sendToThread, t, temporary]);

  return {
    activeDraftStore, draftKey, persistDraft, quotedContext, setQuotedContext, quotedUnits,
    handleQuoteSelection, composerFocusSignal, showThreadToastRef,
    restoreRevision: restoredDraft?.chatId === chatId ? restoredDraft.revision : 0,
    delivery: { activeDraftStore, draftKey, persistDraft, watchAttachmentDelivery, sendErrorToastRef },
  };
}
