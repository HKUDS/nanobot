import { createElement, Suspense, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type ComponentProps, type ComponentType, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { useTranslation } from "react-i18next";
import i18n from "i18next";
import { FilePreviewAvailabilityProvider } from "@/components/FilePreviewAvailabilityContext";
import { LinkPreviewProvider } from "@/components/link-preview-context";
import { FileActionsProvider } from "@/components/file-actions-context";
import { SessionHandleLabel } from "@/components/SessionHandleLabel";
import { useSandboxNotice } from "@/components/thread/useSandboxNotice";
import { SubagentTasksContext, type SubagentTasksContextValue } from "./subagent-tasks-context";
import type { OpenSubagentChat, SubagentComposerSlotProps } from "./SubagentTasks";
import { latestSubagentInputKey, resolveParentSession } from "@/lib/subagent-tasks";
import { ComposerDraftStore, mergeDraftQuotes, type ComposerDraft, type DraftQuote, type DraftQuotes } from "@/lib/composer-draft";
import { SelectionToolbarContext } from "./selection-toolbar-context";
import { TextHighlights, revealQuote } from "./quote-ranges";
import { ThreadComposer } from "@/components/thread/ThreadComposer";
import { WorkspaceCommands } from "@/hooks/useWorkspaceCommand";
import { ShakeBox } from "@/components/ui/motion-primitives";
import { useGatewayOfflineState } from "@/hooks/useGatewayOfflineState";
import { ComposerUsagePopover, preloadContextInspector, type ComposerContextUsage, type ComposerRoundUsage, type ComposerUsageControl } from "@/components/thread/ComposerUsagePopover";
import { ThreadHeader, ThreadHeaderActions } from "@/components/thread/ThreadHeader";
import { LocalToastViewport, PersistentToast, ThreadToastViewport, ToastProvider, useToast, type ToastController } from "@/components/ui/toast";
import { isImageRequestFailure, modelFailureLine, resolveModelRequestFailureCopy } from "@/lib/model-request-failure";
import type { ThreadViewportHandle } from "@/components/thread/ThreadViewport";
import { ThreadThemeScene } from "@/components/thread/ThreadThemeScene";
import { WelcomeThreadViewport } from "@/components/thread/WelcomeThreadViewport";
import { ExecSessionCommandsContext } from "@/components/thread/activity/exec-session-context";
import { McpCatalogContext, useMcpPresetCatalog } from "@/hooks/useMcpPresetCatalog";
import type { ChatSummary, CliAppInfo, CliAppsPayload, FilePreviewPayload, FileReferenceMetadata, ProjectDirectory, SettingsPayload, SkillSummary, SlashCommand, UIMessage, WorkspaceScopePayload } from "@/lib/types";
import { providerDisplayLabel } from "@/lib/provider-brand";
import { lazyNamed, lazyWithPreload } from "@/lib/lazy-with-preload";
import { cn } from "@/lib/utils";
import { useClient } from "@/providers/ClientProvider";
import { usePanelEscape, usePromptNavigatorTrigger, useThreadPaneLayout } from "./useThreadPaneLayout";
import { paneTarget, paneView } from "@/application/pane/view";
import { useThreadHistory, useThreadHistoryRefresh } from "./useThreadHistory";
import { preloadGoalIsland, useThreadGoal } from "./useThreadGoal";
import { LazyThreadConversationViewport } from "./lazy-thread-viewport";
import { TranscriptSkeleton } from "@/components/StartupConversation";
import { SkeletonStatus } from "@/components/settings/shared/SkeletonStatus";
import { ApiError, fetchFilePreview, fetchFilePreviewAvailability, fetchFileReferenceMetadata, fetchInstalledCliApps, fetchSettings, listSlashCommands, type SearchMessageTarget } from "@/lib/api";
import { CLI_APPS_CHANGED_EVENT, installedCliAppsFromPayload, isCliAppsPayload } from "@/lib/cli-app-events";
import { installedMcpPresetsFromPayload } from "@/lib/mcp-preset-events";
import { getToolsCatalog } from "@/lib/tools-catalog-cache";
import { Pane, paneSidebar } from "@/application/pane/pane";
import { useFilePreviewState, type FilePreviewStore } from "@/hooks/useFilePreviewState";
import { useFilePreviewResize } from "@/hooks/useFilePreviewResize";
import { composerUsageSnapshots, type ComposerUsageSnapshot } from "@/lib/model-request";
import { createSendingMessage, useNanobotStream } from "@/hooks/useNanobotStream";
import { composerContextSnapshots } from "@/lib/context-graph";
import { useWorkspaceBrowser } from "@/hooks/useWorkspaceBrowser";
import { isLocalAttachment } from "../../../../packages/client-events/attachments";
import { FirstMessageDelivery, idle, recordNewTurn, scopedOptions, trackSubmission, type FirstMessageOptions, type OpeningState, type WatchAttachmentDelivery } from "@/application/composer/delivery";
import type { Message, SendAttachment, SendOptions } from "@/application/composer/message";
import { finishSessionTransition, transitionSession } from "./session-transition";
import { copyTextToClipboard } from "@/lib/clipboard";
import type { NanobotClient } from "@/lib/nanobot-client";
import { createFilePreviewResource } from "@/lib/file-preview-resource";
import { draftScope, migrateNewChatDraft, watchUpload } from "@/application/composer/draft";
import type { QuoteSelection } from "./AssistantSelectionAction";
import { useToastAttempt } from "@/hooks/useToastAttempt";
import { useSessionModelOptions } from "@/hooks/useSessionModelOptions";
import { ModelFallbackNotice } from "@/components/thread/ModelFallbackNotice";
import { modelPresetOptionsFromSettings, toModelBadgeInfo } from "@/components/thread/model-preset";
import { switchModelPreset } from "@/lib/switch-model-preset";
import { ThreadMessageCache } from "@/lib/thread-message-cache";
import "@/components/conversation-placeholders.css";
export type { FirstMessageOptions };
type Prompt = ReturnType<typeof createSendingMessage>;
type AvailabilityEntry = { available?: boolean; promise: Promise<boolean>; revision: number };
const FILE_PREVIEW_CLOSE_ANIMATION_MS = 320;
const EMPTY_SESSIONS: ChatSummary[] = [];
const EMPTY_TEMPORARY_CHAT_IDS: readonly string[] = [];
const EMPTY_TITLE_OVERRIDES: Record<string, string> = {};
const EMPTY_SKILLS: SkillSummary[] = [];
const NOOP = () => {};
const FilePreviewPanel = lazyNamed(() => import("@/components/FilePreviewPanel"), m => m.FilePreviewPanel);
const PreviewPane = lazyNamed(() => import("@/components/PreviewPane"), m => m.PreviewPane);
// Each optional surface suspends independently. The viewport has its own warm
// fallback so loading an action never replaces the conversation or composer.
function lazySurface<Props extends object>(load: () => Promise<ComponentType<Props>>) {
  const Surface = lazyWithPreload(async () => ({ default: await load() }));
  const Slot = (props: Props) => <Suspense fallback={null}>{createElement(Surface, props)}</Suspense>;
  return Object.assign(Slot, { preload: Surface.preload });
}
const SubagentTasksHost = lazySurface(async () => (await import("./SubagentTasks")).SubagentTasksHost);
const SubagentTaskDock = lazySurface(async () => (await import("./SubagentTaskDock")).SubagentTaskDock);
const SessionInfoPopover = lazySurface(async () => (await import("./SessionInfoPopover")).SessionInfoPopover);
const PromptNavigator = lazySurface(async () => (await import("./PromptNavigator")).PromptNavigator);
const RecoveryNotice = lazySurface(async () => (await import("./RecoveryNotice")).RecoveryNotice);
const StreamErrorNotice = lazySurface(async () => (await import("./StreamErrorNotice")).StreamErrorNotice);
const SandboxNotice = lazySurface(async () => (await import("./SandboxNotice")).SandboxNotice);
export function preloadThreadShellSubtrees(): Promise<unknown> {
  const surfaces = [
    LazyThreadConversationViewport, SubagentTasksHost, SubagentTaskDock, SessionInfoPopover,
    PromptNavigator, RecoveryNotice, StreamErrorNotice, SandboxNotice,
  ];
  return Promise.all([
    ...surfaces.map(surface => surface.preload()), preloadContextInspector(), preloadGoalIsland(),
    Promise.all([FilePreviewPanel.preload(), PreviewPane.preload()])
  ]);
}
function latestActiveTurnId(messages: UIMessage[], runStartedAt: number | null): string | null {
  let latest: string | null = null;
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const { turnId, isStreaming, role, createdAt } = messages[i];
    if (!turnId) continue;
    if (isStreaming) return turnId;
    if (!latest && role !== "user" && runStartedAt !== null && createdAt >= runStartedAt * 1000) latest = turnId;
  }
  return latest;
}
async function createLocalTrigger(
  client: NanobotClient, chatId: string, content: string,
  options: { workspaceScope?: WorkspaceScopePayload | null; intent?: "create_automation" },
  notify: ReturnType<typeof useToast>,
) {
  const { t } = i18n;
  try {
    if (client.status !== "open") throw new Error(t("connection.closed"));
    const reply = await client.sendSystemCommand(chatId, content, options);
    const trigger = reply?.command_result?.command === "/trigger" ? reply.command_result.trigger : null;
    if (!trigger?.name || !trigger.command) throw new Error(reply?.text || t("message.agentActivity.commandFailed"));
    const copy = async () => {
      if (await copyTextToClipboard(trigger.command)) notify?.({ message: t("fileActions.copied"), tone: "success" });
      else notify?.({ message: t("fileActions.failed"), tone: "error", action: { label: t("common.retry"), run: () => void copy() } });
    };
    notify?.({
      message: t("toast.triggerCreated", { name: trigger.name }), tone: "success",
      action: { label: t("common.copyCommand"), run: () => void copy() },
    });
  } catch (error) {
    notify?.({ message: error instanceof Error ? error.message : t("message.agentActivity.commandFailed"), tone: "error" });
  }
}
function summarizeUsage(snapshots: ComposerUsageSnapshot[]) {
  let composerContextUsage: ComposerContextUsage | null = null;
  const recent: ComposerRoundUsage[] = [];
  const seen = new Set<string>();
  for (let i = snapshots.length - 1; i >= 0 && (!composerContextUsage || recent.length < 8); i--) {
    const { compacted, estimatedContextTokens, contextWindowTokens, usage, turnId, id, roundUsages } = snapshots[i];
    if (compacted) {
      if (!composerContextUsage && estimatedContextTokens !== undefined) {
        composerContextUsage = { contextTokens: estimatedContextTokens, contextWindowTokens, estimated: true };
      }
      break;
    }
    const contextTokens = usage?.context_tokens;
    if (!composerContextUsage && contextTokens !== undefined && Number.isFinite(contextTokens) && contextTokens >= 0) {
      composerContextUsage = { contextTokens };
      if (typeof contextWindowTokens === "number") composerContextUsage.contextWindowTokens = contextWindowTokens;
    }
    const turn = turnId || id;
    if (!roundUsages?.length || seen.has(turn) || recent.length === 8) continue;
    seen.add(turn);
    for (let j = roundUsages.length - 1; j >= 0 && recent.length < 8; j--) {
      const { prompt_tokens: inputTokens, cached_tokens, generation_ms } = roundUsages[j];
      if (inputTokens === undefined || !Number.isFinite(inputTokens) || inputTokens <= 0) continue;
      const round: ComposerRoundUsage = { inputTokens };
      if (Number.isFinite(cached_tokens)) round.cachedTokens = cached_tokens;
      if (Number.isFinite(generation_ms)) round.generationMs = generation_ms;
      recent.push(round);
    }
  }
  return { composerContextUsage, composerRoundUsage: recent.reverse(), hasHistory: snapshots.length > 0 };
}
function useInstalledCliApps(requestCount: number, getToken: () => string) {
  const [apps, setApps] = useState<CliAppInfo[]>([]);
  const loadedRef = useRef(false);
  const pendingRef = useRef<Promise<CliAppsPayload> | null>(null);
  useEffect(() => {
    let cancelled = false, refreshQueued = false, refreshAfterFlight = false, refreshing = false, payloadVersion = 0;
    const refresh = async (): Promise<void> => {
      if (refreshing) return;
      refreshing = true;
      const version = payloadVersion;
      const pending = (pendingRef.current ??= fetchInstalledCliApps(getToken()));
      try {
        const payload = await pending;
        if (!cancelled && version === payloadVersion) {
          loadedRef.current = true;
          setApps(installedCliAppsFromPayload(payload));
        }
      } catch {
        // Keep the last successful catalog during transient refresh failures.
      } finally {
        if (pendingRef.current === pending) pendingRef.current = null;
        refreshing = false;
        if (refreshAfterFlight && !cancelled) { refreshAfterFlight = false; void refresh(); }
      }
    };
    if (requestCount && !loadedRef.current) void refresh();
    const onChanged = (event: Event) => {
      const payload = (event as CustomEvent<unknown>).detail;
      if (isCliAppsPayload(payload)) {
        payloadVersion += 1;
        loadedRef.current = true;
        setApps(installedCliAppsFromPayload(payload));
      } else if (refreshing) refreshAfterFlight = true;
      else if (requestCount && document.visibilityState !== "hidden" && !refreshQueued) {
        refreshQueued = true;
        queueMicrotask(() => { refreshQueued = false; if (!cancelled) void refresh(); });
      }
    };
    window.addEventListener(CLI_APPS_CHANGED_EVENT, onChanged);
    return () => { cancelled = true; window.removeEventListener(CLI_APPS_CHANGED_EVENT, onChanged); };
  }, [requestCount, getToken]);
  return apps;
}
function ThreadLoadingSkeleton() {
  const { t } = useTranslation();
  return <SkeletonStatus label={t("thread.loadingConversation")} className="conversation-transcript">
    <TranscriptSkeleton />
  </SkeletonStatus>;
}
type HeaderOptions = Pick<ComponentProps<typeof ThreadHeader>,
  "title" | "onToggleSidebar" | "hideSidebarToggleForHostChrome" | "hideSidebarToggle" | "hideThemeButton" | "onTemporaryChatEnabledChange">;
