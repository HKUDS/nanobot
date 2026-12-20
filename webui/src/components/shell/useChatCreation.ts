import { useCallback, useState } from "react";
import type { useToast } from "@/components/ui/toast";
import type { useSessions } from "@/hooks/useSessions";
import type { SendAttachment, SendOptions } from "@/hooks/useNanobotStream";
import { displayTitle } from "@/lib/format";
import type { ChatSummary, SidebarStatePayload, WorkspaceScopePayload } from "@/lib/types";
import { normalizeWorkspaceScope } from "@/lib/workspace";
import type { TFunction } from "i18next";
import type { Navigate } from "./useShellNavigation";

interface ChatCreationOptions {
  t: TFunction;
  showToast: NonNullable<ReturnType<typeof useToast>>;
  sessions: readonly ChatSummary[];
  createChat: ReturnType<typeof useSessions>["createChat"];
  forkChat: ReturnType<typeof useSessions>["forkChat"];
  sidebarState: SidebarStatePayload;
  creationNavigation: React.MutableRefObject<number>;
  setWorkspaceError: (message: string | null) => void;
  setWorkspaceOverrides: React.Dispatch<React.SetStateAction<Record<string, WorkspaceScopePayload>>>;
  pendingCreatedSessionKeyRef: React.MutableRefObject<string | null>;
  navigate: Navigate;
  activeWorkspaceScope: WorkspaceScopePayload | null;
}

export function useChatCreation({
  t, showToast, sessions, createChat, forkChat, sidebarState, creationNavigation,
  setWorkspaceError, setWorkspaceOverrides, pendingCreatedSessionKeyRef, navigate,
  activeWorkspaceScope,
}: ChatCreationOptions) {
  const [forkingChatId, setForkingChatId] = useState<string | null>(null);
  const [pendingAutomationMessage, setPendingAutomationMessage] = useState<{
    id: string;
    chatId: string;
    content: string;
    images?: SendAttachment[];
    options?: SendOptions;
  } | null>(null);

  const onCreateChat = useCallback(async (
    workspaceScope?: WorkspaceScopePayload | null,
    initialMessage?: string,
    modelPreset?: string | null,
    onAssigned?: (chatId: string) => void,
  ) => {
    const visit = ++creationNavigation.current;
    try {
      const scope = workspaceScope ?? activeWorkspaceScope;
      const chatId = await createChat(scope, modelPreset, initialMessage);
      if (visit !== creationNavigation.current) return null;
      onAssigned?.(chatId);
      const key = `websocket:${chatId}`;
      pendingCreatedSessionKeyRef.current = key;
      navigate({
        view: "chat",
        activeKey: key,
        settingsSection: "overview",
      }, { animate: false, preserveTransition: Boolean(onAssigned) });
      if (scope) {
        setWorkspaceOverrides((current) => ({
          ...current,
          [chatId]: normalizeWorkspaceScope(scope),
        }));
      }
      return chatId;
    } catch (e) {
      if (visit !== creationNavigation.current) return null;
      if (e instanceof Error && e.message.startsWith("workspace_scope_rejected:")) {
        setWorkspaceError(t("errors.workspaceScopeRejected.body"));
        return null;
      }
      throw e;
    }
  }, [activeWorkspaceScope, createChat, navigate, t]);

  const onStartAutomationChat = useCallback(async (
    content: string,
    images?: SendAttachment[],
    options?: SendOptions,
    modelPreset?: string | null,
  ) => {
    const chatId = await onCreateChat(
      options?.workspaceScope ?? activeWorkspaceScope,
      content,
      modelPreset,
    );
    if (!chatId) return false;
    setPendingAutomationMessage({
      id: crypto.randomUUID(),
      chatId,
      content,
      images,
      options,
    });
    return true;
  }, [activeWorkspaceScope, onCreateChat]);

  const onPendingAutomationMessageConsumed = useCallback((id: string) => {
    setPendingAutomationMessage((current) => current?.id === id ? null : current);
  }, []);

  const onForkChat = useCallback(async (
    sourceChatId: string,
    beforeUserIndex: number,
  ) => {
    if (forkingChatId) return null;
    const sourceSession = sessions.find((session) => session.chatId === sourceChatId);
    if (!sourceSession || sourceSession.kind === "channel") return null;
    const visit = ++creationNavigation.current;
    setForkingChatId(sourceChatId);
    try {
      const sourceTitle = displayTitle(sourceSession, sidebarState.title_overrides, t("chat.newChat"));
      const chatId = await forkChat(
        sourceChatId,
        beforeUserIndex,
        t("chat.forkTitle", { title: sourceTitle }),
      );
      if (visit !== creationNavigation.current) return chatId;
      navigate({
        view: "chat",
        activeKey: `websocket:${chatId}`,
        settingsSection: "overview",
      });
      return chatId;
    } catch (e) {
      showToast({ message: t("message.forkFromHere"), detail: e instanceof Error ? e.message : String(e), tone: "error" });
      return null;
    } finally {
      setForkingChatId(null);
    }
  }, [forkChat, forkingChatId, navigate, sessions, showToast, sidebarState.title_overrides, t]);

  return {
    forkingChatId, pendingAutomationMessage, setPendingAutomationMessage, onCreateChat,
    onStartAutomationChat, onPendingAutomationMessageConsumed, onForkChat,
  };
}
