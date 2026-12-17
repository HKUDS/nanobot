import { useToastAttempt } from "@/hooks/useToastAttempt";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { ReactNode } from "react";
import { createPortal } from "react-dom";
import { useMediaQuery } from "@/hooks/useMediaQuery";
import { useTranslation } from "react-i18next";
import { composerUsageSnapshots, type ComposerUsageSnapshot } from "@/lib/model-request";

import { FilePreviewAvailabilityProvider } from "@/components/FilePreviewAvailabilityContext";
import { LinkPreviewProvider } from "@/components/LinkPreview";
import { FilePreviewPanel } from "@/components/FilePreviewPanel";
import { PreviewPane } from "@/components/PreviewPane";
import { FileActionsProvider } from "@/components/FileActions";
import { createFilePreviewResource } from "@/lib/file-preview-resource";
import { SessionHandleLabel } from "@/components/SessionHandleLabel";
import { PromptNavigator } from "@/components/thread/PromptNavigator";
import { useSessionModelOptions } from "@/hooks/useSessionModelOptions";
import { usePromptHistory } from "@/hooks/usePromptHistory";
import { ModelFallbackNotice } from "@/components/thread/ModelFallbackNotice";
import { SandboxNotice } from "@/components/thread/SandboxNotice";
import { useSandboxNotice } from "@/components/thread/useSandboxNotice";
import { RecoveryNotice } from "@/components/thread/RecoveryNotice";
import {
  SubagentTasksProvider,
  type SubagentComposerSlotProps,
  type SubagentHandoffMessage,
} from "@/components/thread/SubagentTasks";
import { SubagentTaskDock } from "@/components/thread/SubagentTaskDock";
import { latestSubagentInputKey, resolveParentSession } from "@/lib/subagent-tasks";
import { SessionInfoPopover } from "@/components/thread/SessionInfoPopover";
import { ComposerDraftStore, mergeDraftQuotes, type ComposerDraft, type DraftQuote, type DraftQuotes } from "@/lib/composer-draft";
import { SelectionToolbarContext, type QuoteSelection } from "./AssistantSelectionAction";
import { QuoteHighlights, revealQuote } from "./quote-ranges";
import { ThreadComposer } from "@/components/thread/ThreadComposer";
import { ShakeBox } from "@/components/ui/motion-primitives";
import { useGatewayOfflineState } from "@/hooks/useGatewayOfflineState";
import { ChatCreationCancelledError } from "@/lib/nanobot-client";
import {
  ComposerUsagePopover,
  type ComposerContextUsage,
  type ComposerRoundUsage,
  type ComposerUsageControl,
} from "@/components/thread/ComposerUsagePopover";
import {
  modelPresetOptionsFromSettings,
  toModelBadgeInfo,
} from "@/components/thread/model-preset";
import { ThreadHeader, ThreadHeaderActions } from "@/components/thread/ThreadHeader";
import { GoalIsland, useNarrowGoalViewport } from "@/components/thread/GoalIsland";
import { ThreadLoadingSkeleton } from "@/components/thread/ThreadLoadingSkeleton";
import { StreamErrorNotice } from "@/components/thread/StreamErrorNotice";
import { LocalToastViewport, PersistentToast, ThreadToastViewport, ToastProvider, useToast, type ToastController } from "@/components/ui/toast";
import { createLocalTrigger } from "./trigger-created-toast";
import { modelFailureLine, isImageRequestFailure, resolveModelRequestFailureCopy } from "@/lib/model-request-failure";
import { ThreadViewport, type ThreadViewportHandle } from "@/components/thread/ThreadViewport";
import { ExecSessionCommandsContext } from "@/components/thread/activity/exec-session-context";
import { execSessionCommands } from "@/components/thread/activity/exec-session-model";
import { createSendingMessage, useNanobotStream, type SendAttachment, type SendOptions } from "@/hooks/useNanobotStream";
import { useFilePreviewState, type FilePreviewState, type FilePreviewStore } from "@/hooks/useFilePreviewState";
import {
  ApiError,
  fetchFilePreviewAvailability,
  fetchFilePreview,
  fetchFileReferenceMetadata,
  fetchInstalledCliApps,
  fetchSettings,
  fetchWorkspaces,
  fetchWorkspaceDirectories,
  listSlashCommands,
  type SearchMessageTarget,
} from "@/lib/api";
import {
  CLI_APPS_CHANGED_EVENT,
  installedCliAppsFromPayload,
  isCliAppsPayload,
} from "@/lib/cli-app-events";
import { McpCatalogContext, useMcpPresetCatalog } from "@/hooks/useMcpPresetCatalog";
import { installedMcpPresetsFromPayload } from "@/lib/mcp-preset-events";
import { getToolsCatalog } from "@/lib/tools-catalog-cache";
import type { StreamError } from "@/lib/nanobot-client";
import { isLocalAttachment } from "../../../../packages/client-events/attachments";
import type {
  ChatSummary,
  FilePreviewPayload,
  FileReferenceMetadata,
  RoundUsage,
  SettingsPayload,
  SlashCommand,
  SkillSummary,
  UIMessage,
  WorkspaceScopePayload,
  WorkspacesPayload,
  ProjectDirectory,
} from "@/lib/types";
import { projectThreadEvents } from "@/lib/thread-event-projection";
import { projectWebuiThreadMessages } from "@/lib/thread-display-projection";
import { switchModelPreset } from "@/lib/switch-model-preset";
import { ThreadMessageCache } from "@/lib/thread-message-cache";
import { MessageEditingProvider } from "@/components/thread/MessageEditing";
import { providerDisplayLabel } from "@/lib/provider-brand";
import { cn } from "@/lib/utils";
import { useFilePreviewResize } from "@/hooks/useFilePreviewResize";
import { hasAnyOverlayMounted } from "@/lib/dom-overlays";
import { composerContextSnapshots } from "@/lib/context-graph";
import { useClient } from "@/providers/ClientProvider";

function latestComposerContextUsage(messages: ComposerUsageSnapshot[]): ComposerContextUsage | null {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (message.compacted) {
      return message.estimatedContextTokens !== undefined
        ? { contextTokens: message.estimatedContextTokens, contextWindowTokens: message.contextWindowTokens, estimated: true }
        : null;
    }
    const contextTokens = message.usage?.context_tokens;
    if (
      typeof contextTokens !== "number"
      || !Number.isFinite(contextTokens)
      || contextTokens < 0
    ) {
      continue;
    }
    return {
      contextTokens,
      ...(typeof message.contextWindowTokens === "number"
        ? { contextWindowTokens: message.contextWindowTokens }
        : {}),
    };
  }
  return null;
}

function recentComposerRoundUsage(messages: ComposerUsageSnapshot[]): ComposerRoundUsage[] {
  const recent: ComposerRoundUsage[] = [];
  const seenTurns = new Set<string>();
  for (let index = messages.length - 1; index >= 0 && recent.length < 8; index -= 1) {
    const message = messages[index];
    if (message.compacted) break;
    const turnKey = message.turnId || message.id;
    if (seenTurns.has(turnKey)) {
      continue;
    }

    const rounds: RoundUsage[] = message.roundUsages ?? [];
    if (!rounds.length) continue;
    seenTurns.add(turnKey);
    for (let roundIndex = rounds.length - 1; roundIndex >= 0; roundIndex -= 1) {
      const round = rounds[roundIndex];
      const inputTokens = round.prompt_tokens;
      if (
        recent.length >= 8
        || typeof inputTokens !== "number"
        || !Number.isFinite(inputTokens)
        || inputTokens <= 0
      ) {
        continue;
      }
      const cachedTokens = round.cached_tokens;
      const generationMs = round.generation_ms;
      recent.push({
        inputTokens,
        ...(typeof cachedTokens === "number" && Number.isFinite(cachedTokens)
          ? { cachedTokens }
          : {}),
        ...(typeof generationMs === "number" && Number.isFinite(generationMs)
          ? { generationMs }
          : {}),
      });
    }
  }
  return recent.reverse();
}

function latestActiveTurnId(messages: UIMessage[], runStartedAt: number | null): string | null {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (message.isStreaming && message.turnId) return message.turnId;
  }
  if (runStartedAt === null) return null;
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (
      message.role !== "user"
      && message.turnId
      && message.createdAt >= runStartedAt * 1000
    ) return message.turnId;
  }
  return null;
}

function hasInlineDeliveryError(
  messages: UIMessage[],
  error: StreamError | null,
): boolean {
  if (!error?.turnId) return false;
  return messages.some((message) => (
    message.role === "user"
    && message.turnId === error.turnId
    && message.deliveryStatus === "failed"
    && message.deliveryErrorKind === error.kind
  ));
}

const FILE_PREVIEW_CLOSE_ANIMATION_MS = 320;

type FilePreviewAvailabilityCacheEntry = {
  available?: boolean;
  promise: Promise<boolean>;
  revision: number;
};

const EMPTY_SESSIONS: ChatSummary[] = [];
const EMPTY_TEMPORARY_CHAT_IDS: readonly string[] = [];
const EMPTY_TITLE_OVERRIDES: Record<string, string> = {};
const EMPTY_SKILLS: SkillSummary[] = [];
const NOOP = () => {};

