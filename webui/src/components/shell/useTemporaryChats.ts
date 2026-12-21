import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { ComposerDraftStore } from "@/lib/composer-draft";
import { readShellRoute } from "@/shell-route";
import type { useToast, ToastController } from "@/components/ui/toast";
import { switchModelPreset } from "@/lib/switch-model-preset";
import type { ChatSummary, WorkspaceScopePayload } from "@/lib/types";
import { normalizeWorkspaceScope, scopeWithAccessMode } from "@/lib/workspace";
import { createTemporaryChatSession, deriveTemporaryChatTitle } from "@/lib/temporary-chat";
import { transitionSession } from "@/components/thread/session-transition";
import type { useThreadCaches } from "./useThreadCaches";
import type { TFunction } from "i18next";
import type { NanobotClient } from "@/lib/nanobot-client";
import type { FilePreviewStore } from "@/hooks/useFilePreviewState";
import type { Navigate, useShellLocation } from "./useShellNavigation";

export function useTemporaryChatState() {
  const [temporarySessions, setTemporarySessions] = useState<Record<string, ChatSummary>>({});
  const pendingTemporaryDiscardsRef = useRef(new Map<string, { session: ChatSummary; wasDisconnected: boolean }>());
  const [disconnectedTemporaryKeys, setDisconnectedTemporaryKeys] = useState<Set<string>>(() => new Set());
  const disconnectedTemporaryKeysRef = useRef(disconnectedTemporaryKeys);
  disconnectedTemporaryKeysRef.current = disconnectedTemporaryKeys;
  const disconnectedTemporaryToastRef = useRef<ToastController | null>(null);
  const [temporaryChatEnabled, setTemporaryChatEnabled] = useState(false);
  const temporarySessionList = useMemo(
    () => Object.values(temporarySessions).sort((a, b) => (
      Date.parse(b.createdAt ?? "") - Date.parse(a.createdAt ?? "")
    )),
    [temporarySessions],
  );

  return {
    temporarySessions, setTemporarySessions, temporarySessionList, pendingTemporaryDiscardsRef,
    disconnectedTemporaryKeys, setDisconnectedTemporaryKeys, disconnectedTemporaryKeysRef,
    disconnectedTemporaryToastRef, temporaryChatEnabled, setTemporaryChatEnabled,
  };
}

type TemporaryState = ReturnType<typeof useTemporaryChatState>;

interface TemporaryChatOptions {
  client: NanobotClient;
  draftStore: ComposerDraftStore;
  caches: ReturnType<typeof useThreadCaches>;
  location: Pick<ReturnType<typeof useShellLocation>,
    "activeKey" | "view" | "creationNavigation" | "setSessionSearchOpen" | "setWorkspaceError" | "temporarySessionsRef">;
  navigate: Navigate;
  runningChatIds: ReadonlySet<string>;
  t: TFunction;
  showToast: NonNullable<ReturnType<typeof useToast>>;
}

