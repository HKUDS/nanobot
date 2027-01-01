import { useCallback, useState } from "react";
import { useTranslation } from "react-i18next";
import type { FirstMessageOptions } from "@/application/composer/delivery";
import type { SendAttachment, SendOptions } from "@/application/composer/message";
import type { SubagentHandoffMessage } from "@/components/thread/SubagentTasks";
import { transitionSession } from "@/components/thread/session-transition";
import { useToast } from "@/components/ui/toast";
import { displayTitle } from "@/lib/format";
import { useClient } from "@/providers/ClientProvider";
import type { SessionOverlay } from "./useSessionOverlay";
import type { ShellCatalog } from "./useShellCatalog";
import { chatRoute, type ShellNavigation } from "./useShellNavigation";
import type { TemporaryChats } from "./useTemporaryChats";

type CreateChat = NonNullable<FirstMessageOptions["onCreateChat"]>;

export function useChatCreation(catalog: ShellCatalog, nav: ShellNavigation, temporary: TemporaryChats, overlay: SessionOverlay) {
  const { client } = useClient();
  const { t } = useTranslation();
  const showToast = useToast()!;
  const { sessions, createChat, forkChat, refresh } = catalog.source;
  const { title_overrides } = catalog.sidebar.state;
  const { navigate, commit, beginCreation, expectSession, setWorkspaceError, setTemporaryEnabled, setSearchOpen } = nav;
  const { activeWorkspaceScope, rememberCreatedScope } = overlay;
  const { create, save } = temporary;
  const [forkingChatId, setForkingChatId] = useState<string | null>(null);
  const [pendingFirstMessage, setPending] = useState<FirstMessageOptions["pendingFirstMessage"]>(null);
  const onPendingFirstMessageConsumed = useCallback((id: string) => {
    setPending(current => current?.id === id ? null : current);
  }, []);

  const start = useCallback(async (ephemeral: boolean, ...args: Parameters<CreateChat>) => {
    const [workspace, message, preset, assigned] = args;
    const stillVisiting = beginCreation();
    const scope = workspace ?? activeWorkspaceScope;
    try {
      const temp = ephemeral ? await create(workspace, message, preset) : null;
      const id = temp?.chatId ?? await createChat(scope, preset, message);
      if (!stillVisiting()) {
        if (temp) client.discardTemporaryChat(id);
        return null;
      }
      assigned?.(id);
      const key = `websocket:${id}`;
      if (temp) {
        save(temp);
        setTemporaryEnabled(false);
        setWorkspaceError(null);
        setSearchOpen(false);
      } else expectSession(key);
      navigate(chatRoute(key), { animate: false, preserveTransition: Boolean(assigned) });
      if (!temp && scope) rememberCreatedScope(id, scope);
      return id;
    } catch (error) {
      if (!ephemeral && !stillVisiting()) return null;
      if (ephemeral || !(error instanceof Error && error.message.startsWith("workspace_scope_rejected:"))) throw error;
      setWorkspaceError(t("errors.workspaceScopeRejected.body"));
      return null;
    }
  }, [activeWorkspaceScope, beginCreation, client, create, createChat, expectSession, navigate,
    rememberCreatedScope, save, setSearchOpen, setTemporaryEnabled, setWorkspaceError, t]);
  const onCreateChat = useCallback<CreateChat>((...args) => start(nav.temporaryEnabled, ...args), [nav.temporaryEnabled, start]);
  const onStartAutomationChat = useCallback(async (content: string, images?: SendAttachment[], options?: SendOptions, preset?: string | null) => {
    const chatId = await start(false, options?.workspaceScope, content, preset);
    if (!chatId) return false;
    setPending({ id: crypto.randomUUID(), chatId, content, images, options });
    return true;
  }, [start]);
  const onOpenSubagentChat = useCallback(async (key: string, message?: SubagentHandoffMessage, beforeNavigate?: () => void) => {
    expectSession(key);
    const chatId = key.startsWith("websocket:") ? key.slice("websocket:".length) : null;
    await refresh().catch(() => { /* Deep-link hydration can proceed without a fresh catalog. */ });
    transitionSession(() => {
      beforeNavigate?.();
      if (chatId && message) {
        const id = `subagent-handoff:${chatId}:${Date.now()}:${Math.random().toString(36).slice(2, 8)}`;
        setPending({ ...message, id, chatId });
      }
      commit(chatRoute(key), { viewed: true, focusComposer: true });
    }, true, "promote-subagent");
  }, [commit, expectSession, refresh]);
  const onForkChat = useCallback(async (sourceChatId: string, beforeUserIndex: number) => {
    const source = sessions.find(row => row.chatId === sourceChatId);
    if (forkingChatId || !source || source.kind === "channel") return null;
    const stillVisiting = beginCreation();
    setForkingChatId(sourceChatId);
    try {
      const title = displayTitle(source, title_overrides, t("chat.newChat"));
      const id = await forkChat(sourceChatId, beforeUserIndex, t("chat.forkTitle", { title }));
      if (stillVisiting()) navigate(chatRoute(`websocket:${id}`));
      return id;
    } catch (error) {
      showToast({ message: t("message.forkFromHere"), detail: error instanceof Error ? error.message : String(error), tone: "error" });
      return null;
    } finally {
      setForkingChatId(null);
    }
  }, [beginCreation, forkChat, forkingChatId, navigate, sessions, showToast, t, title_overrides]);

  return { forkingChatId, onStartAutomationChat, onForkChat, onOpenSubagentChat,
    firstMessage: { onCreateChat, pendingFirstMessage, onPendingFirstMessageConsumed } };
}
