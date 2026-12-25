import { useCallback, useEffect, useLayoutEffect, useMemo, useState } from "react";
import type { TFunction } from "i18next";
import { FirstMessageDelivery, idle, scopedOptions, trackSubmission, type FirstMessageOptions, type OpeningState } from "@/application/composer/delivery";
import type { Message, SendAttachment, SendOptions } from "@/application/composer/message";
import type { ComposerDraft } from "@/lib/composer-draft";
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

  const withWorkspaceScope = useCallback((options?: SendOptions) => (
    scopedOptions(options, channelSession ? null : workspaceScope, selectedModelOptions())
  ), [channelSession, selectedModelOptions, workspaceScope]);

  // A first prompt owns its original model and workspace. For an external
  // handoff, scope the send here but keep the source payload for upload retries.
  const submit = useCallback((message: Message & { draft?: ComposerDraft; prompt?: Prompt }, options = message.options) => {
    const { content, images, prompt, draft } = message;
    const submitted = options?.createLocalTrigger && chatId ? {
      sideChannel: true as const,
      delivery: createLocalTrigger(client, chatId, content, { workspaceScope: options.workspaceScope, intent: options.intent }, notify),
    } : sendToThread(content, images, options, prompt);
    const result = trackSubmission(chatId, submitted, message, draft, recordSubmittedTurn, watchAttachmentDelivery);
    return { submitted, result };
  }, [chatId, client, notify, recordSubmittedTurn, sendToThread, watchAttachmentDelivery]);

  useEffect(() => {
    if (!chatId) return;
    first.land(chatId, pending => submit(pending).submitted);
    const consumed = first.consume(chatId, pendingFirstMessage, pending => submit(pending, withWorkspaceScope(pending.options)).submitted);
    if (consumed !== undefined) onPendingFirstMessageConsumed?.(consumed);
  }, [chatId, first, state.pendingFirstTargetChatId, onPendingFirstMessageConsumed, pendingFirstMessage, submit, withWorkspaceScope]);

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
    const draft = images?.length ? activeDraftStore.get(draftKey, persistDraft) : undefined;
    const { result } = submit({ content, images, options: withWorkspaceScope(options), draft });
    return result instanceof Promise ? result.then(() => true) : result;
  }, [activeDraftStore, client, draftKey, persistDraft, submit, t, sendErrorToastRef, withWorkspaceScope]);

  return {
    ...state, booting: state.openingMessage !== null,
    handleWelcomeSend, cancelOpeningMessage, handleThreadSend,
  };
}