type WorkspaceOptions = Pick<ComponentProps<typeof ThreadComposer>,
  "workspaceScope" | "workspaceDefaultScope" | "workspaceControls" | "workspaceScopeDisabled" | "workspaceError" | "onWorkspaceScopeChange">;
interface ThreadShellProps extends FirstMessageOptions, WorkspaceOptions, HeaderOptions {
  session: ChatSummary | null; temporary?: boolean; temporaryChatEnabled?: boolean; temporaryReadOnly?: boolean;
  temporaryChatIds?: readonly string[]; openingHistoryKey?: string | null; sessions?: readonly ChatSummary[];
  titleOverrides?: Record<string, string>; messageCache?: ThreadMessageCache; searchTarget?: SearchMessageTarget;
  onTurnEnd?: () => void; onForkChat?: (sourceChatId: string, beforeUserIndex: number) => Promise<string | null>;
  filePreviewStore?: FilePreviewStore; multiplePanes?: boolean; headerActive?: boolean; composerActive?: boolean;
  composerPortalTarget?: HTMLElement | null; settingsSnapshot?: SettingsPayload | null; settingsLoading?: boolean;
  onInspectImagePreset?: (name: string) => void; onOpenModelSettings?: () => void; draftStore?: ComposerDraftStore;
  theme?: "light" | "dark"; onToggleTheme?: () => void; hideHeaderTitle?: boolean; hideHeader?: boolean;
  headerActions?: ReactNode; headerPortalTarget?: HTMLElement | null; actionsPortalTarget?: HTMLElement | null;
  goalPortalTarget?: HTMLElement | null; composerTargetControl?: ReactNode; navigationFrame?: HTMLElement | null;
  commandScope?: React.ContextType<typeof WorkspaceCommands>; onNavigationFocus?: () => void;
  composerInputAriaLabel?: string; emptyComposerVariant?: "hero" | "thread"; heroBelowComposer?: ReactNode;
  heroScrollToTopSignal?: number; pendingWorkspaceScope?: WorkspaceScopePayload;
  onOpenSandboxSettings?: (target: "sandbox" | "sandbox-launcher") => void; onOpenSubagentChat?: OpenSubagentChat;
  onSelectSession?: (sessionKey: string) => void; skills?: SkillSummary[];
}
export function ThreadShell(props: ThreadShellProps) {
  const notify = useToast();
  return <ToastProvider scopeKey={props.session?.key ?? props.openingHistoryKey ?? null}>
    <ThreadShellContent {...props} notify={notify} />
  </ToastProvider>;
}
function ThreadShellContent(props: ThreadShellProps & { notify: ReturnType<typeof useToast> }) {
  const { t, i18n: activeI18n } = useTranslation();
  const {
    session, title, sessions = EMPTY_SESSIONS, titleOverrides = EMPTY_TITLE_OVERRIDES, searchTarget,
    temporaryChatEnabled = false, temporaryReadOnly = false, pendingWorkspaceScope, workspaceScope = null,
    workspaceDefaultScope = null, workspaceControls = null, settingsSnapshot = null, settingsLoading = false,
    skills = EMPTY_SKILLS, heroBelowComposer, heroScrollToTopSignal, onOpenSandboxSettings, onInspectImagePreset,
    onOpenModelSettings, onSelectSession, hideHeader, headerPortalTarget, actionsPortalTarget, goalPortalTarget,
    multiplePanes = false, headerActive = true, composerActive = true, composerPortalTarget, filePreviewStore,
    draftStore, messageCache, temporaryChatIds = EMPTY_TEMPORARY_CHAT_IDS, onTurnEnd, onForkChat, onCreateChat,
    pendingFirstMessage, onPendingFirstMessageConsumed, notify,
  } = props;
  const target = paneTarget(session, props.openingHistoryKey ?? null, props.temporary ?? false);
  const { chatId, streamChatId, historyKey, channelSession, temporary, previewSessionKey, waitingForSession, welcome } = target;
  const { client, ingressLimits, token, getToken, modelName, webuiCapabilities } = useClient();
  const { status: connectionStatus, disconnected: connectionOffline } = useGatewayOfflineState(client);
  const online = connectionStatus === "open";
  // Workspace browser & attachment inspection
  const { loadWorkspaceProjects, browseWorkspaceDirectories } = useWorkspaceBrowser(getToken);
  const favoriteWorkspaceProject = useCallback(async (path: string, pinned: boolean) => (
    await client.requestMutation<{ favorite_projects: ProjectDirectory[] }>("workspace.favorite", { path, pinned })
  ).favorite_projects, [client]);
  const resolveWorkspaceProject = useCallback(
    (path: string) => client.requestMutation<ProjectDirectory>("workspace.resolve_project", { path }), [client],
  );
  const inspectAttachment = useCallback(async (path: string) => {
    const result = await client.requestMutation("attachment.inspect", {
      chat_id: chatId, path, ...(!channelSession && workspaceScope ? { workspace_scope: workspaceScope } : {}),
    });
    if (!isLocalAttachment(result)) throw new Error("Invalid attachment metadata");
    return result;
  }, [channelSession, chatId, client, workspaceScope]);
  // Mention catalogs & slash commands
  const mentionSessions = useMemo(() => sessions.filter(item => item.key !== historyKey).map(item => {
    const renamed = titleOverrides[item.key]?.trim();
    return renamed ? { ...item, title: renamed } : item;
  }), [historyKey, sessions, titleOverrides]);
  const [mentionCatalogRequestCount, setMentionCatalogRequestCount] = useState(0);
  const requestMentionCatalogs = useCallback(() => setMentionCatalogRequestCount(count => count + 1), []);
  const cliApps = useInstalledCliApps(mentionCatalogRequestCount, getToken);
  const toolsCatalog = getToolsCatalog(client, token);
  const mcpPayload = useMcpPresetCatalog(toolsCatalog, mentionCatalogRequestCount, true);
  const mcpPresets = useMemo(() => mcpPayload ? installedMcpPresetsFromPayload(mcpPayload) : [], [mcpPayload]);
  const [slashCommands, setSlashCommands] = useState<SlashCommand[]>([]);
  useEffect(() => {
    let cancelled = false;
    void listSlashCommands(getToken()).then(
      commands => { if (!cancelled) setSlashCommands(commands); },
      () => { if (!cancelled) setSlashCommands([]); },
    );
    return () => { cancelled = true; };
  }, [getToken]);
  const availableSlashCommands = useMemo(() => temporary
    ? slashCommands.filter(({ command }) => command === "/model" || command === "/stop")
    : channelSession
      ? slashCommands.filter(({ command }) => command !== "/new" && command !== "/restart" && command !== "/trigger")
      : slashCommands, [channelSession, slashCommands, temporary]);
  const sandboxNotice = useSandboxNotice(client, chatId, webuiCapabilities.includes("webui.sandbox-settings.v1"));
  // File previews & side pane state
  const resolveFileMetadata = useCallback((path: string) => {
    if (!previewSessionKey) return Promise.reject(new Error("No active session"));
    return temporary
      ? client.requestMutation<FileReferenceMetadata>("temporary_chat.file_preview", { chat_id: chatId, path, metadata: true })
      : fetchFileReferenceMetadata(getToken(), previewSessionKey, path);
  }, [chatId, client, getToken, previewSessionKey, temporary]);
  const loadFilePreview = useCallback((path: string) => {
    if (!previewSessionKey) return Promise.reject(new Error("No active session"));
    return temporary
      ? client.requestMutation<FilePreviewPayload>("temporary_chat.file_preview", { chat_id: chatId, path }).catch((error: unknown) => {
        if (error instanceof Error && "status" in error && typeof error.status === "number") throw new ApiError(error.status, error.message);
        throw error;
      })
      : fetchFilePreview(getToken(), previewSessionKey, path);
  }, [chatId, client, getToken, previewSessionKey, temporary]);
  const filePreviews = useMemo(() => createFilePreviewResource(loadFilePreview), [loadFilePreview]);
  const fileActions = useMemo(() => ({ resolveMetadata: resolveFileMetadata, loadPreview: filePreviews.load }), [resolveFileMetadata, filePreviews]);
  const { store: previewStore, state: previewState, resolveFile, selectTab, setWidth } = useFilePreviewState(previewSessionKey, filePreviewStore);
  const [pane] = useState(() => new Pane(previewSessionKey, multiplePanes, previewStore));
  const paneSnapshot = useSyncExternalStore(pane.subscribe, pane.getSnapshot, pane.getSnapshot);
  const sidebar = paneSidebar(paneSnapshot, previewSessionKey, previewState);
  const previewOpen = !!sidebar.active;
  useLayoutEffect(() => { pane.visit(previewSessionKey, multiplePanes, previewStore); }, [pane, previewSessionKey, multiplePanes, previewStore]);
  const shellRef = useRef<HTMLElement | null>(null);
  const [sidebarHost, setHost] = useState<HTMLElement | null>(null);
  const setSidebarHost = useCallback((node: HTMLElement | null) => { shellRef.current = node; setHost(node); }, []);
  const { composerMount, inlineComposerHost, setComposerSurface, alignSidebar } = useThreadPaneLayout({
    composerPortalTarget, composerActive, multiplePanes, sidebarOpen: sidebar.open, contextSidebarHost: sidebarHost,
  });
  const { width: previewWidth, panelRef, startResize, cancelResize } = useFilePreviewResize(shellRef, previewOpen, previewState.width, setWidth);
  const { closeFile, openFile, setContextOpen, setSubagentOpen, cancelExit } = useMemo(() => {
    let timer: number | undefined;
    const cancelExit = () => { cancelResize(); window.clearTimeout(timer); timer = undefined; };
    const closeFile = (id?: string) => {
      cancelResize();
      const finish = pane.closeFile(id);
      if (finish) timer = window.setTimeout(() => { timer = undefined; finish(); }, FILE_PREVIEW_CLOSE_ANIMATION_MS);
    };
    const inspector = (kind: "context" | "subagent") => (open: boolean) => { if (open) cancelExit(); pane.setInspector(kind, open); };
    const openFile = (path: string) => { cancelExit(); pane.openFile(path); };
    return { closeFile, openFile, setContextOpen: inspector("context"), setSubagentOpen: inspector("subagent"), cancelExit };
  }, [cancelResize, pane]);
  useEffect(() => cancelExit, [cancelExit, previewSessionKey]);
  usePanelEscape(previewOpen && headerActive, closeFile);
  const onOpenFilePreview = previewSessionKey ? openFile : undefined;
  const submittedTurnId = paneSnapshot.submitted?.chatId === chatId ? paneSnapshot.submitted.turnId : null;
  const [selectionToolbar, setSelectionToolbar] = useState<HTMLDivElement | null>(null);
  const [conversationElement, setConversationElement] = useState<HTMLDivElement | null>(null);
  const [subagentContext, setSubagentContext] = useState<SubagentTasksContextValue | null>(null);
  const viewportRef = useRef<ThreadViewportHandle | null>(null);
  const anchorMessageEdit = useCallback((messageId: string) => {
    viewportRef.current?.cancelAutoScroll();
    viewportRef.current?.jumpToUserPrompt(messageId);
  }, []);
  // Thread stream & history
  const knownTemporaryChatIdsRef = useRef(new Set<string>());
  const [localMessageCache] = useState(() => new ThreadMessageCache(key => knownTemporaryChatIdsRef.current.has(key)));
  const messageCacheRef = useRef(messageCache ?? localMessageCache);
  messageCacheRef.current = messageCache ?? localMessageCache;
  const handleTurnEnd = useCallback(() => { if (chatId) pane.forgetPendingTurn(chatId); onTurnEnd?.(); }, [chatId, onTurnEnd, pane]);
  const stream = useNanobotStream(
    streamChatId, undefined, false, handleTurnEnd, undefined, undefined,
    { key: historyKey, cache: messageCacheRef.current, temporary, readOnly: temporary && temporaryReadOnly },
  );
  const { messages, messagesReady, modelRequests, runStartedAt, isStreaming, history, refreshHistory, recoveryState, streamError, dismissStreamError, transcribeAudio } = stream;
  const { displayMessages, initialHistoryLoading, promptNavigation, sessionCommands, loadTraceDetails } = useThreadHistory(
    { historyKey, waitingForSession, searchTarget, messageCacheRef }, stream,
  );
  useEffect(() => {
    const retained = new Set(temporaryChatIds);
    for (const id of retained) knownTemporaryChatIdsRef.current.add(id);
    for (const cachedId of knownTemporaryChatIdsRef.current) {
      if (retained.has(cachedId)) continue;
      if (!messageCache) messageCacheRef.current.delete(cachedId);
      pane.forgetPendingTurn(cachedId);
      knownTemporaryChatIdsRef.current.delete(cachedId);
    }
  }, [messageCache, temporaryChatIds, pane]);
  const currentRunStartedAt = messagesReady ? runStartedAt : null;
  const turnActive = messagesReady && isStreaming;
  const restoredViewportTurnId = useMemo(
    () => turnActive ? latestActiveTurnId(displayMessages, currentRunStartedAt) : null,
    [currentRunStartedAt, displayMessages, turnActive],
  );
  const canonicalRunTurnId = chatId && turnActive ? client.getRunTurnId(chatId) : null;
  const composerTurnId = turnActive && chatId ? canonicalRunTurnId ?? history.activeTurnId : null;
  const viewportTurnId = turnActive
    ? canonicalRunTurnId ?? pane.pendingTurn(chatId) ?? history.activeTurnId ?? restoredViewportTurnId : null;
  useEffect(() => { if (chatId && messagesReady && !turnActive) pane.forgetPendingTurn(chatId); }, [chatId, messagesReady, turnActive, pane]);
  const handleForkFromMessage = useCallback(async (beforeUserIndex: number) => {
    if (!chatId || !onForkChat) return;
    const forkedChatId = await onForkChat(chatId, beforeUserIndex);
    if (forkedChatId) messageCacheRef.current.delete(`websocket:${forkedChatId}`);
  }, [chatId, onForkChat]);
  const hasAppMentions = useMemo(() => displayMessages.some(message => message.cliApps?.length || message.mcpPresets?.length), [displayMessages]);
  useEffect(() => { if (hasAppMentions) requestMentionCatalogs(); }, [hasAppMentions, requestMentionCatalogs]);
  // Usage projection (cached across streaming text updates)
  const usageCache = useRef<{
    modelRequests: typeof modelRequests; signature: string;
    value: ReturnType<typeof summarizeUsage> & { contextGraphSnapshots: ReturnType<typeof composerContextSnapshots> };
  }>();
  const { composerContextUsage, composerRoundUsage, contextGraphSnapshots, hasHistory } = useMemo(() => {
    if (!messagesReady) {
      usageCache.current = undefined;
      return { ...summarizeUsage([]), contextGraphSnapshots: [] };
    }
    let signature = "";
    for (const m of messages) {
      if (m.kind === "compaction" && m.compaction?.phase === "succeeded") signature += `c:${m.id}:${m.turnId ?? ""}:${m.compaction.turnSeq ?? ""}|`;
      else if (m.role === "assistant" && m.kind !== "trace" && !m.isStreaming) {
        signature += `a:${m.id}:${m.turnId ?? ""}:${m.completedAt ?? ""}:${m.usage ? 1 : 0}:${m.roundUsages?.length ?? 0}|`;
      } else if (m.turnId && modelRequests.has(m.turnId)) signature += `t:${m.turnId}:${m.id}|`;
    }
    const prev = usageCache.current;
    if (prev && prev.modelRequests === modelRequests && prev.signature === signature) return prev.value;
    const value = { ...summarizeUsage(composerUsageSnapshots(messages, modelRequests)), contextGraphSnapshots: composerContextSnapshots(messages, modelRequests) };
    usageCache.current = { modelRequests, signature, value };
    return value;
  }, [messages, modelRequests, messagesReady]);
  const currentGoalState = session && messagesReady ? stream.goalState : undefined;
  const recoveryNeedsDecision = !channelSession && (recoveryState?.status === "awaiting_user" || recoveryState?.status === "failed");
  // File preview availability probe cache
  const availabilityCache = useMemo(() => new Map<string, AvailabilityEntry>(), [previewSessionKey]);
  const availabilityRevisionRef = useRef(displayMessages.length);
  availabilityRevisionRef.current = displayMessages.length;
  const resolveFilePreviewAvailability = useCallback((path: string) => {
    if (!previewSessionKey) return Promise.resolve(false);
    const revision = availabilityRevisionRef.current;
    const cached = availabilityCache.get(path);
    if (cached && (cached.available !== false || cached.revision === revision)) return cached.promise;
    const request = temporary
      ? client.requestMutation<{ available: boolean }>("temporary_chat.file_preview", { chat_id: chatId, path, probe: true }).then(r => r.available)
      : fetchFilePreviewAvailability(getToken(), previewSessionKey, path);
    const pending = request.catch((error: unknown) => (
      error instanceof ApiError && error.status === 404 && /API route not found/i.test(error.message)
    ));
    const entry: AvailabilityEntry = { promise: pending, revision };
    availabilityCache.set(path, entry);
    void pending.then(available => { if (availabilityCache.get(path) === entry) entry.available = available; });
    return pending;
  }, [availabilityCache, getToken, previewSessionKey, temporary, client, chatId]);
  // Draft, quotes, and background attachment upload watcher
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
  const draftStateScope = useMemo(() => ({
    chatId, draftKey, store: activeDraftStore, persistDraft,
    initialQuotes: activeDraftStore.get(draftKey, persistDraft)?.quotedContext ?? null,
  }), [activeDraftStore, chatId, draftKey, persistDraft]);
  const liveDelivery = useMemo(() => ({
    sendToThread: stream.send, recallTurn: stream.recallTurn,
    isTemporary: (id: string) => knownTemporaryChatIdsRef.current.has(id),
    discardCachedMessages: (key: string) => messageCacheRef.current.delete(key),
    recordSubmittedTurn: pane.recordSubmittedTurn,
  }), [stream.send, stream.recallTurn, pane]);
  const activeVisitRef = useRef<{ scope: typeof draftStateScope; target: typeof liveDelivery } | null>(null);
  useLayoutEffect(() => {
    showThreadToastRef.current = showThreadToast;
    activeVisitRef.current = { scope: draftStateScope, target: liveDelivery };
  }, [draftStateScope, liveDelivery, showThreadToast]);
  useLayoutEffect(() => () => {
    activeVisitRef.current = null;
    sendErrorToastRef.current?.dismiss();
    sendErrorToastRef.current = null;
  }, [draftStateScope]);
  const [quote, setQuote] = useState<{ scope: typeof draftStateScope; value: DraftQuotes; revision: number } | null>(null);
  const quotedContext = quote?.scope === draftStateScope ? quote.value : draftStateScope.initialQuotes;
  const restoreRevision = quote?.scope === draftStateScope ? quote.revision : 0;
  const setQuotedContext = useCallback((value: DraftQuotes) => {
    if (activeVisitRef.current?.scope === draftStateScope) setQuote({ scope: draftStateScope, value, revision: restoreRevision });
  }, [draftStateScope, restoreRevision]);
  const [composerFocusSignal, setComposerFocusSignal] = useState(0);
  const quotedUnits = useMemo(() => Array.isArray(quotedContext)
    ? new Set(quotedContext.map(item => item.source?.unit).filter((unit): unit is string => !!unit)) : undefined, [quotedContext]);
  const handleQuoteSelection = useCallback<QuoteSelection>((text, source, focus) => {
    setQuotedContext(mergeDraftQuotes(quotedContext, [{ text, source }]));
    if (focus) setComposerFocusSignal(value => value + 1);
  }, [quotedContext, setQuotedContext]);
  const watchAttachmentDelivery = useCallback<WatchAttachmentDelivery>((targetChatId, turnId, delivery, payload) => {
    // A -> B -> A reuses the draft but attaches a different transcript. Bind storage
    // once, and resolve transcript actions against the currently mounted visit.
    const origin = activeVisitRef.current?.target;
    const { store, draftKey: key, persistDraft: persist } = draftStateScope;
    const live = () => {
      const owner = activeVisitRef.current;
      return owner?.scope.chatId === targetChatId && owner.scope.draftKey === key && owner.scope.store === store ? owner : null;
    };
    watchUpload({
      store, key, persist: persist && !origin?.isTemporary(targetChatId),
      active: () => !!live(),
      recall: id => live()?.target.recallTurn(id),
      invalidate: id => origin?.discardCachedMessages(id),
      restored: value => {
        const owner = live()?.scope;
        if (owner) setQuote(prev => ({ scope: owner, value, revision: (prev?.scope === owner ? prev.revision : 0) + 1 }));
      },
      failed: (message, retry) => {
        sendErrorToastRef.current = showThreadToastRef.current?.({
          tone: "error", message, ...(retry ? { action: { label: t("common.retry"), run: retry } } : {}),
        }) ?? null;
      },
    }, { turnId, delivery }, payload.outgoingDraft, () => {
      const liveTarget = live()?.target;
      if (!liveTarget) return null;
      const sent = liveTarget.sendToThread(payload.content, payload.images, payload.options);
      recordNewTurn(targetChatId, sent, payload.options, liveTarget.recordSubmittedTurn);
      return sent;
    });
  }, [draftStateScope, t]);
  // Model settings, preset switching, fallback notices & model options
  const [settings, setSettings] = useState<SettingsPayload | null>(settingsSnapshot);
  const [modelFallback, setModelFallback] = useState<{ chatId: string; model: string; reauthProvider?: string; dismissed: boolean } | null>(null);
  const sessionModelPreset = session?.modelPreset?.trim() || null;
  const [localModelPreset, setLocalModelPreset] = useState<string | null>(null);
  useEffect(() => setLocalModelPreset(null), [session?.key, sessionModelPreset]);
  const presets = useMemo(() => new Map(settings?.model_presets.map(preset => [preset.name, preset])), [settings]);
  const resolvePreset = useCallback((...candidates: (string | null | undefined)[]) => (
    candidates.find(name => name && (!settings || presets.has(name))) || settings?.agent.model_preset || "default"
  ), [presets, settings]);
  const activeModelPreset = resolvePreset(localModelPreset, sessionModelPreset);
  const inspectorFor = useCallback((preset: string) => onInspectImagePreset
    ? () => onInspectImagePreset(preset) : onOpenModelSettings, [onInspectImagePreset, onOpenModelSettings]);
  const composerModel = useCallback((preset: string, display = preset) => {
    const badge = toModelBadgeInfo(modelName, settings, display);
    return {
      modelLabel: badge.needsSetup ? t("thread.composer.configureModel") : badge.label, modelDetail: badge.model,
      modelPreset: preset, modelProvider: badge.provider, modelProviderLabel: badge.providerLabel,
      modelNeedsSetup: badge.needsSetup, onModelBadgeClick: badge.needsSetup ? onOpenModelSettings : undefined,
      imageInputBlocked: settings?.image_fallback_configured === false && presets.get(preset)?.supports_images === false,
    };
  }, [modelName, onOpenModelSettings, presets, settings, t]);
  const subagentModel = useCallback((name?: string | null) => {
    const preset = resolvePreset(name?.trim());
    return { ...composerModel(preset), onInspectImagePreset: inspectorFor(preset) };
  }, [composerModel, inspectorFor, resolvePreset]);
  const inspectImagePreset = useMemo(() => inspectorFor(activeModelPreset), [activeModelPreset, inspectorFor]);
  const beginPresetError = useToastAttempt(inspectImagePreset);
  const imageRequestError = streamError?.kind === "model_request_failed" && isImageRequestFailure(streamError.errorKind) ? streamError : null;
  useEffect(() => {
    if (!messagesReady || !imageRequestError) return;
    beginPresetError().show?.({
      message: resolveModelRequestFailureCopy(imageRequestError, t).title, tone: "error",
      dedupeKey: `image-request-failed:${imageRequestError.chatId}`,
      action: inspectImagePreset ? { label: t("settings.models.viewPreset"), run: inspectImagePreset } : undefined,
    });
    dismissStreamError();
  }, [dismissStreamError, imageRequestError, inspectImagePreset, messagesReady, beginPresetError, t]);
  useEffect(() => {
    setModelFallback(null);
    if (!chatId) return;
    return client.onChat(chatId, event => {
      if (event.event !== "turn_model_updated") return;
      if (event.fallback !== true) return setModelFallback(null);
      const model = event.model_name.trim();
      if (!model) return;
      const reauthProvider = typeof event.reauth_provider === "string" ? event.reauth_provider.trim() || undefined : undefined;
      setModelFallback(current => current?.chatId === chatId && current.model === model
        && (!reauthProvider || current.reauthProvider === reauthProvider)
        ? current : { chatId, model, reauthProvider, dismissed: false });
    });
  }, [activeModelPreset, chatId, client]);
  const [modelMenuOpen, setModelMenuOpen] = useState(false);
  const { data: modelOptionsData, select: onModelOptionChange, reset: resetModelOptions, sendValue: selectedModelOptions, moveToSession: moveModelOptionsToSession } = useSessionModelOptions({
    sessionKey: session?.key ?? null, preset: activeModelPreset, settings,
    open: modelMenuOpen, disabled: temporary, storedValue: session?.modelOptions,
  });
  const modelScope = useRef(0);
  const [requestedModel, setRequestedModel] = useState<{ scope: number; name: string } | null>(null);
  useLayoutEffect(() => () => { modelScope.current++; }, [client, chatId]);
  const handleModelPresetChange = useCallback((name: string) => {
    const select = (preset: string) => { resetModelOptions(preset); setLocalModelPreset(preset); };
    if (!chatId) return select(name);
    const request = { scope: modelScope.current, name };
    setRequestedModel(request);
    return switchModelPreset(client, chatId, name)
      .then(preset => { if (request.scope === modelScope.current) select(preset); })
      .finally(() => setRequestedModel(current => current === request ? null : current));
  }, [chatId, client, resetModelOptions]);
  const modelPresets = useMemo(() => modelPresetOptionsFromSettings(settings), [settings]);
  const modelOptionsControl = useMemo(() => ({ data: modelOptionsData, onChange: onModelOptionChange }), [modelOptionsData, onModelOptionChange]);
  const displayedModelPreset = requestedModel?.scope === modelScope.current ? requestedModel.name : activeModelPreset;
  const activeModelControls = useMemo(() => composerModel(activeModelPreset, displayedModelPreset), [activeModelPreset, composerModel, displayedModelPreset]);
  const refreshModelSettings = useCallback(async () => {
    try { setSettings(await fetchSettings(getToken())); }
    catch { if (!settingsSnapshot) setSettings(null); }
  }, [getToken, settingsSnapshot]);
  useEffect(() => {
    if (settingsSnapshot) setSettings(settingsSnapshot);
    else if (!settingsLoading) void refreshModelSettings();
  }, [refreshModelSettings, settingsLoading, settingsSnapshot]);
  useEffect(() => client.onRuntimeModelUpdate(refreshModelSettings), [client, refreshModelSettings]);
  const failureLine = streamError?.kind === "model_request_failed" && modelFailureLine(streamError.errorKind, activeI18n);
  const lastRunTurnId = chatId ? client.getRunTurnId(chatId) : null;
  const completedRunTurnId = chatId && lastRunTurnId && client.isRunCompleted(chatId, lastRunTurnId) ? lastRunTurnId : null;
  const queueCompletedTurnIds = useMemo(() => {
    const canonical = history.hasPendingToolCalls ? [] : history.completedTurnIds;
    return completedRunTurnId && !canonical.includes(completedRunTurnId) ? [...canonical, completedRunTurnId] : canonical;
  }, [history.completedTurnIds, completedRunTurnId, history.hasPendingToolCalls]);
  useThreadHistoryRefresh(chatId, historyKey, turnActive, stream);
  // First-message & regular thread delivery
  // Batch the preview handoff with the stream's optimistic turn to keep the same prompt mounted.
  const [openingState, setOpeningState] = useState<OpeningState<Prompt>>(idle);
  const firstDelivery = useMemo(() => new FirstMessageDelivery<Prompt>(activeDraftStore, setOpeningState), [activeDraftStore, client]);
  useLayoutEffect(() => firstDelivery.cancel, [firstDelivery]);
  const withWorkspaceScope = useCallback((options?: SendOptions) => (
    scopedOptions(options, channelSession ? null : workspaceScope, selectedModelOptions())
  ), [channelSession, selectedModelOptions, workspaceScope]);
  // A first prompt owns its original model and workspace. For an external
  // handoff, scope the send here but keep the source payload for upload retries.
  const submitMessage = useCallback((message: Message & { draft?: ComposerDraft; prompt?: Prompt }, options = message.options) => {
    const { content, images, prompt, draft: messageDraft } = message;
    const submitted = options?.createLocalTrigger && chatId
      ? { sideChannel: true as const, delivery: createLocalTrigger(client, chatId, content, { workspaceScope: options.workspaceScope, intent: options.intent }, notify) }
      : stream.send(content, images, options, prompt);
    const result = trackSubmission(chatId, submitted, message, messageDraft, pane.recordSubmittedTurn, watchAttachmentDelivery);
    return { submitted, result };
  }, [chatId, client, notify, pane.recordSubmittedTurn, stream.send, watchAttachmentDelivery]);
  useEffect(() => {
    if (!chatId) return;
    firstDelivery.land(chatId, pending => submitMessage(pending).submitted);
    const consumed = firstDelivery.consume(chatId, pendingFirstMessage, pending => submitMessage(pending, withWorkspaceScope(pending.options)).submitted);
    if (consumed !== undefined) onPendingFirstMessageConsumed?.(consumed);
  }, [chatId, firstDelivery, openingState.pendingFirstTargetChatId, onPendingFirstMessageConsumed, pendingFirstMessage, submitMessage, withWorkspaceScope]);
  const cancelOpeningMessage = useCallback(() => { firstDelivery.cancel(); client.cancelPendingChat?.(); }, [client, firstDelivery]);
  const handleWelcomeSend = useCallback((content: string, images?: SendAttachment[], options?: SendOptions) => {
    const prompt = options?.createLocalTrigger ? undefined : createSendingMessage(content, images, options);
    return firstDelivery.open({
      content, images, options: withWorkspaceScope(options), prompt, draftKey, persistDraft,
      workspaceScope, modelPreset: localModelPreset, create: onCreateChat, moveOptions: moveModelOptionsToSession,
      transition: enter => transitionSession(enter, !!prompt, "session-hero"), finishTransition: finishSessionTransition,
    });
  }, [firstDelivery, draftKey, localModelPreset, moveModelOptionsToSession, onCreateChat, persistDraft, withWorkspaceScope, workspaceScope]);
  const handleThreadSend = useCallback((content: string, images?: SendAttachment[], options?: SendOptions) => {
    if (content.trim() === "/cancel_goal" && options?.sideChannel && client.status !== "open") {
      return Promise.reject(new Error(t("thread.composer.cancelGoalOffline")));
    }
    sendErrorToastRef.current?.dismiss();
    sendErrorToastRef.current = null;
    const outgoingDraft = images?.length ? activeDraftStore.get(draftKey, persistDraft) : undefined;
    const { result } = submitMessage({ content, images, options: withWorkspaceScope(options), draft: outgoingDraft });
    return result instanceof Promise ? result.then(() => true) : result;
  }, [activeDraftStore, client, draftKey, persistDraft, submitMessage, t, withWorkspaceScope]);
  const { openingMessage, landingChatId, pendingFirstTargetChatId } = openingState;
  const booting = openingMessage !== null;
  const lastHeroResetRef = useRef(heroScrollToTopSignal);
  useEffect(() => {
    if (lastHeroResetRef.current === heroScrollToTopSignal) return;
    lastHeroResetRef.current = heroScrollToTopSignal;
    if (!session && booting) cancelOpeningMessage();
  }, [booting, cancelOpeningMessage, heroScrollToTopSignal, session]);
  // Pane view state
  const viewInput = {
    target, draftKey, landingChatId, openingDraftKey: openingMessage?.draftKey,
    hasOpeningPrompt: !!openingMessage?.prompt, hasMessages: displayMessages.length > 0,
    loading: initialHistoryLoading, failed: !!history.error,
  };
  const [prevViewIdentity, setPrevViewIdentity] = useState(() => paneView(null, viewInput).identity);
  const view = paneView(prevViewIdentity, viewInput);
  if (view.identity !== prevViewIdentity) setPrevViewIdentity(view.identity);
  useEffect(() => { if (view.identity.coldStart) void LazyThreadConversationViewport.preload().catch(() => {}); }, [view.identity.coldStart]);
  const firstPrompt = view.showFirstPrompt ? openingMessage?.prompt : undefined;
  const viewportMessages = useMemo(() => firstPrompt ? [firstPrompt] : displayMessages, [firstPrompt, displayMessages]);
  const { identity, opening, initialHistoryFailed, showHeroComposer, welcomeViewport: showWelcomeViewport } = view;
  const composerVariant = showHeroComposer ? props.emptyComposerVariant ?? "hero" : "thread";
  const projectLocked = !session ? booting : session.projectLocked !== false || pendingFirstTargetChatId === chatId || pendingFirstMessage?.chatId === chatId
    || (messagesReady && messages.some(row => row.role === "user" && row.deliveryStatus !== "failed"));
  const handleRevealQuote = useCallback((item: DraftQuote) => {
    viewportRef.current?.cancelAutoScroll();
    if (!shellRef.current || !revealQuote(shellRef.current, item)) {
      showThreadToastRef.current?.({ tone: "info", message: t("message.quoteUnavailable") });
    }
  }, [t]);
  const { goalElement, footerGoalElement } = useThreadGoal(chatId, historyKey, currentGoalState, online, t);
  const composerScope = session ? pendingWorkspaceScope ?? workspaceScope : workspaceScope;
  const composerEnvironment = useMemo(() => ({
    draftStore: activeDraftStore, slashCommands: availableSlashCommands, onMentionSearch: requestMentionCatalogs,
    cliApps, mcpPresets, sessions: mentionSessions, skills, userShellEnabled: !channelSession,
    onInspectAttachment: inspectAttachment, onTranscribeAudio: transcribeAudio, hostOnline: online, connectionOffline,
    workspaceScope: composerScope, workspaceControlsHidden: temporary, workspaceDefaultScope, workspaceControls,
    transcriptionProvider: settingsSnapshot?.transcription?.provider, ingressLimits,
  }), [
    activeDraftStore, availableSlashCommands, requestMentionCatalogs, cliApps, mcpPresets, mentionSessions, skills,
    channelSession, inspectAttachment, transcribeAudio, online, connectionOffline, composerScope, temporary,
    workspaceDefaultScope, workspaceControls, settingsSnapshot?.transcription?.provider, ingressLimits,
  ]);
  const renderSubagentComposer = useCallback(({ task, ...slot }: SubagentComposerSlotProps) => <ThreadComposer key={task.session_key} draftKey={`subagent:${task.session_key}`}
      {...composerEnvironment} {...subagentModel(task.model_preset)} {...slot}
      variant="thread" narrow autoFocus={false} isStreaming={false} workspaceScopeDisabled workspaceProjectLocked />, [composerEnvironment, subagentModel]);
  const subagentsEnabled = !temporary && !!session?.key.startsWith("websocket:") && webuiCapabilities.includes("webui.subagents.v1");
  const subagents = subagentsEnabled ? subagentContext : null;
  const hasSubagentDockTasks = Boolean(subagents?.available && subagents.tasks.length);
  const subagentInputKey = useMemo(
    () => hasSubagentDockTasks ? latestSubagentInputKey(displayMessages) : null, [hasSubagentDockTasks, displayMessages],
  );
  const composer = (renderContextUsage: ComposerUsageControl | undefined) => <ShakeBox trigger={restoreRevision} className={cn("thread-composer-stack", composerVariant === "hero" && "is-hero")}>
      {hasSubagentDockTasks && <SubagentTaskDock inputKey={subagentInputKey} />}
      <ThreadComposer
        key={`${identity.form}:${restoreRevision}`} {...composerEnvironment} {...activeModelControls}
        draftKey={draftKey} persistDraft={persistDraft} modelPresets={modelPresets} modelOptionsControl={modelOptionsControl}
        onInspectImagePreset={inspectImagePreset} onModelMenuOpenChange={setModelMenuOpen}
        onModelPresetChange={handleModelPresetChange} onManageModels={onOpenModelSettings}
        onSend={session ? handleThreadSend : handleWelcomeSend}
        autoFocus={!searchTarget && composerActive && (!session || !props.openingHistoryKey)}
        onNavigationFocus={props.onNavigationFocus}
        disabled={session ? !chatId || !!pendingWorkspaceScope || temporaryReadOnly : booting}
        onCancelSend={welcome && booting ? cancelOpeningMessage : undefined}
        placeholder={temporaryReadOnly ? t("temporaryChat.disconnectedPlaceholder") : undefined}
        inputAriaLabel={props.composerInputAriaLabel} targetPaneControl={props.composerTargetControl}
        isStreaming={turnActive} renderContextUsage={renderContextUsage}
        variant={welcome && !firstPrompt ? "hero" : composerVariant}
        withOverview={Boolean(heroBelowComposer && showHeroComposer)} surfaceRef={setComposerSurface}
        goalState={currentGoalState} footerGoal={footerGoalElement} selectionToolbarRef={setSelectionToolbar}
        onFavoriteWorkspaceProject={favoriteWorkspaceProject} onResolveWorkspaceProject={resolveWorkspaceProject}
        onLoadWorkspaceProjects={loadWorkspaceProjects} onBrowseWorkspaceDirectories={browseWorkspaceDirectories}
        workspacePickerLayoutAnchor={conversationElement} blockSendWhileOffline={!session}
        workspaceScopeDisabled={props.workspaceScopeDisabled || channelSession}
        workspaceProjectLocked={multiplePanes || projectLocked} workspaceError={props.workspaceError ?? null}
        onWorkspaceScopeChange={channelSession ? undefined : props.onWorkspaceScopeChange}
        quotedContext={quotedContext} onQuotedContextChange={setQuotedContext} onRevealQuote={handleRevealQuote}
        {...session && {
          activeTurnId: composerTurnId,
          completedTurnIds: messagesReady && !recoveryNeedsDecision && chatId && !client.hasUnsettledRun(chatId) ? queueCompletedTurnIds : undefined,
          onStop: stream.stop, stopPending: stream.stopPending,
          stopHint: channelSession ? t("thread.composer.stopSharedTurn") : undefined,
          pendingQueueKey: temporary ? null : chatId, temporaryQueueChatId: temporary ? chatId ?? undefined : undefined,
          focusRequest: composerFocusSignal,
        }}
      />
    </ShakeBox>;
  const showTemporary = temporary || temporaryChatEnabled;
  const emptyState = opening && openingMessage?.options?.createLocalTrigger
    ? <span role="status" className="text-xs text-muted-foreground">{t("thread.composer.placeholderOpening")}</span>
    : initialHistoryLoading ? <ThreadLoadingSkeleton /> : <>
      <h1 className="sr-only">{initialHistoryFailed || session ? title : t(showTemporary ? "temporaryChat.title" : "sidebar.newChat")}</h1>
      {!initialHistoryFailed && showTemporary && <div className="max-w-md px-5 text-center text-sm text-muted-foreground">
        <p className="mb-1 font-medium text-foreground">{t("temporaryChat.title")}</p>
        <p>{t("temporaryChat.retention")} {t("temporaryChat.expiration")}</p>
        <p>{t("temporaryChat.externalEffects")}</p>
      </div>}
    </>;
  const showPromptNavigatorTrigger = usePromptNavigatorTrigger(conversationElement);
  const jumpToPrompt = useCallback((id: string) => viewportRef.current?.jumpToUserPrompt(id), []);
  const minimal = !session && !history.loading;
  const headerActions = {
    sessionInfoAction: session && historyKey && !channelSession ? <SessionInfoPopover client={client} sessionKey={historyKey} token={token} /> : undefined,
    promptNavigatorAction: session && historyKey ? <PromptNavigator hideTrigger={!showPromptNavigatorTrigger} shortcutEnabled={composerActive}
      messages={displayMessages} chatId={session.chatId} getToken={getToken} prompts={promptNavigation.prompts}
      messageCache={messageCacheRef.current} historyKey={historyKey} conversationElement={conversationElement}
      onJumpToPrompt={jumpToPrompt} onJumpToMessage={promptNavigation.openSearch} /> : undefined,
    actions: props.headerActions, temporaryChatEnabled, temporaryChatDisabled: booting || turnActive,
    onTemporaryChatEnabledChange: minimal ? props.onTemporaryChatEnabledChange : undefined,
  };
  const inlineActions = actionsPortalTarget === undefined;
  const threadHeader = !hideHeader && (inlineActions || (goalElement && goalPortalTarget === undefined))
    ? <ThreadHeader {...inlineActions && headerActions} className={previewOpen ? "h-10" : undefined}
      title={title} minimal={minimal} goal={goalElement} onToggleSidebar={props.onToggleSidebar}
      theme={props.theme ?? "light"} onToggleTheme={props.onToggleTheme ?? NOOP}
      hideSidebarToggleForHostChrome={props.hideSidebarToggleForHostChrome}
      hideSidebarToggle={props.hideSidebarToggle} hideThemeButton={props.hideThemeButton} hideTitle={props.hideHeaderTitle} />
    : null;
  const handle = session?.handle;
  const parent = useMemo(() => session?.parentSessionKey
    ? resolveParentSession(session, sessions.find(item => item.key === session.parentSessionKey)) : null, [session, sessions]);
  const visitParent = parent?.navigable && onSelectSession ? () => onSelectSession(parent.key) : undefined;
  const headerSlot = (host: HTMLElement | null | undefined, content: ReactNode) =>
    host && headerActive && !hideHeader && content ? createPortal(content, host) : null;
  const errorNotice = !failureLine && !imageRequestError && streamError;
  const inlineError = errorNotice && errorNotice.turnId && messages.some(row => row.role === "user"
    && row.turnId === errorNotice.turnId && row.deliveryStatus === "failed" && row.deliveryErrorKind === errorNotice.kind);
  const retry = (run: () => void) => ({ label: t("common.retry"), run });
  const dismiss = (run: () => void) => ({ label: t("recovery.dismiss"), run });
  const toastViewport = <ThreadToastViewport>
    {opening && connectionOffline && <PersistentToast tone="info" message={t("thread.composer.waitingForConnection")} />}
    {initialHistoryFailed && <PersistentToast tone="error" message={t("thread.history.loadFailed")} detail={history.error ?? undefined} action={retry(refreshHistory)} />}
    {promptNavigation.operation === "search" && promptNavigation.error && <PersistentToast tone="error" message={promptNavigation.error}
      action={promptNavigation.searchRetryable ? retry(promptNavigation.retry) : undefined} secondaryAction={dismiss(promptNavigation.cancel)} />}
    {session && messagesReady && (recoveryNeedsDecision && recoveryState ? <RecoveryNotice key={chatId} state={recoveryState}
      onContinue={stream.continueRecovery} onDismiss={stream.dismissRecovery} onOpenSettings={onOpenModelSettings}
      onInspectImagePreset={inspectImagePreset} imageInputBlocked={activeModelControls.imageInputBlocked}
      providerLabel={recoveryState.failure_provider ? providerDisplayLabel(settings?.providers ?? [], recoveryState.failure_provider) : undefined} />
      : failureLine ? <PersistentToast tone="error" message={failureLine} secondaryAction={dismiss(dismissStreamError)} /> : null)}
    {errorNotice && !inlineError && <StreamErrorNotice error={errorNotice} onDismiss={dismissStreamError} onOpenSettings={onOpenModelSettings} />}
    {modelFallback?.chatId === chatId && !modelFallback.dismissed && <ModelFallbackNotice model={modelFallback.model}
      reauthProvider={modelFallback.reauthProvider} onOpenSettings={onOpenModelSettings}
      reauthProviderLabel={modelFallback.reauthProvider ? providerDisplayLabel(settings?.providers ?? [], modelFallback.reauthProvider) : undefined}
      onDismiss={() => setModelFallback(current => current && { ...current, dismissed: true })} />}
    {sandboxNotice.issue && onOpenSandboxSettings && !streamError && !recoveryNeedsDecision && <SandboxNotice
      issue={sandboxNotice.issue} onDismiss={sandboxNotice.dismiss}
      backend={settingsSnapshot?.advanced.exec_sandbox_status?.supported_backend}
      onOpenSettings={() => onOpenSandboxSettings(sandboxNotice.issue === "missing" || sandboxNotice.issue === "path" ? "sandbox-launcher" : "sandbox")} />}
  </ThreadToastViewport>;
  const viewport = { toastViewport, composer: inlineComposerHost, onComposerLayoutChange: alignSidebar };
  const welcomeViewport = <WelcomeThreadViewport {...viewport}
    emptyState={viewportMessages.length ? <ThreadLoadingSkeleton /> : emptyState}
    belowComposer={showHeroComposer && welcome ? heroBelowComposer : undefined} initialLoading={!showHeroComposer} />;
  const reading = !showHeroComposer || !inlineComposerHost;
  return <SubagentTasksContext.Provider value={subagents}>
    <WorkspaceCommands.Provider value={props.commandScope ?? null}>
      <section ref={setSidebarHost} data-preview-open={sidebar.open || undefined} data-temporary-readonly={temporaryReadOnly || undefined}
        data-thread-art={multiplePanes ? undefined : reading ? "reading" : "hero"}
        className="thread-preview-layout relative flex min-h-0 flex-1 overflow-hidden">
        {!multiplePanes && <ThreadThemeScene reading={reading} />}
        <div ref={setConversationElement} data-active-thread={composerActive ? "" : undefined} className={cn(
          "thread-conversation relative flex min-w-0 flex-1 flex-col overflow-hidden",
          headerPortalTarget === undefined && !hideHeader && "thread-workspace",
        )}>
          {props.hideHeaderTitle && multiplePanes && !temporary && (handle || parent) && <div aria-label={handle ? `Session @${handle.name}` : undefined}
            className="flex shrink-0 items-center justify-end gap-2 px-3 pt-[var(--pane-topbar-inset,0px)] text-[11px]">
            {parent && <button type="button" disabled={!visitParent} onClick={visitParent} className={cn(
              "inline-flex h-6 items-center rounded-full border border-border/60 bg-foreground/[0.03] px-2 text-[11px] text-muted-foreground",
              visitParent ? "transition-colors hover:bg-foreground/[0.07] hover:text-foreground" : "cursor-default",
            )}>
              {t("thread.subagents.fromParent", { parent: parent.label })}
            </button>}
            {handle && <span className="flex h-8 items-center"><SessionHandleLabel id={handle.id}>@{handle.name}</SessionHandleLabel></span>}
          </div>}
          {headerPortalTarget === undefined ? threadHeader : null}
          {conversationElement && Array.isArray(quotedContext) && quotedContext.length > 0 && <TextHighlights root={conversationElement} marks={quotedContext} />}
          <FilePreviewAvailabilityProvider resolve={previewSessionKey ? resolveFilePreviewAvailability : undefined}>
            <FileActionsProvider value={previewSessionKey ? fileActions : undefined}>
              <McpCatalogContext.Provider value={toolsCatalog}>
                <ExecSessionCommandsContext.Provider value={sessionCommands}>
                  <LinkPreviewProvider token={webuiCapabilities.includes("webui.link-preview.v1") ? token : undefined}>
                    <SelectionToolbarContext.Provider value={selectionToolbar}>
                      {showWelcomeViewport ? welcomeViewport : <Suspense fallback={welcomeViewport}>
                        <WorkspaceCommands.Provider value={promptNavigation.window ? null : props.commandScope ?? null}>
                          <LazyThreadConversationViewport ref={viewportRef} {...viewport}
                            messages={viewportMessages} messagesKey={stream.messagesKey} fromWelcome={view.landingChat}
                            conversationKey={historyKey} conversationReady={messagesReady} runStartedAt={currentRunStartedAt}
                            retryStatus={stream.retryStatus} initialLoading={initialHistoryLoading} initialError={history.error}
                            onRetryInitial={refreshHistory} forkBoundaryMessageCount={history.forkBoundaryMessageCount}
                            userMessageOffset={history.userMessageOffset} hasMoreBefore={history.hasMoreBefore}
                            loadingOlder={history.loadingOlder} olderError={history.olderError} onLoadOlder={stream.loadOlder}
                            traceDetailScope={historyKey} onLoadTraceDetails={messagesReady ? loadTraceDetails : undefined}
                            answerStream={stream.answerStream}
                            editing={{
                              chatId, busy: turnActive, historyVersion: history.version, lastMessage: displayMessages.at(-1),
                              refreshHistory, onBegin: anchorMessageEdit,
                              enabled: !!chatId && !temporary && messagesReady && historyKey === `websocket:${chatId}`,
                            }}
                            navigation={promptNavigation} navigationFrame={props.navigationFrame}
                            temporary={temporary || (opening && temporaryChatEnabled)}
                            isStreaming={firstPrompt ? !connectionOffline && !openingMessage?.options?.sideChannel : turnActive}
                            emptyState={emptyState} activeTurnId={firstPrompt?.turnId ?? viewportTurnId}
                            submittedPromptTurnId={firstPrompt?.turnId ?? submittedTurnId}
                            showScrollToBottomButton={!!session} cliApps={cliApps} mcpPresets={mcpPresets}
                            slashCommands={availableSlashCommands} onOpenFilePreview={onOpenFilePreview}
                            onForkFromMessage={session && onForkChat && !channelSession ? handleForkFromMessage : undefined}
                            quotedUnits={quotedUnits} onQuoteSelection={session ? handleQuoteSelection : undefined} />
                        </WorkspaceCommands.Provider>
                      </Suspense>}
                    </SelectionToolbarContext.Provider>
                  </LinkPreviewProvider>
                </ExecSessionCommandsContext.Provider>
              </McpCatalogContext.Provider>
            </FileActionsProvider>
          </FilePreviewAvailabilityProvider>
        </div>
        {headerSlot(headerPortalTarget, threadHeader)}
        {headerSlot(actionsPortalTarget, <ThreadHeaderActions {...headerActions} />)}
        {headerSlot(goalPortalTarget, goalElement)}
        <ComposerUsagePopover sessionKey={previewSessionKey} sidebarHost={sidebarHost} forceDrawer={multiplePanes}
          open={sidebar.contextOpen} onOpenChange={setContextOpen} onOpenFile={openFile}
          context={composerContextUsage} rounds={composerRoundUsage} snapshots={contextGraphSnapshots} hasHistory={hasHistory}>
          {renderContextUsage => createPortal(
            <div hidden={!composerActive} aria-hidden={!composerActive}
              data-testid={composerActive ? "active-pane-composer" : undefined}
              data-active-composer={composerActive || undefined}>
              {waitingForSession ? null : composer(renderContextUsage)}
            </div>,
            composerMount,
          )}
        </ComposerUsagePopover>
        {sidebar.active && previewSessionKey && <ToastProvider key={previewSessionKey} scopeKey={previewSessionKey}>
          <FileActionsProvider value={fileActions}>
            <Suspense fallback={null}>
              <PreviewPane tabs={sidebar.tabs} activeId={sidebar.active.id} width={previewWidth} isClosing={sidebar.closing}
                onSelect={selectTab} onCloseTab={closeFile} onClose={() => closeFile()} panelRef={panelRef} onResizeStart={startResize}>
                <LocalToastViewport surface="preview" />
                <FilePreviewPanel key={sidebar.active.id} sessionKey={previewSessionKey} path={sidebar.active.value}
                  token={token} loadPreview={filePreviews.load} initialPreview={filePreviews.peek(sidebar.active.value)}
                  onOpenFilePreview={openFile} onResolvePath={resolveFile} />
              </PreviewPane>
            </Suspense>
          </FileActionsProvider>
        </ToastProvider>}
      </section>
    </WorkspaceCommands.Provider>
    {subagentsEnabled && <SubagentTasksHost sidebarHost={sidebarHost} forceDrawer={multiplePanes}
      dismissToken={sidebar.subagentDismissToken} onDetailOpenChange={setSubagentOpen} onOpenFilePreview={onOpenFilePreview}
      enabled active={composerActive} client={client} token={token} sessionKey={session?.key ?? null}
      cliApps={cliApps} mcpPresets={mcpPresets} historyEnabled={webuiCapabilities.includes("webui.subagents.history.v1")}
      windowReady={messagesReady && (!initialHistoryLoading || displayMessages.length > 0)}
      onOpenPromotedChat={props.onOpenSubagentChat} renderComposer={renderSubagentComposer} onContextChange={setSubagentContext} />}
  </SubagentTasksContext.Provider>;
}