export function useTemporaryChatActions(state: TemporaryState, {
  client, draftStore, caches, location, navigate, runningChatIds, t, showToast,
}: TemporaryChatOptions) {
  const {
    temporarySessions, setTemporarySessions, temporarySessionList, pendingTemporaryDiscardsRef,
    setDisconnectedTemporaryKeys, disconnectedTemporaryKeysRef, disconnectedTemporaryToastRef,
    temporaryChatEnabled, setTemporaryChatEnabled,
  } = state;
  const { activeKey, view, creationNavigation, setSessionSearchOpen, setWorkspaceError, temporarySessionsRef } = location;
  const { retainedTemporaryChatIdsRef, filePreviewStore, threadMessageCache } = caches;

  useEffect(() => {
    temporarySessionsRef.current = temporarySessions;
  }, [temporarySessions]);

  useEffect(() => {
    if (view === "chat" && !activeKey) return;
    setTemporaryChatEnabled(false);
  }, [activeKey, view]);

  useEffect(() => {
    const handleBeforeUnload = (event: BeforeUnloadEvent) => {
      const hasActiveTemporary = Object.keys(temporarySessionsRef.current).length > 0
        || pendingTemporaryDiscardsRef.current.size > 0;
      const tempDraft = draftStore.get("new:temporary");
      const hasTemporaryDraft = Boolean(
        tempDraft
        && (tempDraft.text.trim().length > 0 || tempDraft.attachments.length > 0 || tempDraft.quotedContext),
      );
      if (!hasActiveTemporary && !hasTemporaryDraft) return;
      event.preventDefault();
      event.returnValue = "";
    };
    window.addEventListener("beforeunload", handleBeforeUnload);
    return () => window.removeEventListener("beforeunload", handleBeforeUnload);
  }, [draftStore]);

  useEffect(() => () => {
    for (const session of Object.values(temporarySessionsRef.current)) {
      client.discardTemporaryChat(session.chatId);
    }
    for (const { session } of pendingTemporaryDiscardsRef.current.values()) {
      client.discardTemporaryChat(session.chatId);
    }
    pendingTemporaryDiscardsRef.current.clear();
  }, [client]);

  const onCreateTemporaryChat = useCallback(
    async (
      workspaceScope?: WorkspaceScopePayload | null,
      initialMessage?: string,
      modelPreset?: string | null,
      onAssigned?: (chatId: string) => void,
    ) => {
      const visit = ++creationNavigation.current;
      const chatId = await client.newTemporaryChat();
      const confirmedPreset = modelPreset ? await switchModelPreset(client, chatId, modelPreset).catch((error: unknown) => {
        client.discardTemporaryChat(chatId);
        throw error;
      }) : null;
      if (visit !== creationNavigation.current) {
        client.discardTemporaryChat(chatId);
        return null;
      }
      onAssigned?.(chatId);
      const session = createTemporaryChatSession(chatId);
      const restrictedScope = workspaceScope
        ? normalizeWorkspaceScope(scopeWithAccessMode(workspaceScope, "restricted"))
        : null;
      const nextSession: ChatSummary = {
        ...session,
        preview: initialMessage ?? "",
        modelPreset: confirmedPreset,
        ...(restrictedScope ? { workspaceScope: restrictedScope } : {}),
      };
      setTemporarySessions((current) => ({
        ...current,
        [nextSession.key]: nextSession,
      }));
      setTemporaryChatEnabled(false);
      setWorkspaceError(null);
      setSessionSearchOpen(false);
      navigate({
        view: "chat",
        activeKey: nextSession.key,
        settingsSection: "overview",
        temporary: true,
      }, { animate: false, preserveTransition: Boolean(onAssigned) });
      return nextSession.chatId;
    },
    [client, navigate],
  );

  const onTemporaryChatEnabledChange = useCallback((enabled: boolean) => {
    if ((view !== "chat" && view !== "overview") || (view === "chat" && activeKey)) return;
    if (enabled === temporaryChatEnabled) return;
    transitionSession(() => {
      setTemporaryChatEnabled(enabled);
      setWorkspaceError(null);
    }, true, "session-hero");
  }, [activeKey, setTemporaryChatEnabled, setWorkspaceError, temporaryChatEnabled, view]);

  const onCloseTemporaryChat = useCallback((key: string) => {
    const session = temporarySessionsRef.current[key];
    if (!session) return;
    const hasMessages = threadMessageCache.readLoadedMessages(key).some((group) => group.length > 0)
      || threadMessageCache.readLoadedMessages(session.chatId).some((group) => group.length > 0)
      || session.preview.trim().length > 0
      || runningChatIds.has(session.chatId);
    const draft = draftStore.get(key);
    const hasDraft = Boolean(
      draft && (draft.text.trim().length > 0 || draft.attachments.length > 0 || draft.quotedContext),
    );
    const needsUndo = hasMessages || hasDraft;
    const wasDisconnected = disconnectedTemporaryKeysRef.current.has(key);
    const wasActive = activeKey === key;
    const previousRoute = wasActive ? readShellRoute() : null;

    if (needsUndo) {
      pendingTemporaryDiscardsRef.current.set(key, { session, wasDisconnected });
      retainedTemporaryChatIdsRef.current.add(session.chatId);
    }

    const remaining = temporarySessionList.filter((item) => item.key !== key);
    const nextSessions = Object.fromEntries(remaining.map((item) => [item.key, item]));
    const applyRemoval = () => {
      temporarySessionsRef.current = nextSessions;
      setTemporarySessions(nextSessions);
      setDisconnectedTemporaryKeys((current) => {
        if (!current.has(key)) return current;
        const next = new Set(current);
        next.delete(key);
        if (next.size === 0) {
          disconnectedTemporaryToastRef.current?.dismiss();
          disconnectedTemporaryToastRef.current = null;
        }
        return next;
      });
    };

    if (!needsUndo) {
      client.discardTemporaryChat(session.chatId);
    }
    let fallbackHash: string | null = null;
    if (wasActive) {
      transitionSession(() => {
        applyRemoval();
        setWorkspaceError(null);
        navigate({
          view: "chat",
          activeKey: remaining[0]?.key ?? null,
          settingsSection: "overview",
          ...(remaining[0] ? { temporary: true } : {}),
        }, { replace: true, preserveTransition: true });
        fallbackHash = window.location.hash;
      }, true, remaining[0] ? "session" : "session-hero");
    } else {
      applyRemoval();
    }

    if (needsUndo) {
      const title = deriveTemporaryChatTitle(session.preview, t("temporaryChat.title"));
      showToast({
        message: t("temporaryChat.closingToast"),
        detail: title,
        tone: "pending",
        action: {
          label: t("toast.undo"),
          run: () => {
            const entry = pendingTemporaryDiscardsRef.current.get(key);
            if (!entry) return;
            pendingTemporaryDiscardsRef.current.delete(key);
            const restored = { ...temporarySessionsRef.current, [key]: entry.session };
            temporarySessionsRef.current = restored;
            setTemporarySessions(restored);
            if (entry.wasDisconnected) {
              setDisconnectedTemporaryKeys((current) => new Set([...current, key]));
            }
            if (previousRoute && fallbackHash !== null && window.location.hash === fallbackHash) {
              navigate(previousRoute, { replace: true, animate: false });
            }
          },
        },
        onExpire: () => {
          const entry = pendingTemporaryDiscardsRef.current.get(key);
          if (!entry) return;
          pendingTemporaryDiscardsRef.current.delete(key);
          retainedTemporaryChatIdsRef.current.delete(entry.session.chatId);
          client.discardTemporaryChat(entry.session.chatId);
          threadMessageCache.delete(entry.session.chatId);
          threadMessageCache.delete(entry.session.key);
          filePreviewStore.delete(entry.session.key);
          draftStore.delete(entry.session.key);
        },
      });
    }
  }, [activeKey, client, draftStore, filePreviewStore, navigate, runningChatIds, showToast, t, temporarySessionList, threadMessageCache]);

  return { onCreateTemporaryChat, onCloseTemporaryChat, onTemporaryChatEnabledChange };
}

