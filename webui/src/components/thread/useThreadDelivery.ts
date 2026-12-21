import { useCallback, useEffect, useRef, useState } from "react";
import type { ComposerDraft } from "@/lib/composer-draft";
import { ChatCreationCancelledError } from "@/lib/nanobot-client";
import type { useToast } from "@/components/ui/toast";
import { createLocalTrigger } from "./trigger-created-toast";
import { createSendingMessage, type SendAttachment, type SendOptions } from "@/hooks/useNanobotStream";
import type { WorkspaceScopePayload } from "@/lib/types";
import { useClient } from "@/providers/ClientProvider";
import type { TFunction } from "i18next";
import type { useThreadDraft } from "./useThreadDraft";
import type { useThreadSession } from "./useThreadSession";
import type { useThreadModel } from "./useThreadModel";
import { finishSessionTransition, transitionSession } from "./session-transition";

interface PendingFirstMessage {
  finish?: (accepted: boolean) => void;
  content: string;
  images?: SendAttachment[];
  options?: SendOptions;
}

interface OpeningMessage extends PendingFirstMessage {
  draftKey: string;
  draft?: ComposerDraft;
  prompt?: ReturnType<typeof createSendingMessage>;
}

export interface FirstMessageOptions {
  onCreateChat?: (
    workspaceScope?: WorkspaceScopePayload | null,
    initialMessage?: string,
    modelPreset?: string | null,
    onAssigned?: (chatId: string) => void,
  ) => Promise<string | null>;
  pendingFirstMessage?: PendingFirstMessage & { id: string; chatId: string } | null;
  onPendingFirstMessageConsumed?: (id: string) => void;
}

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
  const [openingMessage, setOpeningMessage] = useState<OpeningMessage | null>(null);
  const openingAttemptRef = useRef(0);
  const booting = openingMessage !== null;
  const pendingFirstRef = useRef<OpeningMessage | null>(null);
  const [pendingFirstTargetChatId, setPendingFirstTargetChatId] = useState<string | null>(null);
  const [landingChatId, setLandingChatId] = useState<string | null>(null);
  const consumedPendingFirstMessageIdRef = useRef<string | null>(null);

  const send = useCallback((content: string, images?: SendAttachment[], options?: SendOptions, prompt?: OpeningMessage["prompt"]) => {
    if (!options?.createLocalTrigger || !chatId) return sendToThread(content, images, options, prompt);
    const { workspaceScope, intent } = options;
    return { sideChannel: true as const, delivery: createLocalTrigger(client, chatId, content, { workspaceScope, intent }, notify) };
  }, [chatId, client, notify, sendToThread]);
  const withWorkspaceScope = useCallback(
    (options?: SendOptions): SendOptions | undefined => {
      const modelOptions = selectedModelOptions();
      const scope = channelSession ? null : workspaceScope;
      if (!scope && !modelOptions) return options;
      return {
        ...(options ?? {}),
        ...(scope ? { workspaceScope: scope } : {}),
        ...(modelOptions ? { modelOptions } : {}),
      };
    },
    [channelSession, selectedModelOptions, workspaceScope],
  );

  useEffect(() => {
    if (!chatId || pendingFirstTargetChatId !== chatId) return;
    const pending = pendingFirstRef.current;
    if (!pending) {
      setPendingFirstTargetChatId(null);
      return;
    }
    pendingFirstRef.current = null;
    setPendingFirstTargetChatId(null);
    const submitted = send(pending.content, pending.images, pending.options, pending.prompt);
    if (submitted && !submitted.sideChannel) {
      recordSubmittedTurn(chatId, submitted.turnId);
    }
    if (pending.draft && activeDraftStore.get(pending.draftKey) === pending.draft) {
      activeDraftStore.discard(pending.draftKey);
    }
    if (submitted?.delivery) {
      if (pending.images?.length && "turnId" in submitted) {
        watchAttachmentDelivery(chatId, submitted.turnId, submitted.delivery, {
          content: pending.content,
          images: pending.images,
          options: pending.options,
          outgoingDraft: pending.draft,
        });
      }
      void submitted.delivery.then(() => pending.finish?.(true), () => pending.finish?.(false));
    } else pending.finish?.(submitted !== null);
    setOpeningMessage(null);
  }, [activeDraftStore, chatId, pendingFirstTargetChatId, send, watchAttachmentDelivery]);

  useEffect(() => {
    if (
      !chatId
      || pendingFirstMessage?.chatId !== chatId
      || consumedPendingFirstMessageIdRef.current === pendingFirstMessage.id
    ) return;
    const submitted = send(
      pendingFirstMessage.content,
      pendingFirstMessage.images,
      withWorkspaceScope(pendingFirstMessage.options),
    );
    if (!submitted) return;
    consumedPendingFirstMessageIdRef.current = pendingFirstMessage.id;
    if (submitted.delivery && pendingFirstMessage.images?.length && "turnId" in submitted) {
      watchAttachmentDelivery(chatId, submitted.turnId, submitted.delivery, {
        content: pendingFirstMessage.content,
        images: pendingFirstMessage.images,
        options: pendingFirstMessage.options,
      });
    }
    if (!submitted.sideChannel) {
      recordSubmittedTurn(chatId, submitted.turnId);
    }
    onPendingFirstMessageConsumed?.(pendingFirstMessage.id);
  }, [
    chatId,
    onPendingFirstMessageConsumed,
    pendingFirstMessage,
    send,
    watchAttachmentDelivery,
    withWorkspaceScope,
  ]);

  const cancelOpeningMessage = useCallback(() => {
    openingAttemptRef.current += 1;
    client.cancelPendingChat?.();
    pendingFirstRef.current = null;
    setPendingFirstTargetChatId(null);
    setOpeningMessage((current) => {
      current?.finish?.(false);
      return null;
    });
  }, [client]);

  const handleWelcomeSend = useCallback(
    async (content: string, images?: SendAttachment[], options?: SendOptions) => {
      if (booting) return false;
      const attempt = ++openingAttemptRef.current;
      let finish!: (accepted: boolean) => void;
      const delivery = new Promise<boolean>((resolve) => { finish = resolve; });
      const pending = {
        content, images, options: withWorkspaceScope(options), finish,
        prompt: options?.createLocalTrigger ? undefined : createSendingMessage(content, images, options),
        draftKey, draft: activeDraftStore.get(draftKey, persistDraft),
      };
      let entered = false;
      let resolveEntered: (() => void) | null = null;
      const transitionEntered = new Promise<void>((resolve) => { resolveEntered = resolve; });
      transitionSession(() => {
        if (attempt !== openingAttemptRef.current) return;
        setLandingChatId(null);
        setOpeningMessage(pending);
        entered = true;
        resolveEntered?.();
      }, Boolean(pending.prompt), "session-hero");
      if (!entered) {
        let timer: number | undefined;
        await Promise.race([
          transitionEntered,
          new Promise<void>((resolve) => { timer = window.setTimeout(resolve, 100); }),
        ]);
        if (timer !== undefined) window.clearTimeout(timer);
        if (!entered) {
          finishSessionTransition();
          if (!entered) {
            if (attempt === openingAttemptRef.current) openingAttemptRef.current += 1;
            return false;
          }
        }
        if (attempt !== openingAttemptRef.current) return false;
      }
      let assigned = false;
      const assignFirstTarget = (assignedId: string) => {
        if (assigned || attempt !== openingAttemptRef.current) return;
        assigned = true;
        moveModelOptionsToSession(`websocket:${assignedId}`, pending.options?.modelOptions);
        pendingFirstRef.current = pending;
        setPendingFirstTargetChatId(assignedId);
      };
      let newId;
      try {
        newId = await onCreateChat?.(
          workspaceScope,
          pending.prompt ? content : undefined,
          localModelPreset,
          pending.prompt ? (assignedId) => {
            if (attempt !== openingAttemptRef.current) return;
            setLandingChatId(assignedId);
            assignFirstTarget(assignedId);
          } : undefined,
        );
      } catch (error: unknown) {
        if (attempt !== openingAttemptRef.current || error instanceof ChatCreationCancelledError) {
          return false;
        }
        throw error;
      } finally {
        if (!newId && attempt === openingAttemptRef.current) setOpeningMessage(null);
      }
      if (!newId || attempt !== openingAttemptRef.current) return false;
      assignFirstTarget(newId);
      return delivery;
    },
    [activeDraftStore, booting, draftKey, localModelPreset, moveModelOptionsToSession, onCreateChat, persistDraft, withWorkspaceScope, workspaceScope],
  );

  const handleThreadSend = useCallback(
    (content: string, images?: SendAttachment[], options?: SendOptions) => {
      if (content.trim() === "/cancel_goal" && options?.sideChannel && client.status !== "open") {
        return Promise.reject(new Error(t("thread.composer.cancelGoalOffline")));
      }
      sendErrorToastRef.current?.dismiss();
      sendErrorToastRef.current = null;
      const outgoingDraft = images?.length ? activeDraftStore.get(draftKey, persistDraft) : undefined;
      const scopedOptions = withWorkspaceScope(options);
      const submitted = send(content, images, scopedOptions);
      if (
        chatId
        && submitted
        && !submitted.sideChannel
        && options?.continueActiveTurn !== true
      ) {
        recordSubmittedTurn(chatId, submitted.turnId);
      }
      if (!submitted) return false;
      if (submitted.delivery && images?.length && chatId && "turnId" in submitted) {
        watchAttachmentDelivery(chatId, submitted.turnId, submitted.delivery, {
          content,
          images,
          options: scopedOptions,
          outgoingDraft,
        });
        return true;
      }
      return submitted.delivery ? submitted.delivery.then(() => true) : true;
    },
    [activeDraftStore, chatId, client, draftKey, persistDraft, send, t, watchAttachmentDelivery, withWorkspaceScope],
  );

  return {
    booting, openingMessage, landingChatId, pendingFirstTargetChatId,
    handleWelcomeSend, cancelOpeningMessage, handleThreadSend,
  };
}
