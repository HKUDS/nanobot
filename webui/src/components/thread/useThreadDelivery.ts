import { useCallback, useEffect, useLayoutEffect, useMemo, useState } from "react";
import type { TFunction } from "i18next";
import { FirstMessageDelivery, idle, scopedOptions, trackSubmission, type FirstMessageOptions, type OpeningState } from "@/application/composer/delivery";
import type { Message, SendAttachment, SendOptions } from "@/application/composer/message";
import type { useToast } from "@/components/ui/toast";
import { createSendingMessage } from "@/hooks/useNanobotStream";
import type { WorkspaceScopePayload } from "@/lib/types";
import { useClient } from "@/providers/ClientProvider";
import { createLocalTrigger } from "./trigger-created-toast";
import type { useThreadDraft } from "./useThreadDraft";
import type { useThreadSession } from "./useThreadSession";
import type { useThreadModel } from "./useThreadModel";
import { finishSessionTransition, transitionSession } from "./session-transition";

export type { FirstMessageOptions };

type Prompt = ReturnType<typeof createSendingMessage>;

interface ThreadDeliveryOptions extends FirstMessageOptions {
  channelSession: boolean;
  workspaceScope: WorkspaceScopePayload | null;
  notify: ReturnType<typeof useToast>;
  t: TFunction;
}

export function useThreadDelivery(
  {
    channelSession, workspaceScope, notify, t,
    onCreateChat, pendingFirstMessage, onPendingFirstMessageConsumed,
  }: ThreadDeliveryOptions,
  target: ReturnType<typeof useThreadSession>["delivery"],
  draft: ReturnType<typeof useThreadDraft>["delivery"],
  model: ReturnType<typeof useThreadModel>["delivery"],
) {
  const { client } = useClient();
  const { chatId, sendToThread, recordSubmittedTurn } = target;
  const { selectedModelOptions, localModelPreset, moveModelOptionsToSession } = model;
  const { activeDraftStore, draftKey, persistDraft, watchAttachmentDelivery, sendErrorToastRef } = draft;
  // Batch the preview handoff with the stream's optimistic turn to keep the same prompt mounted.
  const [state, setState] = useState<OpeningState<Prompt>>(idle);
  const first = useMemo(() => new FirstMessageDelivery<Prompt>(activeDraftStore, setState), [activeDraftStore, client]);
  useLayoutEffect(() => first.cancel, [first]);

  const send = useCallback(({ content, images, options }: Message, prompt?: Prompt) => {
    if (!options?.createLocalTrigger || !chatId) return sendToThread(content, images, options, prompt);
    const { workspaceScope, intent } = options;
    return { sideChannel: true as const, delivery: createLocalTrigger(client, chatId, content, { workspaceScope, intent }, notify) };
  }, [chatId, client, notify, sendToThread]);
  const withWorkspaceScope = useCallback((options?: SendOptions) => (
    scopedOptions(options, channelSession ? null : workspaceScope, selectedModelOptions())
  ), [channelSession, selectedModelOptions, workspaceScope]);

  useEffect(() => {
    if (!chatId) return;
    first.land(chatId, pending => {
      const submitted = send(pending, pending.prompt);
      trackSubmission(chatId, submitted, pending, pending.draft, recordSubmittedTurn, watchAttachmentDelivery);
      return submitted;
    });
    const consumed = first.consume(chatId, pendingFirstMessage, pending => {
      const submitted = send({ ...pending, options: withWorkspaceScope(pending.options) });
      trackSubmission(chatId, submitted, pending, undefined, recordSubmittedTurn, watchAttachmentDelivery);
      return submitted;
    });
    if (consumed !== undefined) onPendingFirstMessageConsumed?.(consumed);
  }, [chatId, first, state.pendingFirstTargetChatId, onPendingFirstMessageConsumed, pendingFirstMessage, send,
    recordSubmittedTurn, watchAttachmentDelivery, withWorkspaceScope]);

  const cancelOpeningMessage = useCallback(() => {
    first.cancel();
    client.cancelPendingChat?.();
  }, [client, first]);

  const handleWelcomeSend = useCallback((content: string, images?: SendAttachment[], options?: SendOptions) => {
    const prompt = options?.createLocalTrigger ? undefined : createSendingMessage(content, images, options);
    return first.open({
      content, images, options: withWorkspaceScope(options), prompt, draftKey, persistDraft,
      workspaceScope, modelPreset: localModelPreset, create: onCreateChat, moveOptions: moveModelOptionsToSession,
      transition: enter => transitionSession(enter, !!prompt, "session-hero"),
      finishTransition: finishSessionTransition,
    });
  }, [first, draftKey, localModelPreset, moveModelOptionsToSession, onCreateChat, persistDraft, withWorkspaceScope, workspaceScope]);

  const handleThreadSend = useCallback((content: string, images?: SendAttachment[], options?: SendOptions) => {
    if (content.trim() === "/cancel_goal" && options?.sideChannel && client.status !== "open") {
      return Promise.reject(new Error(t("thread.composer.cancelGoalOffline")));
    }
    sendErrorToastRef.current?.dismiss();
    sendErrorToastRef.current = null;
    const outgoingDraft = images?.length ? activeDraftStore.get(draftKey, persistDraft) : undefined;
    const message = { content, images, options: withWorkspaceScope(options) };
    const result = trackSubmission(chatId, send(message), message, outgoingDraft, recordSubmittedTurn, watchAttachmentDelivery);
    return result instanceof Promise ? result.then(() => true) : result;
  }, [activeDraftStore, chatId, client, draftKey, persistDraft, send, t, recordSubmittedTurn, sendErrorToastRef, watchAttachmentDelivery, withWorkspaceScope]);

  return {
    ...state, booting: state.openingMessage !== null,
    handleWelcomeSend, cancelOpeningMessage, handleThreadSend,
  };
}
