import { useCallback, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { TFunction } from "i18next";
import { draftScope, migrateNewChatDraft, watchUpload } from "@/application/composer/draft";
import { recordNewTurn, type WatchAttachmentDelivery } from "@/application/composer/delivery";
import type { useThreadSession } from "./useThreadSession";
import { ComposerDraftStore, mergeDraftQuotes, type DraftQuotes } from "@/lib/composer-draft";
import type { QuoteSelection } from "./AssistantSelectionAction";
import { useToast, type ToastController } from "@/components/ui/toast";
import type { ChatSummary } from "@/lib/types";

export interface ThreadDraftOptions {
  session: ChatSummary | null;
  temporaryChatEnabled?: boolean;
  draftStore?: ComposerDraftStore;
}

export function useThreadDraft(
  { session, temporaryChatEnabled = false, draftStore }: ThreadDraftOptions,
  target: ReturnType<typeof useThreadSession>["delivery"],
  t: TFunction,
) {
  const { chatId, temporary } = target;
  const showThreadToast = useToast();
  const showThreadToastRef = useRef(showThreadToast);
  const sendErrorToastRef = useRef<ToastController | null>(null);
  const [localDraftStore] = useState(() => new ComposerDraftStore());
  const activeDraftStore = draftStore ?? localDraftStore;
  const { draftKey, persistDraft } = draftScope(session?.key, session ? temporary : temporaryChatEnabled, !!draftStore);
  const previousDraft = useRef({ store: activeDraftStore, draftKey });
  if (previousDraft.current.store === activeDraftStore && previousDraft.current.draftKey !== draftKey) {
    migrateNewChatDraft(activeDraftStore, previousDraft.current.draftKey, draftKey, !!draftStore);
  }
  previousDraft.current = { store: activeDraftStore, draftKey };
  const scope = useMemo(() => ({
    chatId, draftKey, store: activeDraftStore, persistDraft,
    initialQuotes: activeDraftStore.get(draftKey, persistDraft)?.quotedContext ?? null,
  }), [activeDraftStore, chatId, draftKey, persistDraft]);
  const current = useRef<{ scope: typeof scope; target: typeof target } | null>(null);
  useLayoutEffect(() => {
    showThreadToastRef.current = showThreadToast;
    current.current = { scope, target };
  }, [scope, target, showThreadToast]);
  useLayoutEffect(() => () => {
    current.current = null;
    sendErrorToastRef.current?.dismiss();
    sendErrorToastRef.current = null;
  }, [scope]);

  const [quote, setQuote] = useState<{ scope: typeof scope; value: DraftQuotes; revision: number } | null>(null);
  const quotedContext = quote?.scope === scope ? quote.value : scope.initialQuotes;
  const restoreRevision = quote?.scope === scope ? quote.revision : 0;
  const setQuotedContext = useCallback((value: DraftQuotes) => {
    if (current.current?.scope === scope) setQuote({ scope, value, revision: restoreRevision });
  }, [scope, restoreRevision]);
  const [composerFocusSignal, setComposerFocusSignal] = useState(0);
  const quotedUnits = useMemo(() => Array.isArray(quotedContext)
    ? new Set(quotedContext.map(item => item.source?.unit).filter((unit): unit is string => !!unit))
    : undefined, [quotedContext]);
  const handleQuoteSelection = useCallback<QuoteSelection>((text, source, focus) => {
    setQuotedContext(mergeDraftQuotes(quotedContext, [{ text, source }]));
    if (focus) setComposerFocusSignal((value) => value + 1);
  }, [quotedContext, setQuotedContext]);

  const watchAttachmentDelivery = useCallback<WatchAttachmentDelivery>((targetChatId, turnId, delivery, payload) => {
    // A → B → A reuses the draft but attaches a different transcript. Bind storage
    // once, and resolve transcript actions against the currently mounted visit.
    const origin = current.current?.target;
    const { store, draftKey: key, persistDraft: persist } = scope;
    const live = () => {
      const owner = current.current;
      return owner?.scope.chatId === targetChatId && owner.scope.draftKey === key && owner.scope.store === store
        ? owner : null;
    };
    watchUpload({
      store, key, persist: persist && !origin?.isTemporary(targetChatId),
      active: () => !!live(),
      recall: id => live()?.target.recallTurn(id),
      invalidate: id => origin?.discardCachedMessages(id),
      restored: (value) => {
        const owner = live()?.scope;
        if (owner) setQuote(previous => ({
          scope: owner, value, revision: (previous?.scope === owner ? previous.revision : 0) + 1,
        }));
      },
      failed: (message, retry) => {
        sendErrorToastRef.current = showThreadToastRef.current?.({
          tone: "error", message,
          ...(retry ? { action: { label: t("common.retry"), run: retry } } : {}),
        }) ?? null;
      },
    }, { turnId, delivery }, payload.outgoingDraft, () => {
      const session = live()?.target;
      if (!session) return null;
      const sent = session.sendToThread(payload.content, payload.images, payload.options);
      recordNewTurn(targetChatId, sent, payload.options, session.recordSubmittedTurn);
      return sent;
    });
  }, [scope, t]);

  return {
    activeDraftStore, draftKey, persistDraft, quotedContext, setQuotedContext, quotedUnits,
    handleQuoteSelection, composerFocusSignal, showThreadToastRef, restoreRevision,
    delivery: { activeDraftStore, draftKey, persistDraft, watchAttachmentDelivery, sendErrorToastRef },
  };
}