export function useTemporaryChatDisconnect(state: TemporaryState, {
  client, filePreviewStore, temporarySessionsRef, showToast, t,
}: Pick<TemporaryChatOptions, "client" | "showToast" | "t"> & {
  filePreviewStore: FilePreviewStore;
  temporarySessionsRef: React.MutableRefObject<Record<string, ChatSummary>>;
}) {
  const { setTemporarySessions, setDisconnectedTemporaryKeys, disconnectedTemporaryToastRef } = state;
  useEffect(() => {
    let wasOpen = client.status === "open";
    return client.onStatus((status) => {
      if (status === "open") {
        wasOpen = true;
        return;
      }
      if (!wasOpen) return;
      wasOpen = false;
      filePreviewStore.clear();
      const currentTemps = temporarySessionsRef.current;
      if (Object.keys(currentTemps).length === 0) return;
      const route = readShellRoute();
      const viewedKey = route.temporary && route.activeKey && currentTemps[route.activeKey]
        ? route.activeKey
        : null;
      if (viewedKey) {
        const preserved = { [viewedKey]: currentTemps[viewedKey] };
        temporarySessionsRef.current = preserved;
        setTemporarySessions(preserved);
        setDisconnectedTemporaryKeys((current) => {
          const next = new Set(current);
          next.add(viewedKey);
          return next;
        });
        disconnectedTemporaryToastRef.current?.dismiss();
        disconnectedTemporaryToastRef.current = showToast({
          message: t("temporaryChat.disconnectedToast"),
          tone: "info",
          persistent: true,
          dedupeKey: "temporary-chat-disconnected",
          secondaryAction: { label: t("common.dismiss") },
        });
        return;
      }
      temporarySessionsRef.current = {};
      setTemporarySessions({});
      setDisconnectedTemporaryKeys((current) => current.size > 0 ? new Set() : current);
    });
  }, [client, filePreviewStore, showToast, t]);
}