interface ThreadShellProps {
  session: ChatSummary | null;
  openingHistoryKey?: string | null;
  searchTarget?: SearchMessageTarget;
  sessions?: readonly ChatSummary[];
  titleOverrides?: Record<string, string>;
  title: string;
  temporary?: boolean;
  temporaryReadOnly?: boolean;
  temporaryChatIds?: readonly string[];
  messageCache?: ThreadMessageCache;
  filePreviewStore?: FilePreviewStore;
  draftStore?: ComposerDraftStore;
  temporaryChatEnabled?: boolean;
  onTemporaryChatEnabledChange?: (enabled: boolean) => void;
  onToggleSidebar: () => void;
  onCreateChat?: (
    workspaceScope?: WorkspaceScopePayload | null,
    initialMessage?: string,
    modelPreset?: string | null,
    onAssigned?: (chatId: string) => void,
  ) => Promise<string | null>;
  pendingFirstMessage?: PendingFirstMessage & { id: string; chatId: string } | null;
  onPendingFirstMessageConsumed?: (id: string) => void;
  onForkChat?: (sourceChatId: string, beforeUserIndex: number) => Promise<string | null>;
  onTurnEnd?: () => void;
  theme?: "light" | "dark";
  onToggleTheme?: () => void;
  hideSidebarToggleForHostChrome?: boolean;
  hideSidebarToggle?: boolean;
  hideThemeButton?: boolean;
  hideHeaderTitle?: boolean;
  hideHeader?: boolean;
  headerActions?: ReactNode;
  headerPortalTarget?: HTMLElement | null;
  actionsPortalTarget?: HTMLElement | null;
  goalPortalTarget?: HTMLElement | null;
  headerActive?: boolean;
  composerPortalTarget?: HTMLElement | null;
  composerTargetControl?: ReactNode;
  navigationFrame?: HTMLElement | null;
  composerActive?: boolean;
  onNavigationFocus?: () => void;
  multiplePanes?: boolean;
  composerInputAriaLabel?: string;
  emptyComposerVariant?: "hero" | "thread";
  workspaceScope?: WorkspaceScopePayload | null;
  workspaceDefaultScope?: WorkspaceScopePayload | null;
  workspaceControls?: WorkspacesPayload["controls"] | null;
  workspaceScopeDisabled?: boolean;
  pendingWorkspaceScope?: WorkspaceScopePayload;
  workspaceError?: string | null;
  onWorkspaceScopeChange?: (scope: WorkspaceScopePayload) => void;
  settingsSnapshot?: SettingsPayload | null;
  settingsLoading?: boolean;
  onOpenModelSettings?: () => void;
  onInspectImagePreset?: (name: string) => void;
  onOpenSandboxSettings?: (target: "sandbox" | "sandbox-launcher") => void;
  onOpenSubagentChat?: (
    sessionKey: string,
    initialMessage?: SubagentHandoffMessage,
    beforeNavigate?: () => void,
  ) => Promise<void> | void;
  onSelectSession?: (sessionKey: string) => void;
  skills?: SkillSummary[];
}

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

interface InstalledSettingItemsOptions<Payload, Item> {
  requestCount: number;
  getToken: () => string;
  eventName: string;
  fetchPayload: (token: string) => Promise<Payload>;
  isPayload: (value: unknown) => value is Payload;
  selectItems: (payload: Payload) => Item[];
}

function useInstalledSettingItems<Payload, Item>({
  requestCount,
  getToken,
  eventName,
  fetchPayload,
  isPayload,
  selectItems,
}: InstalledSettingItemsOptions<Payload, Item>): Item[] {
  const [items, setItems] = useState<Item[]>([]);
  const loadedRef = useRef(false);
  const pendingRef = useRef<Promise<Payload> | null>(null);

  useEffect(() => {
    let cancelled = false;
    let refreshQueued = false;
    let refreshAfterFlight = false;
    let refreshing = false;
    let payloadVersion = 0;
    const refresh = async (): Promise<void> => {
      if (refreshing) return;
      refreshing = true;
      const version = payloadVersion;
      const pending = pendingRef.current ?? fetchPayload(getToken());
      pendingRef.current = pending;
      try {
        const payload = await pending;
        if (!cancelled && version === payloadVersion) {
          loadedRef.current = true;
          setItems(selectItems(payload));
        }
      } catch {
        // Keep the last successful catalog during transient refresh failures.
      } finally {
        if (pendingRef.current === pending) pendingRef.current = null;
        refreshing = false;
        if (refreshAfterFlight && !cancelled) {
          refreshAfterFlight = false;
          void refresh();
        }
      }
    };
    const queueRefresh = () => {
      if (!requestCount || document.visibilityState === "hidden" || refreshQueued) return;
      refreshQueued = true;
      queueMicrotask(() => {
        refreshQueued = false;
        if (!cancelled) void refresh();
      });
    };
    if (requestCount && !loadedRef.current) void refresh();

    const refreshOnChanged = (event: Event) => {
      const payload = (event as CustomEvent<unknown>).detail;
      if (isPayload(payload)) {
        payloadVersion += 1;
        loadedRef.current = true;
        setItems(selectItems(payload));
        return;
      }
      if (refreshing) {
        refreshAfterFlight = true;
        return;
      }
      queueRefresh();
    };

    window.addEventListener(eventName, refreshOnChanged);
    return () => {
      cancelled = true;
      window.removeEventListener(eventName, refreshOnChanged);
    };
  }, [requestCount, eventName, fetchPayload, getToken, isPayload, selectItems]);

  return items;
}

export function ThreadShell(props: ThreadShellProps) {
  const notify = useToast();
  return <ToastProvider scopeKey={props.session?.key ?? props.openingHistoryKey ?? null}><ThreadShellContent {...props} notify={notify} /></ToastProvider>;
}

