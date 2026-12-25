import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { useToast, type ToastController } from "@/components/ui/toast";
import { FilePreviewStore } from "@/hooks/useFilePreviewState";
import type { ComposerDraftStore } from "@/lib/composer-draft";
import { switchModelPreset } from "@/lib/switch-model-preset";
import { createTemporaryChatSession, deriveTemporaryChatTitle } from "@/lib/temporary-chat";
import { ThreadMessageCache } from "@/lib/thread-message-cache";
import type { ChatSummary, WorkspaceScopePayload } from "@/lib/types";
import { normalizeWorkspaceScope, scopeWithAccessMode } from "@/lib/workspace";
import { useClient } from "@/providers/ClientProvider";
import { readShellRoute } from "@/shell-route";

interface TemporaryChat {
  session: ChatSummary;
  disconnected?: boolean;
  closing?: boolean;
}

export type TemporaryChats = ReturnType<typeof useTemporaryChats>;

export function useTemporaryChats(draftStore: ComposerDraftStore) {
  const { client } = useClient();
  const { t } = useTranslation();
  const showToast = useToast()!;
  const disconnectNotice = useRef<ToastController | null>(null);
  // A closing chat is hidden but still owns its gateway session and pinned caches until expiry.
  const [retained] = useState(() => new Map<string, TemporaryChat>());
  const [filePreviewStore] = useState(() => new FilePreviewStore());
  const [messageCache] = useState(() => new ThreadMessageCache(id => retained.has(`websocket:${id}`)));
  const [active, setActive] = useState<TemporaryChat[]>([]);
  const publish = useCallback(() => {
    const next = [...retained.values()].filter(chat => !chat.closing).sort((a, b) =>
      Date.parse(b.session.createdAt ?? "") - Date.parse(a.session.createdAt ?? ""));
    setActive(next);
    return next;
  }, [retained]);
  const sessions = useMemo(() => active.map(chat => chat.session), [active]);
  const temporaryChatIds = useMemo(() => sessions.map(row => row.chatId), [sessions]);
  const get = useCallback((key: string) => {
    const chat = retained.get(key);
    return chat?.closing ? undefined : chat?.session;
  }, [retained]);
  const hasDraft = useCallback((key: string) => {
    const draft = draftStore.get(key);
    return Boolean(draft && (draft.text.trim() || draft.attachments.length || draft.quotedContext));
  }, [draftStore]);
  const release = useCallback(({ key, chatId }: ChatSummary, discard: boolean) => {
    retained.delete(key);
    if (discard) client.discardTemporaryChat(chatId);
    messageCache.delete(chatId);
    messageCache.delete(key);
    filePreviewStore.delete(key);
    draftStore.delete(key);
  }, [client, draftStore, filePreviewStore, messageCache, retained]);

  useEffect(() => {
    function warn(event: BeforeUnloadEvent) {
      if (!retained.size && !hasDraft("new:temporary")) return;
      event.preventDefault();
      event.returnValue = "";
    }
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [hasDraft, retained]);
  useEffect(() => () => {
    for (const { session } of retained.values()) client.discardTemporaryChat(session.chatId);
    retained.clear();
  }, [client, retained]);
  useEffect(() => {
    let open = client.status === "open";
    return client.onStatus(status => {
      const lost = open && status !== "open";
      open = status === "open";
      if (!lost) return;
      filePreviewStore.clear();
      if (!retained.size) return;
      const route = readShellRoute();
      for (const [key, chat] of retained) {
        if (chat.closing) continue;
        if (!route.temporary || route.activeKey !== key) {
          release(chat.session, false);
          continue;
        }
        retained.set(key, { ...chat, disconnected: true });
        disconnectNotice.current?.dismiss();
        disconnectNotice.current = showToast({
          message: t("temporaryChat.disconnectedToast"), tone: "info", persistent: true,
          dedupeKey: "temporary-chat-disconnected", secondaryAction: { label: t("common.dismiss") },
        });
      }
      publish();
    });
  }, [client, filePreviewStore, publish, release, retained, showToast, t]);

  const create = useCallback(async (scope?: WorkspaceScopePayload | null, preview = "", preset?: string | null) => {
    const chatId = await client.newTemporaryChat();
    try {
      const modelPreset = preset ? await switchModelPreset(client, chatId, preset) : null;
      return {
        ...createTemporaryChatSession(chatId), preview, modelPreset,
        ...(scope ? { workspaceScope: normalizeWorkspaceScope(scopeWithAccessMode(scope, "restricted")) } : {}),
      };
    } catch (error) {
      client.discardTemporaryChat(chatId);
      throw error;
    }
  }, [client]);
  const save = useCallback((session: ChatSummary) => {
    retained.set(session.key, { ...retained.get(session.key), session });
    publish();
  }, [publish, retained]);

  function close(key: string, fallback?: (next: string | null) => () => void) {
    const chat = retained.get(key);
    if (!chat || chat.closing) return;
    const { session } = chat;
    const undoable = hasDraft(key) || session.preview.trim() || client.runStore.getActiveSnapshot().includes(session.chatId)
      || [key, session.chatId].some(id => messageCache.readLoadedMessages(id).some(group => group.length));
    const closing = { ...chat, closing: true };
    if (undoable) retained.set(key, closing);
    else release(session, true);
    const remaining = publish();
    if (chat.disconnected && !remaining.some(row => row.disconnected)) disconnectNotice.current?.dismiss();
    const restore = fallback?.(remaining[0]?.session.key ?? null);
    if (!undoable) return;
    showToast({
      message: t("temporaryChat.closingToast"), tone: "pending",
      detail: deriveTemporaryChatTitle(session.preview, t("temporaryChat.title")),
      action: {
        label: t("toast.undo"),
        run: () => {
          if (retained.get(key) !== closing) return;
          retained.set(key, chat);
          publish();
          restore?.();
        },
      },
      onExpire: () => { if (retained.get(key) === closing) release(session, true); },
    });
  }

  return { active, sessions, get, save, create, close, caches: { draftStore, messageCache, filePreviewStore, temporaryChatIds } };
}
