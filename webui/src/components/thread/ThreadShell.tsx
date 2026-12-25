import { Suspense, useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { ReactNode } from "react";
import { createPortal } from "react-dom";
import { useTranslation } from "react-i18next";

import { FilePreviewAvailabilityProvider } from "@/components/FilePreviewAvailabilityContext";
import { LinkPreviewProvider } from "@/components/link-preview-context";
import { FileActionsProvider } from "@/components/file-actions-context";
import { SessionHandleLabel } from "@/components/SessionHandleLabel";
import { useSandboxNotice } from "@/components/thread/useSandboxNotice";
import {
  SubagentTasksContext,
  type SubagentTasksContextValue,
} from "@/components/thread/subagent-tasks-context";
import type {
  SubagentComposerSlotProps,
  SubagentHandoffMessage,
} from "@/components/thread/SubagentTasks";
import { isWaitingSubagentTask, latestSubagentInputKey, resolveParentSession } from "@/lib/subagent-tasks";
import { ApiError } from "@/lib/api";
import type { SendAttachment } from "@/hooks/useNanobotStream";
import type { ComposerDraftStore, DraftQuote } from "@/lib/composer-draft";
import { SelectionToolbarContext } from "./selection-toolbar-context";
import { QuoteHighlights, revealQuote } from "./quote-ranges";
import { ThreadComposer } from "@/components/thread/ThreadComposer";
import { ShakeBox } from "@/components/ui/motion-primitives";
import { useGatewayOfflineState } from "@/hooks/useGatewayOfflineState";
import { ComposerUsagePopover, preloadContextInspector, type ComposerUsageControl } from "@/components/thread/ComposerUsagePopover";
import { toModelBadgeInfo } from "@/components/thread/model-preset";
import { ThreadHeader, ThreadHeaderActions } from "@/components/thread/ThreadHeader";
import { ThreadLoadingSkeleton } from "@/components/thread/ThreadLoadingSkeleton";
import { PersistentToast, ThreadToastViewport, ToastProvider, useToast } from "@/components/ui/toast";
import { modelFailureLine } from "@/lib/model-request-failure";
import type { ThreadViewportHandle } from "@/components/thread/ThreadViewport";
import { ThreadThemeScene } from "@/components/thread/ThreadThemeScene";
import { WelcomeThreadViewport } from "@/components/thread/WelcomeThreadViewport";
import { ExecSessionCommandsContext } from "@/components/thread/activity/exec-session-context";
import type { FilePreviewStore } from "@/hooks/useFilePreviewState";
import type { SearchMessageTarget } from "@/lib/history-search";
import { McpCatalogContext } from "@/hooks/useMcpPresetCatalog";
import type { StreamError } from "@/lib/nanobot-client";
import type {
  ChatSummary,
  SettingsPayload,
  SkillSummary,
  UIMessage,
  WorkspaceScopePayload,
  WorkspacesPayload,
} from "@/lib/types";
import type { ThreadMessageCache } from "@/lib/thread-message-cache";
import { providerDisplayLabel } from "@/lib/provider-brand";
import { lazyWithPreload } from "@/lib/lazy-with-preload";
import { cn } from "@/lib/utils";
import { useClient } from "@/providers/ClientProvider";
import { useThreadUsage } from "./useThreadUsage";
import { useThreadMentionCatalogs, useThreadSlashCommands } from "./useThreadCatalogs";
import { useThreadFileAvailability } from "./useThreadFiles";
import { useThreadPane, preloadThreadPreviewPane } from "./useThreadPane";
import { useThreadPaneLayout, usePromptNavigatorTrigger } from "./useThreadPaneLayout";
import { useThreadModel } from "./useThreadModel";
import { useThreadHistoryRefresh } from "./useThreadHistory";
import { useThreadDelivery, type FirstMessageOptions } from "./useThreadDelivery";
import { useThreadDraft } from "./useThreadDraft";
import { useThreadSession, useThreadQueueCompletions } from "./useThreadSession";
import { useThreadWorkspace } from "./useThreadWorkspace";
import { useThreadGoal, preloadGoalIsland } from "./useThreadGoal";
import { LazyThreadConversationViewport } from "./lazy-thread-viewport";

const SubagentTasksHost = lazyWithPreload(() =>
  import("@/components/thread/SubagentTasks").then(({ SubagentTasksHost: component }) => ({ default: component })),
);
const SubagentTaskDock = lazyWithPreload(() =>
  import("@/components/thread/SubagentTaskDock").then(({ SubagentTaskDock: component }) => ({ default: component })),
);
const SubagentDecisionCard = lazyWithPreload(() =>
  import("@/components/thread/SubagentDecisionCard").then(({ SubagentDecisionCard: component }) => ({ default: component })),
);
const SessionInfoPopover = lazyWithPreload(() =>
  import("@/components/thread/SessionInfoPopover").then(({ SessionInfoPopover: component }) => ({ default: component })),
);
const PromptNavigator = lazyWithPreload(() =>
  import("@/components/thread/PromptNavigator").then(({ PromptNavigator: component }) => ({ default: component })),
);
const RecoveryNotice = lazyWithPreload(() =>
  import("@/components/thread/RecoveryNotice").then(({ RecoveryNotice: component }) => ({ default: component })),
);
const StreamErrorNotice = lazyWithPreload(() =>
  import("@/components/thread/StreamErrorNotice").then(({ StreamErrorNotice: component }) => ({ default: component })),
);
const SandboxNotice = lazyWithPreload(() =>
  import("@/components/thread/SandboxNotice").then(({ SandboxNotice: component }) => ({ default: component })),
);

export function preloadThreadShellSubtrees(): Promise<unknown> {
  return Promise.all([
    LazyThreadConversationViewport.preload(),
    SubagentTasksHost.preload(),
    SubagentTaskDock.preload(),
    SubagentDecisionCard.preload(),
    SessionInfoPopover.preload(),
    PromptNavigator.preload(),
    RecoveryNotice.preload(),
    StreamErrorNotice.preload(),
    SandboxNotice.preload(),
    preloadContextInspector(),
    preloadGoalIsland(),
    preloadThreadPreviewPane(),
  ]);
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

const EMPTY_SESSIONS: ChatSummary[] = [];
const EMPTY_TEMPORARY_CHAT_IDS: readonly string[] = [];
const EMPTY_TITLE_OVERRIDES: Record<string, string> = {};
const EMPTY_SKILLS: SkillSummary[] = [];
const NOOP = () => {};

interface ThreadShellProps extends FirstMessageOptions {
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
  heroBelowComposer?: ReactNode;
  heroScrollToTopSignal?: number;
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
  heroBelowComposer,
  heroScrollToTopSignal,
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
  const previewSessionKey = channelSession ? null : session?.key ?? null;
  const mentionSessions = useMemo(
    () => sessions.filter((candidate) => candidate.key !== historyKey).map((candidate) => {
      const renamedTitle = titleOverrides[candidate.key]?.trim();
      return renamedTitle ? { ...candidate, title: renamedTitle } : candidate;
    }),
    [historyKey, sessions, titleOverrides],
  );
  const { client, ingressLimits, modelName, token, getToken, webuiCapabilities } = useClient();
  const { status: connectionStatus, disconnected: connectionOffline } = useGatewayOfflineState(client);
  const online = connectionStatus === "open";
  const {
    favoriteWorkspaceProject, resolveWorkspaceProject, loadWorkspaceProjects,
    browseWorkspaceDirectories, inspectAttachment,
  } = useThreadWorkspace(chatId, channelSession, workspaceScope);
  const { requestMentionCatalogs, cliApps, toolsCatalog, mcpPresets } = useThreadMentionCatalogs();
  const sandboxNotice = useSandboxNotice(client, chatId, webuiCapabilities.includes("webui.sandbox-settings.v1"));
  const pane = useThreadPane({ previewSessionKey, chatId, temporary, filePreviewStore, multiplePanes, headerActive });
  const {
    shellRef, setSidebarHost, contextSidebarHost, sidebarOpen,
    contextSidebarOpen, handleContextSidebarOpenChange, subagentDismissToken, handleSubagentSidebarOpenChange,
    previewOpen, fileActions, openFilePreview, handleOpenFilePreview, submittedViewportTurn, setSubmittedViewportTurn,
  } = pane;
  const { composerMount, inlineComposerHost, setComposerSurface, alignSidebar } = useThreadPaneLayout({
    composerPortalTarget, composerActive, multiplePanes, sidebarOpen, contextSidebarHost,
  });
  const [selectionToolbar, setSelectionToolbar] = useState<HTMLDivElement | null>(null);
  const [conversationElement, setConversationElement] = useState<HTMLDivElement | null>(null);
  const [subagentContext, setSubagentContext] = useState<SubagentTasksContextValue | null>(null);
  const [composerTyping, setComposerTyping] = useState(false);
  const [backgroundTurnPending, setBackgroundTurnPending] = useState(false);
  const backgroundTurnPendingRef = useRef(false);
  const viewportRef = useRef<ThreadViewportHandle | null>(null);
  const anchorMessageEdit = useCallback((messageId: string) => {
    viewportRef.current?.cancelAutoScroll();
    viewportRef.current?.jumpToUserPrompt(messageId);
  }, []);

  const waitingForSession = !!openingHistoryKey && !session;
  const thread = useThreadSession({
    chatId, historyKey, openingHistoryKey, waitingForSession, temporary, temporaryChatIds,
    messageCache, searchTarget, onTurnEnd, onForkChat, setSubmittedViewportTurn,
  });
  const { stream, turnActive, currentRunStartedAt, viewportTurnId, handleForkFromMessage } = thread;
  const { displayMessages, initialHistoryLoading, promptNavigation, sessionCommands, loadTraceDetails } = thread.history;
  const {
    messages,
    messagesKey,
    messagesReady,
    stopPending,
    retryStatus,
    goalState,
    recoveryState,
    continueRecovery,
    dismissRecovery,
    transcribeAudio,
    stop,
    history: {
      loading,
      error: historyError,
      loadingOlder,
      olderError,
      hasMoreBefore,
      userMessageOffset,
      activeTurnId: historyActiveTurnId,
      version: historyVersion,
      forkBoundaryMessageCount,
    },
    refreshHistory,
    loadOlder,
    streamError,
    dismissStreamError,
  } = stream;
  const showTemporaryChatControl =
    !hideHeader && !session && !loading && !!onTemporaryChatEnabledChange;
  const hasAppMentions = displayMessages.some((message) => message.cliApps?.length || message.mcpPresets?.length);
  useEffect(() => {
    if (hasAppMentions) requestMentionCatalogs();
  }, [hasAppMentions, requestMentionCatalogs]);
  const { composerContextUsage, composerRoundUsage, contextGraphSnapshots, hasHistory } = useThreadUsage(stream);
  const currentGoalState = session && messagesReady ? goalState : undefined;
  const recoveryNeedsDecision = !channelSession && (recoveryState?.status === "awaiting_user"
    || recoveryState?.status === "failed");
  const submittedViewportTurnId = submittedViewportTurn?.chatId === chatId
    ? submittedViewportTurn.turnId : null;
  const resolveFilePreviewAvailability = useThreadFileAvailability({ previewSessionKey, chatId, temporary }, displayMessages.length);

  const draft = useThreadDraft({ session, temporaryChatEnabled, draftStore }, thread.delivery, t);
  const {
    activeDraftStore, draftKey, persistDraft, quotedContext, setQuotedContext, quotedUnits,
    handleQuoteSelection, composerFocusSignal, showThreadToastRef, restoreRevision,
  } = draft;
  const model = useThreadModel({
    session, temporary, settingsSnapshot, settingsLoading, onInspectImagePreset, onOpenModelSettings,
  }, stream, t);
  const {
    settings, configuredPresetNames, fallbackNotice, imageRequestError, imageInputBlocked, inspectImagePreset, modelControls,
  } = model;
  const failureLine = streamError?.kind === "model_request_failed" && modelFailureLine(streamError.errorKind, i18n);
  const queueCompletedTurnIds = useThreadQueueCompletions(chatId, stream.history);
  useThreadHistoryRefresh(chatId, historyKey, turnActive, stream);

  const {
    booting, openingMessage, landingChatId, pendingFirstTargetChatId,
    handleWelcomeSend, cancelOpeningMessage, handleThreadSend,
  } = useThreadDelivery({
    channelSession, workspaceScope, notify, t,
    onCreateChat, pendingFirstMessage, onPendingFirstMessageConsumed,
  }, thread.delivery, draft.delivery, model.delivery);
  const lastHeroResetRef = useRef(heroScrollToTopSignal);
  useEffect(() => {
    if (lastHeroResetRef.current === heroScrollToTopSignal) return;
    lastHeroResetRef.current = heroScrollToTopSignal;
    if (!session && booting) cancelOpeningMessage();
  }, [booting, cancelOpeningMessage, heroScrollToTopSignal, session]);
  const availableSlashCommands = useThreadSlashCommands(temporary, channelSession);

  const opening = !session && !openingHistoryKey && openingMessage?.draftKey === draftKey;
  const landingChat = !!chatId && chatId === landingChatId;
  const firstPrompt = opening || landingChat ? openingMessage?.prompt : undefined;
  const viewportMessages = useMemo(() => firstPrompt ? [firstPrompt] : displayMessages, [firstPrompt, displayMessages]);
  const initialHistoryFailed = Boolean((session || openingHistoryKey) && historyError && viewportMessages.length === 0 && !initialHistoryLoading);
  // During a navigation snapshot the stream can still contain the previous topic's messages.
  const showHeroComposer = !session && !openingHistoryKey
    ? !firstPrompt
    : viewportMessages.length === 0 && !initialHistoryLoading && !initialHistoryFailed;
  const composerVariant = showHeroComposer ? emptyComposerVariant : "thread";
  const projectLocked = !session ? booting : session.projectLocked !== false
    || pendingFirstTargetChatId === chatId || pendingFirstMessage?.chatId === chatId
    || (messagesReady && messages.some(row => row.role === "user" && row.deliveryStatus !== "failed"));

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
  const { goalElement, footerGoalElement } = useThreadGoal(chatId, historyKey, currentGoalState, online, t);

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

  const subagentsEnabled = !temporary && !!session?.key.startsWith("websocket:") && webuiCapabilities.includes("webui.subagents.v1");
  const asyncJobsEnabled = subagentsEnabled && !channelSession && webuiCapabilities.includes("webui.subagents.async-jobs.v1");
  const hasSubagentDockTasks = subagentsEnabled && Boolean(subagentContext?.available && subagentContext.tasks.length > 0);
  const hasWaitingSubagentTasks = subagentsEnabled && Boolean(subagentContext?.available && subagentContext.tasks.some(isWaitingSubagentTask));
  const activeRunTurnId = session && turnActive && chatId
    ? client.getRunTurnId(chatId) ?? historyActiveTurnId
    : null;

  useEffect(() => {
    setComposerTyping(false);
    setBackgroundTurnPending(false);
    backgroundTurnPendingRef.current = false;
  }, [session?.key]);

  const handleSpawnBackground = useCallback(async (
    content: string,
    images?: SendAttachment[],
  ): Promise<boolean> => {
    if (!asyncJobsEnabled || !session) return false;
    const media = images?.map((attachment) => attachment.media);
    try {
      const task = await client.spawnSubagentTask(session.key, {
        content,
        ...(media?.length ? { media } : {}),
        model_preset: modelControls.modelPreset,
      });
      subagentContext?.observe(task);
      return true;
    } catch (reason) {
      showThreadToastRef.current?.({
        tone: "error",
        message: t("thread.composer.spawnBackgroundFailed"),
        detail: reason instanceof Error ? reason.message : undefined,
      });
      return false;
    }
  }, [asyncJobsEnabled, client, modelControls.modelPreset, session, showThreadToastRef, subagentContext, t]);

  const handleBackgroundTurn = useCallback(async (): Promise<boolean> => {
    if (!asyncJobsEnabled || !session || !turnActive || backgroundTurnPendingRef.current) return false;
    backgroundTurnPendingRef.current = true;
    setBackgroundTurnPending(true);
    try {
      const task = await client.backgroundActiveTurn(session.key, activeRunTurnId);
      subagentContext?.observe(task);
      return true;
    } catch (reason) {
      if (reason instanceof ApiError && reason.status === 409) {
        showThreadToastRef.current?.({
          tone: "info",
          message: t("thread.composer.backgroundTurnAlreadyFinished"),
          dedupeKey: `background-turn-409:${session.key}`,
        });
      } else {
        showThreadToastRef.current?.({
          tone: "error",
          message: t("thread.composer.backgroundTurnFailed"),
          detail: reason instanceof Error ? reason.message : undefined,
        });
      }
      return false;
    } finally {
      backgroundTurnPendingRef.current = false;
      setBackgroundTurnPending(false);
    }
  }, [activeRunTurnId, asyncJobsEnabled, client, session, showThreadToastRef, subagentContext, t, turnActive]);

  // Assigning the first chat ID transfers the same draft. Every other switch needs a clean form.
  const [form, setForm] = useState({ draftKey, id: 0 });
  if (form.draftKey !== draftKey) {
    const assigned = landingChat && openingMessage?.draftKey === form.draftKey;
    setForm({ draftKey, id: assigned ? form.id : form.id + 1 });
  }
  const composer = (renderContextUsage: ComposerUsageControl | undefined) => (
    <ShakeBox
      trigger={restoreRevision}
      className={composerVariant === "hero" ? "thread-composer-stack is-hero" : "thread-composer-stack"}
    >
      {hasWaitingSubagentTasks ? (
        <Suspense fallback={null}>
          <SubagentDecisionCard />
        </Suspense>
      ) : null}
      {hasSubagentDockTasks ? (
        <Suspense fallback={null}>
          <SubagentTaskDock inputKey={subagentInputKey} />
        </Suspense>
      ) : null}
      <ThreadComposer
        key={`${form.id}:${restoreRevision}`}
        draftKey={draftKey}
        draftStore={activeDraftStore}
        persistDraft={persistDraft}
        onSend={session ? handleThreadSend : handleWelcomeSend}
        onSpawnBackground={asyncJobsEnabled ? handleSpawnBackground : undefined}
        onBackgroundTurn={asyncJobsEnabled ? handleBackgroundTurn : undefined}
        backgroundTurnPending={backgroundTurnPending}
        onActiveTypingChange={setComposerTyping}
        autoFocus={!searchTarget && composerActive && (!session || !openingHistoryKey)}
        onNavigationFocus={onNavigationFocus}
        imageInputBlocked={imageInputBlocked}
        onInspectImagePreset={inspectImagePreset}
        disabled={session ? !chatId || !!pendingWorkspaceScope || temporaryReadOnly : booting}
        onCancelSend={(opening || (booting && !session && !openingHistoryKey)) ? cancelOpeningMessage : undefined}
        placeholder={temporaryReadOnly ? t("temporaryChat.disconnectedPlaceholder") : undefined}
        inputAriaLabel={composerInputAriaLabel}
        targetPaneControl={composerTargetControl}
        isStreaming={turnActive}
        {...modelControls}
        renderContextUsage={renderContextUsage}
        variant={session || openingHistoryKey || firstPrompt ? composerVariant : "hero"}
        withOverview={Boolean(heroBelowComposer && showHeroComposer)}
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
    <Suspense fallback={null}>
      <SessionInfoPopover client={client} sessionKey={historyKey} token={token} />
    </Suspense>
  ) : undefined;
  const showPromptNavigatorTrigger = usePromptNavigatorTrigger(conversationElement);
  const promptNavigatorAction = session && historyKey ? (
    <Suspense fallback={null}>
      <PromptNavigator
        hideTrigger={!showPromptNavigatorTrigger}
        shortcutEnabled={composerActive}
        messages={displayMessages}
        chatId={session.chatId}
        getToken={getToken}
        prompts={promptNavigation.prompts}
        onJumpToPrompt={(promptId) => viewportRef.current?.jumpToUserPrompt(promptId)}
        onJumpToMessage={promptNavigation.openSearch}
      />
    </Suspense>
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

  const paneParentProvenance = useMemo(() => {
    const resolved = resolveParentSession(
      session,
      session?.parentSessionKey ? sessions.find((item) => item.key === session.parentSessionKey) : null,
    );
    return resolved ? { ...resolved, navigable: resolved.navigable && Boolean(onSelectSession) } : null;
  }, [onSelectSession, session, sessions]);

  const waitingForHistory = initialHistoryLoading && viewportMessages.length === 0;
  const [coldStart, setColdStart] = useState(waitingForHistory);
  if (coldStart && !waitingForHistory) setColdStart(false);
  useEffect(() => {
    if (coldStart) void LazyThreadConversationViewport.preload().catch(() => {});
  }, [coldStart]);
  const useWelcomeViewport = coldStart || (!session && !openingHistoryKey && showHeroComposer);

  const toastViewport = (
    <ThreadToastViewport>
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
        <Suspense fallback={null}>
          <RecoveryNotice key={chatId} state={recoveryState} onContinue={continueRecovery} onDismiss={dismissRecovery}
            onOpenSettings={onOpenModelSettings} onInspectImagePreset={inspectImagePreset} imageInputBlocked={imageInputBlocked}
            providerLabel={recoveryState.failure_provider
              ? providerDisplayLabel(settings?.providers ?? [], recoveryState.failure_provider)
              : undefined} />
        </Suspense>
      ) : failureLine ? (
        <PersistentToast tone="error" message={failureLine} secondaryAction={{ label: t("recovery.dismiss"), run: dismissStreamError }} />
      ) : null)}
      {streamError && !failureLine && !imageRequestError && !hasInlineDeliveryError(messages, streamError) ? (
        <Suspense fallback={null}>
          <StreamErrorNotice
            error={streamError}
            onDismiss={dismissStreamError}
            onOpenSettings={onOpenModelSettings}
          />
        </Suspense>
      ) : null}
      {fallbackNotice}
      {sandboxNotice.issue && onOpenSandboxSettings && !streamError && !recoveryNeedsDecision ? (
        <Suspense fallback={null}>
          <SandboxNotice issue={sandboxNotice.issue} onDismiss={sandboxNotice.dismiss}
            backend={settingsSnapshot?.advanced.exec_sandbox_status?.supported_backend}
            onOpenSettings={() => onOpenSandboxSettings(
              sandboxNotice.issue === "missing" || sandboxNotice.issue === "path" ? "sandbox-launcher" : "sandbox",
            )} />
        </Suspense>
      ) : null}
    </ThreadToastViewport>
  );

  const welcomeViewport = (
    <WelcomeThreadViewport
      toastViewport={toastViewport}
      emptyState={viewportMessages.length ? <ThreadLoadingSkeleton /> : emptyState}
      composer={inlineComposerHost}
      belowComposer={showHeroComposer && !session && !openingHistoryKey ? heroBelowComposer : undefined}
      initialLoading={!showHeroComposer}
      onComposerLayoutChange={alignSidebar}
    />
  );

  const reading = !showHeroComposer || !inlineComposerHost;
  return (
    <SubagentTasksContext.Provider value={subagentsEnabled ? subagentContext : null}>
    <section ref={setSidebarHost} data-preview-open={sidebarOpen || undefined} data-temporary-readonly={temporaryReadOnly || undefined}
      data-thread-art={multiplePanes ? undefined : reading ? "reading" : "hero"}
      className="thread-preview-layout relative flex min-h-0 flex-1 overflow-hidden">
      {!multiplePanes && <ThreadThemeScene reading={reading} />}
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
          <ExecSessionCommandsContext.Provider value={sessionCommands}>
          <LinkPreviewProvider token={webuiCapabilities.includes("webui.link-preview.v1") ? token : undefined}>
          <SelectionToolbarContext.Provider value={selectionToolbar}>
          {useWelcomeViewport ? welcomeViewport : (
            <Suspense fallback={welcomeViewport}>
              <LazyThreadConversationViewport
                ref={viewportRef}
                editingChatId={chatId}
                editingBusy={turnActive}
                editingHistoryVersion={historyVersion}
                editingLastMessage={displayMessages.at(-1)}
                editingRefreshHistory={refreshHistory}
                editingOnBegin={anchorMessageEdit}
                editingEnabled={!!chatId && !temporary && messagesReady && historyKey === `websocket:${chatId}`}
                toastViewport={toastViewport}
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
            </Suspense>
          )}
          </SelectionToolbarContext.Provider>
          </LinkPreviewProvider>
          </ExecSessionCommandsContext.Provider>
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
        hasHistory={hasHistory}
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
      {pane.previewPane}
    </section>
    {subagentsEnabled ? (
      <Suspense fallback={null}>
        <SubagentTasksHost
          client={client}
          token={token}
          sessionKey={session?.key ?? null}
          historyEnabled={webuiCapabilities.includes("webui.subagents.history.v1")}
          windowReady={messagesReady && (!initialHistoryLoading || displayMessages.length > 0)}
          active={composerActive}
          composerTyping={composerTyping}
          sidebarHost={contextSidebarHost}
          forceDrawer={multiplePanes}
          dismissToken={subagentDismissToken}
          cliApps={cliApps}
          mcpPresets={mcpPresets}
          onOpenFilePreview={previewSessionKey ? openFilePreview : undefined}
          onDetailOpenChange={handleSubagentSidebarOpenChange}
          onOpenPromotedChat={!temporary ? onOpenSubagentChat : undefined}
          renderComposer={!temporary ? renderSubagentComposer : undefined}
          enabled={subagentsEnabled}
          onContextChange={setSubagentContext}
        />
      </Suspense>
    ) : null}
    </SubagentTasksContext.Provider>
  );
}