function ThreadShellContent({
  session,
  openingHistoryKey = null,
  searchTarget,
  sessions = EMPTY_SESSIONS,
  titleOverrides = EMPTY_TITLE_OVERRIDES,
  title,
  temporary = false,
  temporaryReadOnly = false,
  temporaryChatIds = EMPTY_TEMPORARY_CHAT_IDS,
  messageCache,
  filePreviewStore,
  draftStore,
  temporaryChatEnabled = false,
  onTemporaryChatEnabledChange,
  onToggleSidebar,
  onCreateChat,
  pendingFirstMessage = null,
  onPendingFirstMessageConsumed,
  onForkChat,
  onTurnEnd,
  theme = "light",
  onToggleTheme = NOOP,
  hideSidebarToggleForHostChrome = false,
  hideSidebarToggle = false,
  hideThemeButton = false,
  hideHeaderTitle = false,
  hideHeader = false,
  headerActions,
  headerPortalTarget,
  actionsPortalTarget,
  goalPortalTarget,
  headerActive = true,
  composerPortalTarget,
  composerTargetControl,
  navigationFrame,
  composerActive = true,
  onNavigationFocus,
  multiplePanes = false,
  composerInputAriaLabel,
  emptyComposerVariant = "hero",
  workspaceScope = null,
  workspaceDefaultScope = null,
  workspaceControls = null,
  workspaceScopeDisabled = false,
  pendingWorkspaceScope,
  workspaceError = null,
  onWorkspaceScopeChange,
  settingsSnapshot = null,
  settingsLoading = false,
  onOpenModelSettings,
  onInspectImagePreset,
  onOpenSandboxSettings,
  onOpenSubagentChat,
  onSelectSession,
  skills = EMPTY_SKILLS,
  notify,
}: ThreadShellProps & { notify: ReturnType<typeof useToast> }) {
  const { t, i18n } = useTranslation();
  const chatId = session?.chatId ?? null;
  const historyKey = temporary ? null : session?.key ?? openingHistoryKey;
  const channelSession = session?.kind === "channel";
  // Only native deep links can infer their stream ID before catalog hydration.
  const streamChatId = chatId ?? (openingHistoryKey?.startsWith("websocket:") ? openingHistoryKey.slice("websocket:".length) : null);
  const previewSessionKey = channelSession ? null : session?.key ?? null;
  const mentionSessions = useMemo(
    () => sessions.filter((candidate) => candidate.key !== historyKey).map((candidate) => {
      const renamedTitle = titleOverrides[candidate.key]?.trim();
      return renamedTitle ? { ...candidate, title: renamedTitle } : candidate;
    }),
    [historyKey, sessions, titleOverrides],
  );
  const { client, getToken, ingressLimits, modelName, token, webuiCapabilities } = useClient();
  const { status: connectionStatus, disconnected: connectionOffline } = useGatewayOfflineState(client);
  const online = connectionStatus === "open";
  const cancelGoal = useCallback(async () => {
    if (!chatId || client.status !== "open") throw new Error(t("thread.composer.cancelGoalOffline"));
    await client.sendSystemCommand(chatId, "/cancel_goal").catch(() => {
      throw new Error(t("thread.composer.cancelGoalFailed"));
    });
    const remainingGoal = client.getGoalState(chatId);
    if (remainingGoal?.active || remainingGoal?.status === "blocked") {
      throw new Error(t("thread.composer.cancelGoalFailed"));
    }
  }, [chatId, client, t]);
  const favoriteWorkspaceProject = useCallback(
    async (path: string, pinned: boolean) => {
      const response = await client.requestMutation<{ favorite_projects: ProjectDirectory[] }>("workspace.favorite", { path, pinned });
      return response.favorite_projects;
    },
    [client],
  );
  const resolveWorkspaceProject = useCallback(
    (path: string) => client.requestMutation<ProjectDirectory>("workspace.resolve_project", { path }),
    [client],
  );
  const loadWorkspaceProjects = useCallback(() => fetchWorkspaces(getToken(), { locations: true }), [getToken]);
  const browseWorkspaceDirectories = useCallback(
    (path: string, query: string, showHidden: boolean, allowPartial = false) =>
      fetchWorkspaceDirectories(getToken(), path, query, showHidden, allowPartial),
    [getToken],
  );
  const [openingMessage, setOpeningMessage] = useState<OpeningMessage | null>(null);
  const openingAttemptRef = useRef(0);
  const booting = openingMessage !== null;
  const [slashCommands, setSlashCommands] = useState<SlashCommand[]>([]);
  const [mentionCatalogRequestCount, setMentionCatalogRequestCount] = useState(0);
  const requestMentionCatalogs = useCallback(() => setMentionCatalogRequestCount((count) => count + 1), []);
  const cliApps = useInstalledSettingItems({
    requestCount: mentionCatalogRequestCount,
    getToken,
    eventName: CLI_APPS_CHANGED_EVENT,
    fetchPayload: fetchInstalledCliApps,
    isPayload: isCliAppsPayload,
    selectItems: installedCliAppsFromPayload,
  });
  const toolsCatalog = getToolsCatalog(client, token);
  const mcpPayload = useMcpPresetCatalog(toolsCatalog, mentionCatalogRequestCount, true);
  const mcpPresets = useMemo(() => mcpPayload ? installedMcpPresetsFromPayload(mcpPayload) : [], [mcpPayload]);
  const [settings, setSettings] = useState<SettingsPayload | null>(settingsSnapshot);
  const [modelFallback, setModelFallback] = useState<{
    chatId: string;
    model: string;
    reauthProvider?: string;
    dismissed: boolean;
  } | null>(null);
  const sandboxNotice = useSandboxNotice(client, chatId, webuiCapabilities.includes("webui.sandbox-settings.v1"));
  const [submittedViewportTurn, setSubmittedViewportTurn] = useState<{ chatId: string; turnId: string } | null>(null);
  const { state: previewState, openFile, resolveFile, selectTab, closeTab, close: closePreview, setWidth: setFilePreviewWidth } =
    useFilePreviewState(previewSessionKey, filePreviewStore);
  const [contextSidebarOpen, setContextSidebarOpen] = useState(false);
  const [subagentSidebarOpen, setSubagentSidebarOpen] = useState(false);
  const [subagentDismissToken, setSubagentDismissToken] = useState(0);
  useLayoutEffect(() => {
    if (multiplePanes || !previewSessionKey) setContextSidebarOpen(false);
    if (!previewSessionKey) setSubagentSidebarOpen(false);
  }, [multiplePanes, previewSessionKey]);
  const [contextSidebarHost, setContextSidebarHost] = useState<HTMLElement | null>(null);
  const setSidebarHost = useCallback((node: HTMLElement | null) => { shellRef.current = node; setContextSidebarHost(node); }, []);
  const [closingPreview, setClosingPreview] = useState<{ key: string; state: FilePreviewState } | null>(null);
  const filePreviewClosing = closingPreview?.key === previewSessionKey;
  const visiblePreview = filePreviewClosing ? closingPreview.state : previewState;
  const activePreview = (contextSidebarOpen || subagentSidebarOpen) ? undefined : visiblePreview.tabs.find((tab) => tab.id === visiblePreview.activeId);
  const previewOpen = Boolean(activePreview);
  const sidebarOpen = previewOpen || contextSidebarOpen || subagentSidebarOpen;
  const [localComposerHost, setLocalComposerHost] = useState<HTMLDivElement | null>(null);
  const [selectionToolbar, setSelectionToolbar] = useState<HTMLDivElement | null>(null);
  const [composerMount] = useState(() => document.createElement("div"));
  const inlineComposer = composerPortalTarget === undefined || (!multiplePanes && sidebarOpen && composerActive);
  const composerDestination = inlineComposer ? localComposerHost : composerPortalTarget;
  useLayoutEffect(() => {
    // The inline host ref arrives on the next render. Keep the focused input
    // attached until that destination is ready.
    if (!composerDestination) { if (!inlineComposer) composerMount.remove(); return; }
    if (composerMount.parentElement === composerDestination) return;
    // Move the host, not the React subtree, to preserve the input and its draft.
    const focused = document.activeElement instanceof HTMLElement && composerMount.contains(document.activeElement)
      ? document.activeElement : null;
    const selection = document.getSelection();
    const range = focused && selection?.rangeCount && composerMount.contains(selection.getRangeAt(0).commonAncestorContainer)
      ? selection.getRangeAt(0).cloneRange() : null;
    composerDestination.appendChild(composerMount);
    focused?.focus({ preventScroll: true });
    if (range && selection) { selection.removeAllRanges(); selection.addRange(range); }
  }, [composerDestination, composerMount, inlineComposer]);
  useLayoutEffect(() => () => composerMount.remove(), [composerMount]);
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
  const shellRef = useRef<HTMLElement | null>(null);
  const { width: filePreviewWidth, panelRef: previewPanelRef, startResize: handleFilePreviewResizeStart, cancelResize: cancelPreviewResize } = useFilePreviewResize(
    shellRef, previewOpen, previewState.width, setFilePreviewWidth,
  );
  const [conversationElement, setConversationElement] = useState<HTMLDivElement | null>(null);
  const [composerSurface, setComposerSurface] = useState<HTMLDivElement | null>(null);
  const alignSidebar = useCallback(() => {
    if (!sidebarOpen || !inlineComposer || !contextSidebarHost || !composerSurface) return;
    // Metadata can wrap below the input card. The viewport also reports grid
    // movement, which changes the surface's position without resizing it.
    const inset = contextSidebarHost.getBoundingClientRect().bottom - composerSurface.getBoundingClientRect().bottom;
    contextSidebarHost.style.setProperty("--sidebar-bottom-inset", `${Math.max(0, inset)}px`);
  }, [contextSidebarHost, composerSurface, sidebarOpen, inlineComposer]);
  useLayoutEffect(() => {
    if (!sidebarOpen || !inlineComposer || !contextSidebarHost || !composerSurface) return;
    alignSidebar();
    const observer = new ResizeObserver(alignSidebar);
    observer.observe(contextSidebarHost);
    observer.observe(composerMount);
    observer.observe(composerSurface);
    return () => observer.disconnect();
  }, [alignSidebar, contextSidebarHost, sidebarOpen, inlineComposer, composerDestination, composerMount, composerSurface]);
  const filePreviewCloseTimerRef = useRef<number | null>(null);
  const pendingFirstRef = useRef<OpeningMessage | null>(null);
  const [restoredDraft, setRestoredDraft] = useState<{ chatId: string; revision: number } | null>(null);
  const [pendingFirstTargetChatId, setPendingFirstTargetChatId] = useState<string | null>(null);
  // Navigation can render the assigned chat before the creation promise returns.
  const [landingChatId, setLandingChatId] = useState<string | null>(null);
  useEffect(() => {
    setRestoredDraft((previous) => (previous && previous.chatId !== chatId ? null : previous));
    return () => {
      sendErrorToastRef.current?.dismiss();
      sendErrorToastRef.current = null;
    };
  }, [chatId]);
  const consumedPendingFirstMessageIdRef = useRef<string | null>(null);
  const viewportRef = useRef<ThreadViewportHandle | null>(null);
  const anchorMessageEdit = useCallback((messageId: string) => {
    viewportRef.current?.cancelAutoScroll();
    viewportRef.current?.jumpToUserPrompt(messageId);
  }, []);
  const activeViewportTurnByChatIdRef = useRef<Map<string, string>>(new Map());
  const knownTemporaryChatIdsRef = useRef(new Set<string>());
  const localMessageCacheRef = useRef(new ThreadMessageCache(
    (key) => knownTemporaryChatIdsRef.current.has(key),
  ));
  const messageCacheRef = useRef(messageCache ?? localMessageCacheRef.current);
  messageCacheRef.current = messageCache ?? localMessageCacheRef.current;
  const sessionKeyByChatIdRef = useRef<Map<string, string>>(new Map());
  const handleTurnEnd = useCallback(() => {
    if (chatId) activeViewportTurnByChatIdRef.current.delete(chatId);
    onTurnEnd?.();
  }, [chatId, onTurnEnd]);
  const {
    messages,
    execSourceMessages,
    modelRequests,
    messagesKey,
    messagesReady,
    isStreaming,
    stopPending,
    runStartedAt,
    retryStatus,
    goalState,
    recoveryState,
    continueRecovery,
    dismissRecovery,
    send: sendToThread,
    recallTurn,
    transcribeAudio,
    stop,
    history: {
      loading,
      error: historyError,
      loadingOlder,
      olderError,
      hasMoreBefore,
      userMessageOffset,
      hasPendingToolCalls,
      completedTurnIds,
      activeTurnId: historyActiveTurnId,
      historyGeneration,
      version: historyVersion,
      forkBoundaryMessageCount,
    },
    refreshHistory,
    loadOlder,
    loadTraceDetails: loadBodyTraceDetails,
    streamError,
    dismissStreamError,
  } = useNanobotStream(
    streamChatId, undefined, false, handleTurnEnd, undefined, undefined,
    { key: historyKey, cache: messageCacheRef.current, temporary },
  );
  const send = useCallback((content: string, images?: SendAttachment[], options?: SendOptions, prompt?: OpeningMessage["prompt"]) => {
    if (!options?.createLocalTrigger || !chatId) return sendToThread(content, images, options, prompt);
    const { workspaceScope, intent } = options;
    return { sideChannel: true as const, delivery: createLocalTrigger(client, chatId, content, { workspaceScope, intent }, notify) };
  }, [chatId, client, notify, sendToThread]);
  const displayMessages = useMemo(() => projectWebuiThreadMessages(messages), [messages]);
  const waitingForSession = !!openingHistoryKey && !session;
  const initialHistoryLoading = loading || (waitingForSession && !historyError && !displayMessages.length);
  const showTemporaryChatControl =
    !hideHeader && !session && !loading && !!onTemporaryChatEnabledChange;
  const promptNavigation = usePromptHistory(historyKey, historyVersion, displayMessages, historyGeneration,
    messagesReady && !initialHistoryLoading ? searchTarget : undefined);
  const sessionCommands = useMemo(
    () => messagesReady ? execSessionCommands(execSourceMessages ?? [], promptNavigation.window?.messages ?? []) : new Map<string, string>(),
    [execSourceMessages, messagesReady, promptNavigation.window?.messages],
  );
  const expandNavigationTraceDetail = promptNavigation.expandTraceDetail;
  useEffect(() => {
    if (!historyKey || !messagesReady) return;
    messageCacheRef.current.setLoadedMessages(historyKey, promptNavigation.window
      ? [displayMessages, promptNavigation.window.messages] : [displayMessages]);
  }, [historyKey, messagesReady, displayMessages, promptNavigation.window]);
  useEffect(() => {
    const cache = messageCacheRef.current;
    return () => { if (historyKey) cache.deleteLoadedMessages(historyKey); };
  }, [historyKey]);

  const loadTraceDetails = useCallback(async (refs: string[]) => {
    const details = await loadBodyTraceDetails(refs);
    for (const detail of details) {
      const projected = projectThreadEvents(detail.events);
      expandNavigationTraceDetail(detail.ref, projected);
    }
  }, [expandNavigationTraceDetail, loadBodyTraceDetails]);

  useEffect(() => {
    if (chatId && historyKey) sessionKeyByChatIdRef.current.set(chatId, historyKey);
  }, [chatId, historyKey]);

  useEffect(() => {
    cancelPreviewResize();
    if (filePreviewCloseTimerRef.current !== null) {
      window.clearTimeout(filePreviewCloseTimerRef.current);
      filePreviewCloseTimerRef.current = null;
    }
    setClosingPreview(null);
    setSubmittedViewportTurn(null);
  }, [cancelPreviewResize, previewSessionKey]);

  useEffect(() => {
    const retained = new Set(temporaryChatIds);
    for (const chatId of retained) knownTemporaryChatIdsRef.current.add(chatId);
    for (const cachedChatId of knownTemporaryChatIdsRef.current) {
      if (!retained.has(cachedChatId)) {
        // Shared caches are retained/pruned by the app, not by individual panes.
        if (!messageCache) messageCacheRef.current.delete(cachedChatId);
        activeViewportTurnByChatIdRef.current.delete(cachedChatId);
        knownTemporaryChatIdsRef.current.delete(cachedChatId);
      }
    }
  }, [messageCache, temporaryChatIds]);

  const quotedUnits = useMemo(() => Array.isArray(quotedContext)
    ? new Set(quotedContext.map(item => item.source?.unit).filter((unit): unit is string => !!unit))
    : undefined, [quotedContext]);
  const handleQuoteSelection = useCallback<QuoteSelection>((text, source, focus) => {
    setQuotedContext(mergeDraftQuotes(quotedContext, [{ text, source }]));
    if (focus) setComposerFocusSignal((value) => value + 1);
  }, [quotedContext, setQuotedContext]);

  useEffect(() => {
    return () => {
      if (filePreviewCloseTimerRef.current !== null) {
        window.clearTimeout(filePreviewCloseTimerRef.current);
      }
    };
  }, []);

  const hasAppMentions = displayMessages.some((message) => message.cliApps?.length || message.mcpPresets?.length);
  useEffect(() => {
    if (hasAppMentions) requestMentionCatalogs();
  }, [hasAppMentions, requestMentionCatalogs]);
  const usageSourceRef = useRef<{
    messagesReady: boolean;
    modelRequests: typeof modelRequests;
    signature: string;
    usageSnapshots: ReturnType<typeof composerUsageSnapshots>;
    contextGraphSnapshots: ReturnType<typeof composerContextSnapshots>;
  } | null>(null);
  const { usageSnapshots, contextGraphSnapshots } = useMemo(() => {
    if (!messagesReady) {
      const empty = { usageSnapshots: [] as ReturnType<typeof composerUsageSnapshots>, contextGraphSnapshots: [] as ReturnType<typeof composerContextSnapshots> };
      usageSourceRef.current = {
        messagesReady: false,
        modelRequests,
        signature: "",
        ...empty,
      };
      return empty;
    }
    // Streaming text deltas never change usage or context-graph snapshots.
    let signature = "";
    for (let i = 0; i < messages.length; i += 1) {
      const m = messages[i];
      if (m.kind === "compaction" && m.compaction?.phase === "succeeded") {
        signature += `c:${m.id}:${m.turnId ?? ""}:${m.compaction.turnSeq ?? ""}|`;
      } else if (m.role === "assistant" && m.kind !== "trace" && !m.isStreaming) {
        signature += `a:${m.id}:${m.turnId ?? ""}:${m.completedAt ?? ""}:${m.usage ? 1 : 0}:${m.roundUsages?.length ?? 0}|`;
      } else if (m.turnId && modelRequests.has(m.turnId)) {
        signature += `t:${m.turnId}:${m.id}|`;
      }
    }
    const prev = usageSourceRef.current;
    if (prev && prev.messagesReady && prev.modelRequests === modelRequests && prev.signature === signature) {
      return { usageSnapshots: prev.usageSnapshots, contextGraphSnapshots: prev.contextGraphSnapshots };
    }
    const nextUsage = composerUsageSnapshots(messages, modelRequests);
    const nextContext = composerContextSnapshots(messages, modelRequests);
    usageSourceRef.current = {
      messagesReady: true,
      modelRequests,
      signature,
      usageSnapshots: nextUsage,
      contextGraphSnapshots: nextContext,
    };
    return { usageSnapshots: nextUsage, contextGraphSnapshots: nextContext };
  }, [messages, modelRequests, messagesReady]);
  const composerContextUsage = useMemo(
    () => latestComposerContextUsage(usageSnapshots),
    [usageSnapshots],
  );
  const composerRoundUsage = useMemo(
    () => recentComposerRoundUsage(usageSnapshots),
    [usageSnapshots],
  );
  const currentGoalState = session && messagesReady ? goalState : undefined;
  // Recovery decisions gate queued input, not the ledger-owned run state.
  const recoveryNeedsDecision = !channelSession && (recoveryState?.status === "awaiting_user"
    || recoveryState?.status === "failed");
  const currentRunStartedAt = messagesReady ? runStartedAt : null;
  const turnActive = messagesReady && isStreaming;
  const restoredViewportTurnId = useMemo(
    () => turnActive ? latestActiveTurnId(displayMessages, currentRunStartedAt) : null,
    [currentRunStartedAt, displayMessages, turnActive],
  );
  const rememberedViewportTurnId = chatId
    ? activeViewportTurnByChatIdRef.current.get(chatId) ?? null
    : null;
  const canonicalRunTurnId = chatId && messagesReady && turnActive
    ? client.getRunTurnId(chatId)
    : null;
  const viewportTurnId = messagesReady && turnActive
    ? canonicalRunTurnId
      ?? rememberedViewportTurnId
      ?? historyActiveTurnId
      ?? restoredViewportTurnId
    : null;
  const submittedViewportTurnId = submittedViewportTurn?.chatId === chatId
    ? submittedViewportTurn.turnId : null;
  useEffect(() => {
    if (!chatId || !messagesReady || turnActive) return;
    activeViewportTurnByChatIdRef.current.delete(chatId);
  }, [chatId, messagesReady, turnActive]);
  const filePreviewAvailabilityCache = useMemo(
    () => new Map<string, FilePreviewAvailabilityCacheEntry>(),
    [previewSessionKey],
  );
  const filePreviewAvailabilityRevisionRef = useRef(displayMessages.length);
  filePreviewAvailabilityRevisionRef.current = displayMessages.length;
  const resolveFilePreviewAvailability = useCallback((path: string) => {
    if (!previewSessionKey) return Promise.resolve(false);
    const currentRevision = filePreviewAvailabilityRevisionRef.current;
    const cached = filePreviewAvailabilityCache.get(path);
    if (
      cached
      && (cached.available !== false || cached.revision === currentRevision)
    ) {
      return cached.promise;
    }
    const request = temporary
      ? client.requestMutation<{ available: boolean }>("temporary_chat.file_preview", {
          chat_id: chatId, path, probe: true,
        }).then((result) => result.available)
      : fetchFilePreviewAvailability(getToken(), previewSessionKey, path);
    const pending = request.catch(
      (error: unknown) => {
        if (error instanceof ApiError) {
          if (error.status === 404 && /API route not found/i.test(error.message)) {
            return true;
          }
          if ([400, 403, 404, 413, 415].includes(error.status)) return false;
        }
        return false;
      },
    );
    const entry: FilePreviewAvailabilityCacheEntry = {
      promise: pending,
      revision: currentRevision,
    };
    filePreviewAvailabilityCache.set(path, entry);
    void pending.then((available) => {
      if (filePreviewAvailabilityCache.get(path) === entry) {
        entry.available = available;
      }
    });
    return pending;
  }, [
    filePreviewAvailabilityCache,
    getToken,
    previewSessionKey,
    temporary,
    client,
    chatId,
  ]);

  // Keep the preview out of history and the run ledger until the gateway assigns its chat.
  const opening = !session && !openingHistoryKey && openingMessage?.draftKey === draftKey;
  const landingChat = !!chatId && chatId === landingChatId;
  const firstPrompt = opening || landingChat ? openingMessage?.prompt : undefined;
  const viewportMessages = useMemo(() => firstPrompt ? [firstPrompt] : displayMessages, [firstPrompt, displayMessages]);
  const initialHistoryFailed = Boolean((session || openingHistoryKey) && historyError && viewportMessages.length === 0 && !initialHistoryLoading);
  const showHeroComposer = viewportMessages.length === 0 && !initialHistoryLoading && !initialHistoryFailed;
  const composerVariant = showHeroComposer ? emptyComposerVariant : "thread";
  // Hide the picker through the first-send handoff, before the saved session row arrives.
  const projectLocked = !session ? booting : session.projectLocked !== false
    || pendingFirstTargetChatId === chatId || pendingFirstMessage?.chatId === chatId
    || (messagesReady && messages.some(row => row.role === "user" && row.deliveryStatus !== "failed"));
  const sessionModelPreset = session?.modelPreset?.trim() || null;
  const [localModelPreset, setLocalModelPreset] = useState<string | null>(null);
  useEffect(() => {
    setLocalModelPreset(null);
  }, [session?.key, sessionModelPreset]);
  const configuredPresetNames = useMemo(
    () => new Set(settings?.model_presets.map((preset) => preset.name) ?? []),
    [settings],
  );
  const activeModelPreset = (
    (localModelPreset && (!settings || configuredPresetNames.has(localModelPreset))
      ? localModelPreset
      : null)
    || (sessionModelPreset && (!settings || configuredPresetNames.has(sessionModelPreset))
      ? sessionModelPreset
      : null)
    || settings?.agent.model_preset
    || "default"
  );
  const imageInputBlocked = settings?.image_fallback_configured === false
    && settings.model_presets.find((preset) => preset.name === activeModelPreset)?.supports_images === false;
  const inspectImagePreset = useMemo(() => onInspectImagePreset
    ? () => onInspectImagePreset(activeModelPreset)
    : onOpenModelSettings, [activeModelPreset, onInspectImagePreset, onOpenModelSettings]);
  const beginPresetError = useToastAttempt(inspectImagePreset);
  const failureLine = streamError?.kind === "model_request_failed" && modelFailureLine(streamError.errorKind, i18n);
  const imageRequestError = streamError?.kind === "model_request_failed" && isImageRequestFailure(streamError.errorKind)
    ? streamError
    : null;
  useEffect(() => {
    if (!messagesReady || !imageRequestError) return;
    beginPresetError().show?.({
      message: resolveModelRequestFailureCopy(imageRequestError, t).title,
      tone: "error",
      dedupeKey: `image-request-failed:${imageRequestError.chatId}`,
      action: inspectImagePreset ? { label: t("settings.models.viewPreset"), run: inspectImagePreset } : undefined,
    });
    dismissStreamError();
  }, [dismissStreamError, imageRequestError, inspectImagePreset, messagesReady, beginPresetError, t]);
  useEffect(() => {
    setModelFallback(null);
    if (!chatId) return;
    return client.onChat(chatId, (event) => {
      if (event.event !== "turn_model_updated") return;
      if (event.fallback !== true) {
        // The next turn starts with its configured model, not the previous fallback.
        setModelFallback(null);
        return;
      }
      const model = event.model_name.trim();
      if (!model) return;
      const reauthProvider = typeof event.reauth_provider === "string"
        ? event.reauth_provider.trim() || undefined : undefined;
      // A tool loop may report the same fallback repeatedly. Closing the notice
      // lasts until the next turn/model change, without changing the actual preset.
      setModelFallback((current) => {
        if (current?.chatId === chatId && current.model === model) {
          // An explicit auth rejection is actionable even after dismissing a
          // generic fallback. A circuit-skipped call must not erase that reason.
          return reauthProvider && reauthProvider !== current.reauthProvider
            ? { ...current, reauthProvider, dismissed: false } : current;
        }
        return { chatId, model, reauthProvider, dismissed: false };
      });
    });
  }, [activeModelPreset, chatId, client]);
  const [modelMenuOpen, setModelMenuOpen] = useState(false);
  const { data: modelOptionsData, select: selectModelOptions, reset: resetModelOptions,
    sendValue: selectedModelOptions, moveToSession: moveModelOptionsToSession } = useSessionModelOptions({
    sessionKey: session?.key ?? null, preset: activeModelPreset, settings,
    open: modelMenuOpen, disabled: temporary, storedValue: session?.modelOptions,
  });
  // A receipt for the previous chat must not change the newly opened chat's badge.
  const modelScope = useRef(0);
  const [requestedModel, setRequestedModel] = useState<{ scope: number; name: string } | null>(null);
  useLayoutEffect(() => () => { modelScope.current++; }, [client, chatId]);
  const handleModelPresetChange = useCallback((name: string) => {
    const select = (preset: string) => {
      resetModelOptions(preset);
      setLocalModelPreset(preset);
    };
    if (!chatId) return select(name);
    const request = { scope: modelScope.current, name };
    setRequestedModel(request);
    return switchModelPreset(client, chatId, name).then((preset) => {
      if (request.scope === modelScope.current) select(preset);
    }).finally(() => setRequestedModel(current => current === request ? null : current));
  }, [chatId, client, resetModelOptions]);
  const modelPresetOptions = useMemo(
    () => modelPresetOptionsFromSettings(settings),
    [settings],
  );
  const availableSlashCommands = useMemo(
    () => temporary
      ? slashCommands.filter(({ command }) => command === "/model" || command === "/stop")
      : channelSession
        ? slashCommands.filter(({ command }) => command !== "/new" && command !== "/restart" && command !== "/trigger")
        : slashCommands,
    [channelSession, slashCommands, temporary],
  );
  // Only the label previews a request: options and payloads use the receipt.
  const displayedModelPreset = requestedModel?.scope === modelScope.current ? requestedModel.name : activeModelPreset;
  const modelBadge = useMemo(
    () => toModelBadgeInfo(modelName, settings, displayedModelPreset),
    [displayedModelPreset, modelName, settings],
  );
  const modelBadgeLabel = modelBadge.needsSetup
    ? t("thread.composer.configureModel")
    : modelBadge.label;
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

  const refreshModelSettings = useCallback(async () => {
    try {
      setSettings(await fetchSettings(getToken()));
    } catch {
      if (!settingsSnapshot) setSettings(null);
    }
  }, [getToken, settingsSnapshot]);

  useEffect(() => {
    if (settingsSnapshot) {
      setSettings(settingsSnapshot);
      return;
    }
    if (!settingsLoading) void refreshModelSettings();
  }, [refreshModelSettings, settingsLoading, settingsSnapshot]);

  useEffect(() => {
    return client.onRuntimeModelUpdate(() => {
      void refreshModelSettings();
    });
  }, [client, refreshModelSettings]);

  const lastRunTurnId = chatId ? client.getRunTurnId(chatId) : null;
  const completedRunTurnId = chatId && lastRunTurnId && client.isRunCompleted(chatId, lastRunTurnId)
    ? lastRunTurnId : null;
  const queueCompletedTurnIds = useMemo(() => {
    const canonical = hasPendingToolCalls ? [] : completedTurnIds;
    // Live terminal facts can release the queue before the history refresh finishes.
    return completedRunTurnId && !canonical.includes(completedRunTurnId)
      ? [...canonical, completedRunTurnId] : canonical;
  }, [completedTurnIds, completedRunTurnId, hasPendingToolCalls]);

  useEffect(() => {
    if (!historyKey || !chatId) return;
    return client.onSessionUpdate((updatedChatId, scope) => {
      if (updatedChatId !== chatId) return;
      if (scope === "metadata" || scope === "subagents") return;
      // A turn-end thread refresh can arrive while the viewport is easing the
      // final layout change. User-driven scrolling already disables following,
      // so keep an active programmatic follow alive across canonical hydration.
      refreshHistory();
    });
  }, [chatId, client, historyKey, refreshHistory]);

  const wasPageHiddenRef = useRef(document.visibilityState === "hidden");
  useEffect(() => {
    const refreshOnReturn = () => {
      if (document.visibilityState === "hidden") {
        wasPageHiddenRef.current = true;
        return;
      }
      if (!wasPageHiddenRef.current) return;
      wasPageHiddenRef.current = false;
      if (!historyKey || !chatId || client.status !== "open" || loading) return;
      if (
        !turnActive
        && !hasPendingToolCalls
        && !client.hasUnsettledRun(chatId)
        && !historyError
      ) {
        return;
      }
      refreshHistory();
    };
    document.addEventListener("visibilitychange", refreshOnReturn);
    return () => document.removeEventListener("visibilitychange", refreshOnReturn);
  }, [
    chatId,
    client,
    hasPendingToolCalls,
    historyKey,
    historyError,
    loading,
    refreshHistory,
    turnActive,
  ]);

  useEffect(() => {
    let refreshOnNextOpen = client.status !== "open";
    return client.onStatus((status) => {
      if (status !== "open") {
        refreshOnNextOpen = true;
        return;
      }
      if (refreshOnNextOpen) refreshHistory();
      refreshOnNextOpen = false;
    });
  }, [client, refreshHistory]);

  // The landing composer queues the first message while `new_chat` is in flight.
  // Only the chat created for that send may consume it; selecting another chat
  // while creation is pending must not leak the message there.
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
      const targetKey = sessionKeyByChatIdRef.current.get(targetChatId) ?? `websocket:${targetChatId}`;
      const targetTemporary = knownTemporaryChatIdsRef.current.has(targetChatId)
        || (chatIdRef.current === targetChatId && temporary);
      const persistTarget = Boolean(draftStore) && !targetTemporary;
      const current = activeDraftStore.get(targetKey, persistTarget);
      const composerEmpty = !current?.text
        && !current?.attachments.length
        && !current?.sessionMentions.length
        && !current?.quotedContext;
      if (composerEmpty && payload.outgoingDraft) {
        if (chatIdRef.current === targetChatId) recallTurn(turnId);
        else messageCacheRef.current.delete(targetKey);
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
                activeViewportTurnByChatIdRef.current.set(targetChatId, resent.turnId);
                setSubmittedViewportTurn({ chatId: targetChatId, turnId: resent.turnId });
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
      activeViewportTurnByChatIdRef.current.set(chatId, submitted.turnId);
      setSubmittedViewportTurn({ chatId, turnId: submitted.turnId });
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
      activeViewportTurnByChatIdRef.current.set(chatId, submitted.turnId);
      setSubmittedViewportTurn({ chatId, turnId: submitted.turnId });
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

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const commands = await listSlashCommands(getToken());
        if (!cancelled) setSlashCommands(commands);
      } catch {
        if (!cancelled) setSlashCommands([]);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [getToken]);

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
      setLandingChatId(null);
      setOpeningMessage(pending);
      let newId;
      try {
        newId = await onCreateChat?.(
          workspaceScope, pending.prompt ? content : undefined, localModelPreset, pending.prompt ? setLandingChatId : undefined,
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
      pendingFirstRef.current = pending;
      moveModelOptionsToSession(`websocket:${newId}`, pending.options?.modelOptions);
      setPendingFirstTargetChatId(newId);
      return delivery;
    },
    [activeDraftStore, booting, draftKey, localModelPreset, moveModelOptionsToSession, onCreateChat, persistDraft, withWorkspaceScope, workspaceScope],
  );

  const inspectAttachment = useCallback(async (path: string) => {
    const result = await client.requestMutation("attachment.inspect", {
      chat_id: chatId, path, ...(!channelSession && workspaceScope ? { workspace_scope: workspaceScope } : {}),
    });
    if (!isLocalAttachment(result)) throw new Error("Invalid attachment metadata");
    return result;
  }, [channelSession, chatId, client, workspaceScope]);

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
        activeViewportTurnByChatIdRef.current.set(chatId, submitted.turnId);
        setSubmittedViewportTurn({ chatId, turnId: submitted.turnId });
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

  const loadTemporaryFilePreview = useCallback((path: string) =>
    client.requestMutation<FilePreviewPayload>("temporary_chat.file_preview", {
      chat_id: chatId, path,
    }).catch((error: unknown) => {
      if (error instanceof Error && "status" in error && typeof error.status === "number") {
        throw new ApiError(error.status, error.message);
      }
      throw error;
    }), [client, chatId]);

  const handleCloseFilePreview = useCallback(() => {
    if (!previewSessionKey || !previewState.activeId || filePreviewClosing) return;
    cancelPreviewResize();
    setClosingPreview({ key: previewSessionKey, state: previewState });
    // Record the closed state immediately, even if navigation interrupts the animation.
    closePreview();
    filePreviewCloseTimerRef.current = window.setTimeout(() => {
      filePreviewCloseTimerRef.current = null;
      setClosingPreview(null);
    }, FILE_PREVIEW_CLOSE_ANIMATION_MS);
  }, [cancelPreviewResize, previewSessionKey, filePreviewClosing, previewState, closePreview]);

  const cancelPreviewClose = useCallback(() => {
    cancelPreviewResize();
    if (filePreviewCloseTimerRef.current !== null) {
      window.clearTimeout(filePreviewCloseTimerRef.current);
      filePreviewCloseTimerRef.current = null;
    }
    setClosingPreview(null);
  }, [cancelPreviewResize]);

  const handleOpenFilePreview = useCallback((path: string) => {
    setContextSidebarOpen(false);
    setSubagentSidebarOpen(false);
    setSubagentDismissToken((token) => token + 1);
    cancelPreviewClose();
    openFile(path);
  }, [cancelPreviewClose, openFile]);

  const handleContextSidebarOpenChange = useCallback((open: boolean) => {
    if (open) {
      cancelPreviewClose(); closePreview();
      setSubagentSidebarOpen(false);
      setSubagentDismissToken((token) => token + 1);
    }
    setContextSidebarOpen(open);
  }, [cancelPreviewClose, closePreview]);

  const handleSubagentSidebarOpenChange = useCallback((open: boolean) => {
    if (open) {
      setContextSidebarOpen(false);
      cancelPreviewClose(); closePreview();
    }
    setSubagentSidebarOpen(open);
  }, [cancelPreviewClose, closePreview]);

  const handleClosePreviewTab = useCallback((id: string) => {
    if (previewState.tabs.length === 1) handleCloseFilePreview();
    else {
      cancelPreviewResize();
      closeTab(id);
    }
  }, [cancelPreviewResize, previewState.tabs.length, handleCloseFilePreview, closeTab]);

  // Markdown blocks can retain rendered links while their text is unchanged.
  // Keep their callback stable, but always act on the current pane/session state.
  const openFilePreviewRef = useRef(handleOpenFilePreview);
  openFilePreviewRef.current = handleOpenFilePreview;
  const openFilePreview = useCallback((path: string) => openFilePreviewRef.current(path), []);
  const resolveFileMetadata = useCallback((path: string) => {
    if (!previewSessionKey) return Promise.reject(new Error("No active session"));
    return temporary
      ? client.requestMutation<FileReferenceMetadata>("temporary_chat.file_preview", {
        chat_id: chatId, path, metadata: true,
      })
      : fetchFileReferenceMetadata(getToken(), previewSessionKey, path);
  }, [chatId, client, getToken, previewSessionKey, temporary]);
  const loadFilePreview = useCallback((path: string) => {
    if (!previewSessionKey) return Promise.reject(new Error("No active session"));
    return temporary ? loadTemporaryFilePreview(path) : fetchFilePreview(getToken(), previewSessionKey, path);
  }, [previewSessionKey, temporary, loadTemporaryFilePreview, getToken]);
  const filePreviews = useMemo(() => createFilePreviewResource(loadFilePreview), [loadFilePreview]);
  const fileActions = useMemo(() => ({
    resolveMetadata: resolveFileMetadata,
    loadPreview: filePreviews.load,
  }), [resolveFileMetadata, filePreviews]);

  useEffect(() => {
    if (!previewOpen || !headerActive) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented || event.isComposing) return;
      // Let a dialog/menu above the pane consume Escape without closing this preview.
      if (hasAnyOverlayMounted()) return;
      event.preventDefault();
      handleCloseFilePreview();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [previewOpen, headerActive, handleCloseFilePreview]);

  const handleForkFromMessage = useCallback(
    async (beforeUserIndex: number) => {
      if (!chatId || !onForkChat) return;
      const forkedChatId = await onForkChat(chatId, beforeUserIndex);
      if (!forkedChatId) return;
      messageCacheRef.current.delete(`websocket:${forkedChatId}`);
    },
    [chatId, onForkChat],
  );

  const modelOptionsControl = useMemo(
    () => ({ data: modelOptionsData, onChange: selectModelOptions }),
    [modelOptionsData, selectModelOptions],
  );
  const subagentInputKey = useMemo(
    () => latestSubagentInputKey(displayMessages),
    [displayMessages],
  );
  const handleRevealQuote = useCallback((item: DraftQuote) => {
    viewportRef.current?.cancelAutoScroll();
    if (!shellRef.current || !revealQuote(shellRef.current, item)) {
      showThreadToastRef.current?.({ tone: "info", message: t("message.quoteUnavailable") });
    }
  }, [t]);
  const narrowGoalViewport = useNarrowGoalViewport();
  const hasVisibleGoal = Boolean(currentGoalState && (currentGoalState.active || currentGoalState.status === "blocked"));
  const goalElement = useMemo(
    () => hasVisibleGoal && !narrowGoalViewport && currentGoalState
      ? <GoalIsland key={historyKey} goal={currentGoalState} cancelDisabled={!online} onCancel={cancelGoal} />
      : undefined,
    [cancelGoal, currentGoalState, hasVisibleGoal, historyKey, narrowGoalViewport, online],
  );
  const footerGoalElement = useMemo(
    () => hasVisibleGoal && narrowGoalViewport && currentGoalState
      ? <GoalIsland key={historyKey} goal={currentGoalState} cancelDisabled={!online} onCancel={cancelGoal} placement="footer" />
      : undefined,
    [cancelGoal, currentGoalState, hasVisibleGoal, historyKey, narrowGoalViewport, online],
  );

  const renderSubagentComposer = useCallback(({ task, onSend, disabled }: SubagentComposerSlotProps) => {
    const rawSubagentPreset = task.model_preset?.trim() || null;
    const subagentModelPreset = (
      (rawSubagentPreset && (!settings || configuredPresetNames.has(rawSubagentPreset))
        ? rawSubagentPreset
        : null)
      || settings?.agent.model_preset
      || "default"
    );
    const subagentBadge = toModelBadgeInfo(modelName, settings, subagentModelPreset);
    const subagentBadgeLabel = subagentBadge.needsSetup
      ? t("thread.composer.configureModel")
      : subagentBadge.label;
    const subagentImageBlocked = settings?.image_fallback_configured === false
      && settings.model_presets.find((preset) => preset.name === subagentModelPreset)?.supports_images === false;
    const inspectSubagentImagePreset = onInspectImagePreset
      ? () => onInspectImagePreset(subagentModelPreset)
      : onOpenModelSettings;
    return (
      <ThreadComposer
        key={task.session_key}
        draftKey={`subagent:${task.session_key}`}
        draftStore={activeDraftStore}
        onSend={onSend}
        autoFocus={false}
        imageInputBlocked={subagentImageBlocked}
        onInspectImagePreset={inspectSubagentImagePreset}
        disabled={disabled}
        isStreaming={false}
        modelLabel={subagentBadgeLabel}
        modelDetail={subagentBadge.model}
        modelPreset={subagentModelPreset}
        modelProvider={subagentBadge.provider}
        modelProviderLabel={subagentBadge.providerLabel}
        modelNeedsSetup={subagentBadge.needsSetup}
        onModelBadgeClick={subagentBadge.needsSetup ? onOpenModelSettings : undefined}
        variant="thread"
        narrow
        slashCommands={availableSlashCommands}
        onMentionSearch={requestMentionCatalogs}
        cliApps={cliApps}
        mcpPresets={mcpPresets}
        sessions={mentionSessions}
        skills={skills}
        userShellEnabled={!channelSession}
        onInspectAttachment={inspectAttachment}
        onTranscribeAudio={transcribeAudio}
        hostOnline={online}
        connectionOffline={connectionOffline}
        workspaceScope={session ? pendingWorkspaceScope ?? workspaceScope : workspaceScope}
        workspaceControlsHidden={temporary}
        workspaceDefaultScope={workspaceDefaultScope}
        workspaceControls={workspaceControls}
        workspaceScopeDisabled
        workspaceProjectLocked
        transcriptionProvider={settingsSnapshot?.transcription?.provider}
        ingressLimits={ingressLimits}
      />
    );
  }, [
    activeDraftStore,
    availableSlashCommands,
    channelSession,
    cliApps,
    configuredPresetNames,
    connectionOffline,
    ingressLimits,
    inspectAttachment,
    mcpPresets,
    mentionSessions,
    modelName,
    onInspectImagePreset,
    onOpenModelSettings,
    online,
    pendingWorkspaceScope,
    requestMentionCatalogs,
    session,
    settings,
    settingsSnapshot?.transcription?.provider,
    skills,
    t,
    temporary,
    transcribeAudio,
    workspaceControls,
    workspaceDefaultScope,
    workspaceScope,
  ]);

  const composer = (renderContextUsage: ComposerUsageControl | undefined) => (
    <ShakeBox
      trigger={restoredDraft?.chatId === chatId ? restoredDraft.revision : 0}
      className={composerVariant === "hero" ? "thread-composer-stack is-hero" : "thread-composer-stack"}
    >
      <SubagentTaskDock inputKey={subagentInputKey} />
      <ThreadComposer
        key={session ? `${draftKey}:${restoredDraft?.chatId === chatId ? restoredDraft.revision : 0}` : draftKey}
        draftKey={draftKey}
        draftStore={activeDraftStore}
        persistDraft={persistDraft}
        onSend={session ? handleThreadSend : handleWelcomeSend}
        autoFocus={!searchTarget && (!session || (composerActive && !openingHistoryKey))}
        onNavigationFocus={onNavigationFocus}
        imageInputBlocked={imageInputBlocked}
        onInspectImagePreset={inspectImagePreset}
        disabled={session ? !chatId || !!pendingWorkspaceScope || temporaryReadOnly : booting}
        onCancelSend={opening ? cancelOpeningMessage : undefined}
        placeholder={temporaryReadOnly ? t("temporaryChat.disconnectedPlaceholder") : undefined}
        inputAriaLabel={composerInputAriaLabel}
        targetPaneControl={composerTargetControl}
        isStreaming={turnActive}
        modelLabel={modelBadgeLabel}
        modelDetail={modelBadge.model}
        modelPreset={activeModelPreset}
        modelPresets={modelPresetOptions}
        modelOptionsControl={modelOptionsControl}
        onModelMenuOpenChange={setModelMenuOpen}
        onModelPresetChange={handleModelPresetChange}
        modelProvider={modelBadge.provider}
        modelProviderLabel={modelBadge.providerLabel}
        modelNeedsSetup={modelBadge.needsSetup}
        onModelBadgeClick={modelBadge.needsSetup ? onOpenModelSettings : undefined}
        onManageModels={onOpenModelSettings}
        renderContextUsage={renderContextUsage}
        variant={session || openingHistoryKey || firstPrompt ? composerVariant : "hero"}
        surfaceRef={setComposerSurface}
        slashCommands={availableSlashCommands}
        onMentionSearch={requestMentionCatalogs}
        cliApps={cliApps}
        mcpPresets={mcpPresets}
        sessions={mentionSessions}
        skills={skills}
        userShellEnabled={!channelSession}
        onInspectAttachment={inspectAttachment}
        onTranscribeAudio={transcribeAudio}
        goalState={currentGoalState}
        footerGoal={footerGoalElement}
        selectionToolbarRef={setSelectionToolbar}
        onFavoriteWorkspaceProject={favoriteWorkspaceProject}
        onResolveWorkspaceProject={resolveWorkspaceProject}
        onLoadWorkspaceProjects={loadWorkspaceProjects}
        workspacePickerLayoutAnchor={conversationElement}
        hostOnline={online}
        connectionOffline={connectionOffline}
        blockSendWhileOffline={!session}
        onBrowseWorkspaceDirectories={browseWorkspaceDirectories}
        workspaceScope={session ? pendingWorkspaceScope ?? workspaceScope : workspaceScope}
        workspaceControlsHidden={temporary}
        workspaceDefaultScope={workspaceDefaultScope}
        workspaceControls={workspaceControls}
        workspaceScopeDisabled={workspaceScopeDisabled || channelSession}
        workspaceProjectLocked={multiplePanes || projectLocked}
        workspaceError={workspaceError}
        onWorkspaceScopeChange={channelSession ? undefined : onWorkspaceScopeChange}
        transcriptionProvider={settingsSnapshot?.transcription?.provider}
        ingressLimits={ingressLimits}
        quotedContext={quotedContext}
        onQuotedContextChange={setQuotedContext}
        onRevealQuote={handleRevealQuote}
        {...session && {
          activeTurnId: turnActive && chatId ? client.getRunTurnId(chatId) ?? historyActiveTurnId : null,
          completedTurnIds: messagesReady && !recoveryNeedsDecision
            && chatId && !client.hasUnsettledRun(chatId) ? queueCompletedTurnIds : undefined,
          onStop: stop,
          stopPending,
          stopHint: channelSession ? t("thread.composer.stopSharedTurn") : undefined,
          pendingQueueKey: temporary ? null : chatId,
          temporaryQueueChatId: temporary ? chatId ?? undefined : undefined,
          focusRequest: composerFocusSignal,
        }}
      />
    </ShakeBox>
  );

  const emptyState = opening && openingMessage.options?.createLocalTrigger ? (
    <span role="status" className="text-xs text-muted-foreground">{t("thread.composer.placeholderOpening")}</span>
  ) : initialHistoryLoading ? (
    <ThreadLoadingSkeleton />
  ) : initialHistoryFailed ? (
    <h1 className="sr-only">{title}</h1>
  ) : (
    <>
      <h1 className="sr-only">{session ? title : t(temporary || temporaryChatEnabled ? "temporaryChat.title" : "sidebar.newChat")}</h1>
      {temporary || temporaryChatEnabled ? (
        <div className="max-w-md px-5 text-center text-sm text-muted-foreground">
          <p className="mb-1 font-medium text-foreground">{t("temporaryChat.title")}</p>
          <p>{t("temporaryChat.retention")} {t("temporaryChat.expiration")}</p>
          <p>{t("temporaryChat.externalEffects")}</p>
        </div>
      ) : null}
    </>
  );
  const sessionInfoAction = session && historyKey && !channelSession ? (
    <SessionInfoPopover client={client} sessionKey={historyKey} token={token} />
  ) : undefined;
  const touchPromptSearch = useMediaQuery("(any-pointer: coarse)");
  const [narrowPromptRail, setNarrowPromptRail] = useState(false);
  useLayoutEffect(() => {
    if (!conversationElement) {
      setNarrowPromptRail(false);
      return;
    }
    const measure = (width: number) => {
      if (width <= 0) return;
      const remPx = Number.parseFloat(getComputedStyle(document.documentElement).fontSize) || 16;
      setNarrowPromptRail(width <= 59 * remPx);
    };
    measure(conversationElement.getBoundingClientRect().width);
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(([entry]) => measure(entry.contentRect.width));
    observer.observe(conversationElement);
    return () => observer.disconnect();
  }, [conversationElement]);
  const promptNavigatorAction = session && historyKey ? (
    <PromptNavigator
      hideTrigger={!touchPromptSearch && !narrowPromptRail}
      shortcutEnabled={composerActive}
      messages={displayMessages}
      prompts={promptNavigation.prompts}
      onJumpToPrompt={(promptId) => viewportRef.current?.jumpToUserPrompt(promptId)}
    />
  ) : undefined;

  const actionsPortaled = actionsPortalTarget !== undefined;
  const goalPortaled = goalPortalTarget !== undefined;
  const threadHeaderActions = (
    <ThreadHeaderActions
      sessionInfoAction={sessionInfoAction}
      promptNavigatorAction={promptNavigatorAction}
      actions={headerActions}
      temporaryChatEnabled={temporaryChatEnabled}
      temporaryChatDisabled={booting || turnActive}
      onTemporaryChatEnabledChange={
        showTemporaryChatControl ? onTemporaryChatEnabledChange : undefined
      }
    />
  );

  const threadHeader = !hideHeader && (!actionsPortaled || (Boolean(goalElement) && !goalPortaled)) ? (
    <ThreadHeader
      className={previewOpen ? "h-10" : undefined}
      title={title}
      goal={goalElement}
      onToggleSidebar={onToggleSidebar}
      theme={theme}
      onToggleTheme={onToggleTheme}
      hideSidebarToggleForHostChrome={hideSidebarToggleForHostChrome}
      hideSidebarToggle={hideSidebarToggle}
      hideThemeButton={hideThemeButton}
      hideTitle={hideHeaderTitle}
      actions={actionsPortaled ? undefined : headerActions}
      minimal={!session && !loading}
      promptNavigatorAction={actionsPortaled ? undefined : promptNavigatorAction}
      sessionInfoAction={actionsPortaled ? undefined : sessionInfoAction}
      temporaryChatEnabled={temporaryChatEnabled}
      temporaryChatDisabled={booting || turnActive}
      onTemporaryChatEnabledChange={
        !actionsPortaled && showTemporaryChatControl ? onTemporaryChatEnabledChange : undefined
      }
    />
  ) : null;

  const inlineComposerHost = useMemo(
    () => (inlineComposer ? <div ref={setLocalComposerHost} /> : null),
    [inlineComposer],
  );
  const paneParentProvenance = useMemo(() => {
    const resolved = resolveParentSession(
      session,
      session?.parentSessionKey ? sessions.find((item) => item.key === session.parentSessionKey) : null,
    );
    return resolved ? { ...resolved, navigable: resolved.navigable && Boolean(onSelectSession) } : null;
  }, [onSelectSession, session, sessions]);

  return (
    <SubagentTasksProvider
      client={client}
      token={token}
      sessionKey={session?.key ?? null}
      historyEnabled={webuiCapabilities.includes("webui.subagents.history.v1")}
      windowReady={messagesReady && (!initialHistoryLoading || displayMessages.length > 0)}
      active={composerActive}
      sidebarHost={contextSidebarHost}
      forceDrawer={multiplePanes}
      dismissToken={subagentDismissToken}
      cliApps={cliApps}
      mcpPresets={mcpPresets}
      onOpenFilePreview={previewSessionKey ? openFilePreview : undefined}
      onDetailOpenChange={handleSubagentSidebarOpenChange}
      onOpenPromotedChat={!temporary ? onOpenSubagentChat : undefined}
      renderComposer={!temporary ? renderSubagentComposer : undefined}
      enabled={!temporary && !!session?.key.startsWith("websocket:") && webuiCapabilities.includes("webui.subagents.v1")}
    >
    <section ref={setSidebarHost} data-preview-open={sidebarOpen || undefined} data-temporary-readonly={temporaryReadOnly || undefined} className="thread-preview-layout relative flex min-h-0 flex-1 overflow-hidden">
      <div ref={setConversationElement} data-active-thread={composerActive ? "" : undefined} className={cn(
        "thread-conversation relative flex min-w-0 flex-1 flex-col overflow-hidden",
        headerPortalTarget === undefined && !hideHeader && "thread-workspace",
      )}>
        {hideHeaderTitle && multiplePanes && !temporary && (session?.handle || paneParentProvenance) ? (
          <div
            aria-label={session?.handle ? `Session @${session.handle.name}` : undefined}
            className="flex shrink-0 items-center justify-end gap-2 px-3 pt-[var(--pane-topbar-inset,0px)] text-[11px]"
          >
            {paneParentProvenance ? (
              <button
                type="button"
                disabled={!paneParentProvenance.navigable}
                onClick={paneParentProvenance.navigable ? () => onSelectSession?.(paneParentProvenance.key) : undefined}
                className={cn(
                  "inline-flex h-6 items-center rounded-full border border-border/60 bg-foreground/[0.03] px-2 text-[11px] text-muted-foreground",
                  paneParentProvenance.navigable ? "transition-colors hover:bg-foreground/[0.07] hover:text-foreground" : "cursor-default",
                )}
              >
                {t("thread.subagents.fromParent", { parent: paneParentProvenance.label })}
              </button>
            ) : null}
            {session?.handle ? (
              <span className="flex h-8 items-center">
                <SessionHandleLabel id={session.handle.id}>
                  @{session.handle.name}
                </SessionHandleLabel>
              </span>
            ) : null}
          </div>
        ) : null}
        {headerPortalTarget === undefined ? threadHeader : null}
        {conversationElement && Array.isArray(quotedContext) && <QuoteHighlights root={conversationElement} quotes={quotedContext} />}
        <FilePreviewAvailabilityProvider
          resolve={previewSessionKey ? resolveFilePreviewAvailability : undefined}
        >
          <FileActionsProvider value={previewSessionKey ? fileActions : undefined}>
          <McpCatalogContext.Provider value={toolsCatalog}>
          <MessageEditingProvider chatId={chatId} busy={turnActive} historyVersion={historyVersion} lastMessage={displayMessages.at(-1)} refreshHistory={refreshHistory}
            onBegin={anchorMessageEdit}
            enabled={!!chatId && !temporary && messagesReady && historyKey === `websocket:${chatId}`}>
          <ExecSessionCommandsContext.Provider value={sessionCommands}>
          <LinkPreviewProvider token={webuiCapabilities.includes("webui.link-preview.v1") ? token : undefined}>
          <SelectionToolbarContext.Provider value={selectionToolbar}>
          <ThreadViewport
            ref={viewportRef}
            toastViewport={<ThreadToastViewport>
              {opening && connectionOffline && (
                <PersistentToast tone="info" message={t("thread.composer.waitingForConnection")} />
              )}
              {initialHistoryFailed && (
                <PersistentToast
                  tone="error"
                  message={t("thread.history.loadFailed")}
                  detail={historyError ?? undefined}
                  action={{ label: t("common.retry"), run: refreshHistory }}
                />
              )}
              {promptNavigation.operation === "search" && promptNavigation.error && (
                <PersistentToast tone="error" message={promptNavigation.error}
                  action={promptNavigation.searchRetryable ? { label: t("common.retry"), run: promptNavigation.retry } : undefined}
                  secondaryAction={{ label: t("recovery.dismiss"), run: promptNavigation.cancel }} />
              )}
              {session && messagesReady && (recoveryNeedsDecision && recoveryState ? (
                <RecoveryNotice key={chatId} state={recoveryState} onContinue={continueRecovery} onDismiss={dismissRecovery}
                  onOpenSettings={onOpenModelSettings} onInspectImagePreset={inspectImagePreset} imageInputBlocked={imageInputBlocked}
                  providerLabel={recoveryState.failure_provider
                    ? providerDisplayLabel(settings?.providers ?? [], recoveryState.failure_provider)
                    : undefined} />
              ) : failureLine ? (
                <PersistentToast tone="error" message={failureLine} secondaryAction={{ label: t("recovery.dismiss"), run: dismissStreamError }} />
              ) : null)}
              {streamError && !failureLine && !imageRequestError && !hasInlineDeliveryError(messages, streamError) ? (
                <StreamErrorNotice
                  error={streamError}
                  onDismiss={dismissStreamError}
                  onOpenSettings={onOpenModelSettings}
                />
              ) : null}
              {modelFallback?.chatId === chatId && !modelFallback.dismissed ? (
                <ModelFallbackNotice
                  model={modelFallback.model}
                  reauthProvider={modelFallback.reauthProvider}
                  reauthProviderLabel={modelFallback.reauthProvider
                    ? providerDisplayLabel(settings?.providers ?? [], modelFallback.reauthProvider)
                    : undefined}
                  onOpenSettings={onOpenModelSettings}
                  onDismiss={() => setModelFallback((current) => current && { ...current, dismissed: true })}
                />
              ) : null}
              {sandboxNotice.issue && onOpenSandboxSettings && !streamError && !recoveryNeedsDecision ? (
                <SandboxNotice issue={sandboxNotice.issue} onDismiss={sandboxNotice.dismiss}
                  backend={settingsSnapshot?.advanced.exec_sandbox_status?.supported_backend}
                  onOpenSettings={() => onOpenSandboxSettings(
                    sandboxNotice.issue === "missing" || sandboxNotice.issue === "path" ? "sandbox-launcher" : "sandbox",
                  )} />
              ) : null}
            </ThreadToastViewport>}
            messages={viewportMessages}
            messagesKey={messagesKey}
            fromWelcome={landingChat}
            navigation={promptNavigation}
            navigationFrame={navigationFrame}
            temporary={temporary || (opening && temporaryChatEnabled)}
            isStreaming={firstPrompt ? !connectionOffline && !openingMessage?.options?.sideChannel : turnActive}
            runStartedAt={currentRunStartedAt}
            retryStatus={retryStatus}
            emptyState={emptyState}
            initialLoading={initialHistoryLoading}
            initialError={historyError}
            onRetryInitial={refreshHistory}
            composer={inlineComposerHost}
            onComposerLayoutChange={alignSidebar}
            activeTurnId={firstPrompt?.turnId ?? viewportTurnId}
            submittedPromptTurnId={firstPrompt?.turnId ?? submittedViewportTurnId}
            conversationKey={historyKey}
            conversationReady={messagesReady}
            showScrollToBottomButton={!!session}
            cliApps={cliApps}
            mcpPresets={mcpPresets}
            slashCommands={availableSlashCommands}
            forkBoundaryMessageCount={forkBoundaryMessageCount}
            hasMoreBefore={hasMoreBefore}
            loadingOlder={loadingOlder}
            olderError={olderError}
            userMessageOffset={userMessageOffset}
            onLoadOlder={loadOlder}
            traceDetailScope={historyKey}
            onLoadTraceDetails={messagesReady ? loadTraceDetails : undefined}
            onOpenFilePreview={previewSessionKey ? openFilePreview : undefined}
            onForkFromMessage={session && onForkChat && !channelSession ? handleForkFromMessage : undefined}
            quotedUnits={quotedUnits}
            onQuoteSelection={session ? handleQuoteSelection : undefined}
          />
          </SelectionToolbarContext.Provider>
          </LinkPreviewProvider>
          </ExecSessionCommandsContext.Provider>
            </MessageEditingProvider>
          </McpCatalogContext.Provider>
          </FileActionsProvider>
        </FilePreviewAvailabilityProvider>
      </div>
      {headerPortalTarget && headerActive
        ? createPortal(threadHeader, headerPortalTarget)
        : null}
      {actionsPortalTarget && headerActive && !hideHeader
        ? createPortal(threadHeaderActions, actionsPortalTarget)
        : null}
      {goalPortalTarget && goalElement && headerActive && !hideHeader
        ? createPortal(goalElement, goalPortalTarget)
        : null}
      <ComposerUsagePopover
        sessionKey={previewSessionKey}
        context={composerContextUsage}
        rounds={composerRoundUsage}
        snapshots={contextGraphSnapshots}
        hasHistory={usageSnapshots.length > 0}
        forceDrawer={multiplePanes}
        sidebarHost={contextSidebarHost}
        open={contextSidebarOpen}
        onOpenChange={handleContextSidebarOpenChange}
        onOpenFile={handleOpenFilePreview}
      >
        {(renderContextUsage) => createPortal(
          <div
            hidden={!composerActive}
            aria-hidden={!composerActive}
            data-testid={composerActive ? "active-pane-composer" : undefined}
            data-active-composer={composerActive || undefined}
          >
            {waitingForSession ? null : composer(renderContextUsage)}
          </div>,
          composerMount,
        )}
      </ComposerUsagePopover>
      {activePreview && previewSessionKey ? (
        <ToastProvider key={previewSessionKey} scopeKey={previewSessionKey}>
        <FileActionsProvider value={fileActions}>
        <PreviewPane
          tabs={visiblePreview.tabs}
          activeId={activePreview.id}
          width={filePreviewWidth}
          isClosing={filePreviewClosing}
          onSelect={selectTab}
          onCloseTab={handleClosePreviewTab}
          onClose={handleCloseFilePreview}
          panelRef={previewPanelRef}
          onResizeStart={handleFilePreviewResizeStart}
        >
          <LocalToastViewport surface="preview" />
          <FilePreviewPanel
            key={activePreview.id}
            sessionKey={previewSessionKey}
            path={activePreview.value}
            token={token}
            loadPreview={filePreviews.load}
            initialPreview={filePreviews.peek(activePreview.value)}
            onOpenFilePreview={openFilePreview}
            onResolvePath={resolveFile}
          />
        </PreviewPane>
        </FileActionsProvider>
        </ToastProvider>
      ) : null}
    </section>
    </SubagentTasksProvider>
  );
}
