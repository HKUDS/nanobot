import { createElement, Suspense, useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { ComponentProps, ComponentType, ReactNode } from "react";
import { createPortal } from "react-dom";
import { useTranslation } from "react-i18next";

import { FilePreviewAvailabilityProvider } from "@/components/FilePreviewAvailabilityContext";
import { LinkPreviewProvider } from "@/components/link-preview-context";
import { FileActionsProvider } from "@/components/file-actions-context";
import { SessionHandleLabel } from "@/components/SessionHandleLabel";
import { useSandboxNotice } from "@/components/thread/useSandboxNotice";
import { SubagentTasksContext, type SubagentTasksContextValue } from "./subagent-tasks-context";
import type { OpenSubagentChat, SubagentComposerSlotProps } from "./SubagentTasks";
import { latestSubagentInputKey, resolveParentSession } from "@/lib/subagent-tasks";
import type { DraftQuote } from "@/lib/composer-draft";
import { SelectionToolbarContext } from "./selection-toolbar-context";
import { TextHighlights, revealQuote } from "./quote-ranges";
import { ThreadComposer } from "@/components/thread/ThreadComposer";
import { WorkspaceCommands } from "@/hooks/useWorkspaceCommand";
import { ShakeBox } from "@/components/ui/motion-primitives";
import { useGatewayOfflineState } from "@/hooks/useGatewayOfflineState";
import { ComposerUsagePopover, preloadContextInspector, type ComposerUsageControl } from "@/components/thread/ComposerUsagePopover";
import { ThreadHeader, ThreadHeaderActions } from "@/components/thread/ThreadHeader";
import { ThreadLoadingSkeleton } from "@/components/thread/ThreadLoadingSkeleton";
import { PersistentToast, ThreadToastViewport, ToastProvider, useToast } from "@/components/ui/toast";
import { modelFailureLine } from "@/lib/model-request-failure";
import type { ThreadViewportHandle } from "@/components/thread/ThreadViewport";
import { ThreadThemeScene } from "@/components/thread/ThreadThemeScene";
import { WelcomeThreadViewport } from "@/components/thread/WelcomeThreadViewport";
import { ExecSessionCommandsContext } from "@/components/thread/activity/exec-session-context";
import { McpCatalogContext } from "@/hooks/useMcpPresetCatalog";
import type { ChatSummary, SkillSummary, WorkspaceScopePayload } from "@/lib/types";
import { providerDisplayLabel } from "@/lib/provider-brand";
import { lazyWithPreload } from "@/lib/lazy-with-preload";
import { cn } from "@/lib/utils";
import { useClient } from "@/providers/ClientProvider";
import { useThreadUsage } from "./useThreadUsage";
import { useThreadMentionCatalogs, useThreadSlashCommands } from "./useThreadCatalogs";
import { useThreadFileAvailability } from "./useThreadFiles";
import { useThreadPane, preloadThreadPreviewPane, type ThreadPaneOptions } from "./useThreadPane";
import { usePromptNavigatorTrigger } from "./useThreadPaneLayout";
import { paneTarget } from "@/application/pane/view";
import { usePaneView } from "./usePaneView";
import { useThreadModel, type ThreadModelOptions } from "./useThreadModel";
import { useThreadHistoryRefresh } from "./useThreadHistory";
import { useThreadDelivery, type FirstMessageOptions } from "./useThreadDelivery";
import { useThreadDraft, type ThreadDraftOptions } from "./useThreadDraft";
import { useThreadSession, useThreadQueueCompletions } from "./useThreadSession";
import { useThreadWorkspace } from "./useThreadWorkspace";
import { useThreadGoal, preloadGoalIsland } from "./useThreadGoal";
import { LazyThreadConversationViewport } from "./lazy-thread-viewport";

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
  const surfaces = [LazyThreadConversationViewport, SubagentTasksHost, SubagentTaskDock, SessionInfoPopover,
    PromptNavigator, RecoveryNotice, StreamErrorNotice, SandboxNotice];
  return Promise.all([
    ...surfaces.map(surface => surface.preload()), preloadContextInspector(), preloadGoalIsland(), preloadThreadPreviewPane(),
  ]);
}

const EMPTY_SESSIONS: ChatSummary[] = [];
const EMPTY_TEMPORARY_CHAT_IDS: readonly string[] = [];
const EMPTY_TITLE_OVERRIDES: Record<string, string> = {};
const EMPTY_SKILLS: SkillSummary[] = [];
const NOOP = () => {};

type SessionOptions = Omit<Parameters<typeof useThreadSession>[1], "turns" | "temporaryChatIds">;
type HeaderOptions = Pick<ComponentProps<typeof ThreadHeader>,
  "title" | "onToggleSidebar" | "hideSidebarToggleForHostChrome" | "hideSidebarToggle" | "hideThemeButton" | "onTemporaryChatEnabledChange"
>;
type WorkspaceOptions = Pick<ComponentProps<typeof ThreadComposer>,
  "workspaceScope" | "workspaceDefaultScope" | "workspaceControls" | "workspaceScopeDisabled" | "workspaceError" | "onWorkspaceScopeChange"
>;

interface ThreadShellProps extends FirstMessageOptions, SessionOptions, ThreadPaneOptions, ThreadModelOptions, ThreadDraftOptions, WorkspaceOptions, HeaderOptions {
  openingHistoryKey?: string | null;
  sessions?: readonly ChatSummary[];
  titleOverrides?: Record<string, string>;
  temporaryReadOnly?: boolean;
  temporaryChatIds?: readonly string[];
  theme?: "light" | "dark";
  onToggleTheme?: () => void;
  hideHeaderTitle?: boolean;
  hideHeader?: boolean;
  headerActions?: ReactNode;
  headerPortalTarget?: HTMLElement | null;
  paneActionsPortalTarget?: HTMLElement | null;
  actionsPortalTarget?: HTMLElement | null;
  goalPortalTarget?: HTMLElement | null;
  composerTargetControl?: ReactNode;
  navigationFrame?: HTMLElement | null;
  commandScope?: React.ContextType<typeof WorkspaceCommands>;
  onNavigationFocus?: () => void;
  composerInputAriaLabel?: string;
  emptyComposerVariant?: "hero" | "thread";
  heroBelowComposer?: ReactNode;
  heroScrollToTopSignal?: number;
  pendingWorkspaceScope?: WorkspaceScopePayload;
  onOpenSandboxSettings?: (target: "sandbox" | "sandbox-launcher") => void;
  onOpenSubagentChat?: OpenSubagentChat;
  onSelectSession?: (sessionKey: string) => void;
  skills?: SkillSummary[];
}

export function ThreadShell(props: ThreadShellProps) {
  const notify = useToast();
  return <ToastProvider scopeKey={props.session?.key ?? props.openingHistoryKey ?? null}><ThreadShellContent {...props} notify={notify} /></ToastProvider>;
}

function ThreadShellContent(props: ThreadShellProps & { notify: ReturnType<typeof useToast> }) {
  const { t, i18n } = useTranslation();
  const {
    session, title, sessions = EMPTY_SESSIONS, titleOverrides = EMPTY_TITLE_OVERRIDES, searchTarget,
    temporaryChatEnabled = false, temporaryReadOnly = false, pendingWorkspaceScope, workspaceScope = null,
    settingsSnapshot, skills = EMPTY_SKILLS, heroBelowComposer, heroScrollToTopSignal, onOpenSandboxSettings,
    onOpenModelSettings, onSelectSession, hideHeader, headerPortalTarget, actionsPortalTarget, goalPortalTarget,
  } = props;
  const target = paneTarget(session, props.openingHistoryKey ?? null, props.temporary ?? false);
  const { chatId, historyKey, channelSession, temporary, previewSessionKey, waitingForSession, welcome } = target;
  const mentionSessions = useMemo(
    () => sessions.filter((candidate) => candidate.key !== historyKey).map((candidate) => {
      const renamedTitle = titleOverrides[candidate.key]?.trim();
      return renamedTitle ? { ...candidate, title: renamedTitle } : candidate;
    }),
    [historyKey, sessions, titleOverrides],
  );
  const { client, ingressLimits, token, getToken, webuiCapabilities } = useClient();
  const { status: connectionStatus, disconnected: connectionOffline } = useGatewayOfflineState(client);
  const online = connectionStatus === "open";
  const workspace = useThreadWorkspace(chatId, channelSession, workspaceScope);
  const { inspectAttachment } = workspace;
  const { requestMentionCatalogs, cliApps, toolsCatalog, mcpPresets } = useThreadMentionCatalogs();
  const sandboxNotice = useSandboxNotice(client, chatId, webuiCapabilities.includes("webui.sandbox-settings.v1"));
  const pane = useThreadPane(target, props);
  const { shellRef, multiplePanes, composerActive, headerActive } = pane;
  const { composerMount, inlineComposerHost, setComposerSurface, alignSidebar } = pane.layout;
  const [selectionToolbar, setSelectionToolbar] = useState<HTMLDivElement | null>(null);
  const [conversationElement, setConversationElement] = useState<HTMLDivElement | null>(null);
  const [subagentContext, setSubagentContext] = useState<SubagentTasksContextValue | null>(null);
  const viewportRef = useRef<ThreadViewportHandle | null>(null);
  const anchorMessageEdit = useCallback((messageId: string) => {
    viewportRef.current?.cancelAutoScroll();
    viewportRef.current?.jumpToUserPrompt(messageId);
  }, []);

  const thread = useThreadSession(target, {
    turns: pane.turns, temporaryChatIds: props.temporaryChatIds ?? EMPTY_TEMPORARY_CHAT_IDS,
    temporaryReadOnly, messageCache: props.messageCache, searchTarget, onTurnEnd: props.onTurnEnd, onForkChat: props.onForkChat,
  });
  const { stream, turnActive } = thread;
  const { displayMessages, initialHistoryLoading, promptNavigation, sessionCommands } = thread.history;
  const { messages, messagesReady, history, refreshHistory, recoveryState, streamError, dismissStreamError } = stream;
  const hasAppMentions = useMemo(() => displayMessages.some(message => message.cliApps?.length || message.mcpPresets?.length), [displayMessages]);
  useEffect(() => {
    if (hasAppMentions) requestMentionCatalogs();
  }, [hasAppMentions, requestMentionCatalogs]);
  const { composerContextUsage, composerRoundUsage, contextGraphSnapshots, hasHistory } = useThreadUsage(stream);
  const currentGoalState = session && messagesReady ? stream.goalState : undefined;
  const recoveryNeedsDecision = !channelSession && (recoveryState?.status === "awaiting_user"
    || recoveryState?.status === "failed");
  const resolveFilePreviewAvailability = useThreadFileAvailability(target, displayMessages.length);

  const draft = useThreadDraft(props, thread.delivery, t);
  const { activeDraftStore, draftKey, quotedContext, restoreRevision, showThreadToastRef } = draft;
  const model = useThreadModel(props, stream, t);
  const { subagentModel, modelControls } = model;
  const failureLine = streamError?.kind === "model_request_failed" && modelFailureLine(streamError.errorKind, i18n);
  const queueCompletedTurnIds = useThreadQueueCompletions(chatId, stream.history);
  useThreadHistoryRefresh(chatId, historyKey, turnActive, stream);

  const { onCreateChat, pendingFirstMessage, onPendingFirstMessageConsumed, notify } = props;
  const delivery = useThreadDelivery({
    channelSession, workspaceScope, notify, t, onCreateChat, pendingFirstMessage, onPendingFirstMessageConsumed,
  }, thread.delivery, draft.delivery, model.delivery);
  const { booting, openingMessage, cancelOpeningMessage } = delivery;
  const lastHeroResetRef = useRef(heroScrollToTopSignal);
  useEffect(() => {
    if (lastHeroResetRef.current === heroScrollToTopSignal) return;
    lastHeroResetRef.current = heroScrollToTopSignal;
    if (!session && booting) cancelOpeningMessage();
  }, [booting, cancelOpeningMessage, heroScrollToTopSignal, session]);
  const availableSlashCommands = useThreadSlashCommands(temporary, channelSession);

  const {
    identity, opening, conversation, editing, firstPrompt, viewportMessages, initialHistoryFailed, showHeroComposer, welcomeViewport: showWelcomeViewport,
  } = usePaneView(target, draftKey, delivery, thread);
  const composerVariant = showHeroComposer ? props.emptyComposerVariant ?? "hero" : "thread";
  const projectLocked = !session ? booting : session.projectLocked !== false
    || delivery.pendingFirstTargetChatId === chatId || pendingFirstMessage?.chatId === chatId
    || (messagesReady && messages.some(row => row.role === "user" && row.deliveryStatus !== "failed"));

  const handleRevealQuote = useCallback((item: DraftQuote) => {
    viewportRef.current?.cancelAutoScroll();
    if (!shellRef.current || !revealQuote(shellRef.current, item)) {
      showThreadToastRef.current?.({ tone: "info", message: t("message.quoteUnavailable") });
    }
  }, [t]);
  const { goalElement, footerGoalElement } = useThreadGoal(chatId, historyKey, currentGoalState, online, t);

  const composerScope = session ? pendingWorkspaceScope ?? workspaceScope : workspaceScope;
  const { workspaceDefaultScope = null, workspaceControls = null } = props;
  const { transcribeAudio } = stream;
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
  const renderSubagentComposer = useCallback(({ task, ...slot }: SubagentComposerSlotProps) => (
    <ThreadComposer key={task.session_key} draftKey={`subagent:${task.session_key}`}
      {...composerEnvironment} {...subagentModel(task.model_preset)} {...slot}
      variant="thread" narrow autoFocus={false} isStreaming={false} workspaceScopeDisabled workspaceProjectLocked />
  ), [composerEnvironment, subagentModel]);

  const subagentsEnabled = !temporary && !!session?.key.startsWith("websocket:") && webuiCapabilities.includes("webui.subagents.v1");
  const subagents = subagentsEnabled ? subagentContext : null;
  const hasSubagentDockTasks = Boolean(subagents?.available && subagents.tasks.length);
  const subagentInputKey = useMemo(() => hasSubagentDockTasks ? latestSubagentInputKey(displayMessages) : null,
    [hasSubagentDockTasks, displayMessages]);
  const composer = (renderContextUsage: ComposerUsageControl | undefined) => (
    <ShakeBox trigger={restoreRevision} className={cn("thread-composer-stack", composerVariant === "hero" && "is-hero")}>
      {hasSubagentDockTasks && <SubagentTaskDock inputKey={subagentInputKey} />}
      <ThreadComposer
        key={`${identity.form}:${restoreRevision}`}
        {...composerEnvironment}
        draftKey={draftKey}
        persistDraft={draft.persistDraft}
        onSend={session ? delivery.handleThreadSend : delivery.handleWelcomeSend}
        autoFocus={!searchTarget && composerActive && (!session || !props.openingHistoryKey)}
        onNavigationFocus={props.onNavigationFocus}
        disabled={session ? !chatId || !!pendingWorkspaceScope || temporaryReadOnly : booting}
        onCancelSend={welcome && booting ? cancelOpeningMessage : undefined}
        placeholder={temporaryReadOnly ? t("temporaryChat.disconnectedPlaceholder") : undefined}
        inputAriaLabel={props.composerInputAriaLabel}
        targetPaneControl={props.composerTargetControl}
        isStreaming={turnActive}
        {...modelControls}
        renderContextUsage={renderContextUsage}
        variant={welcome && !firstPrompt ? "hero" : composerVariant}
        withOverview={Boolean(heroBelowComposer && showHeroComposer)}
        surfaceRef={setComposerSurface}
        goalState={currentGoalState}
        footerGoal={footerGoalElement}
        selectionToolbarRef={setSelectionToolbar}
        onFavoriteWorkspaceProject={workspace.favoriteWorkspaceProject}
        onResolveWorkspaceProject={workspace.resolveWorkspaceProject}
        onLoadWorkspaceProjects={workspace.loadWorkspaceProjects}
        onBrowseWorkspaceDirectories={workspace.browseWorkspaceDirectories}
        workspacePickerLayoutAnchor={conversationElement}
        blockSendWhileOffline={!session}
        workspaceScopeDisabled={props.workspaceScopeDisabled || channelSession}
        workspaceProjectLocked={multiplePanes || projectLocked}
        workspaceError={props.workspaceError ?? null}
        onWorkspaceScopeChange={channelSession ? undefined : props.onWorkspaceScopeChange}
        quotedContext={quotedContext}
        onQuotedContextChange={draft.setQuotedContext}
        onRevealQuote={handleRevealQuote}
        {...session && {
          activeTurnId: thread.composerTurnId,
          completedTurnIds: messagesReady && !recoveryNeedsDecision
            && chatId && !client.hasUnsettledRun(chatId) ? queueCompletedTurnIds : undefined,
          onStop: stream.stop,
          stopPending: stream.stopPending,
          stopHint: channelSession ? t("thread.composer.stopSharedTurn") : undefined,
          pendingQueueKey: temporary ? null : chatId,
          temporaryQueueChatId: temporary ? chatId ?? undefined : undefined,
          focusRequest: draft.composerFocusSignal,
        }}
      />
    </ShakeBox>
  );

  const showTemporary = temporary || temporaryChatEnabled;
  const emptyState = opening && openingMessage?.options?.createLocalTrigger ? (
    <span role="status" className="text-xs text-muted-foreground">{t("thread.composer.placeholderOpening")}</span>
  ) : initialHistoryLoading ? <ThreadLoadingSkeleton /> : <>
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
  const hasPaneHeaderHost = multiplePanes && props.paneActionsPortalTarget !== undefined;
  const paneLocalActions = {
    sessionInfoAction: session && historyKey && !channelSession
      ? <SessionInfoPopover client={client} sessionKey={historyKey} token={token} /> : undefined,
    promptNavigatorAction: session && historyKey ? (
      <PromptNavigator hideTrigger={!showPromptNavigatorTrigger} shortcutEnabled={composerActive}
        messages={displayMessages} chatId={session.chatId} getToken={getToken} prompts={promptNavigation.prompts}
        messageCache={thread.messageCache} historyKey={historyKey} conversationElement={conversationElement}
        onJumpToPrompt={jumpToPrompt} onJumpToMessage={promptNavigation.openSearch} />
    ) : undefined,
  };
  const sharedHeaderActions = {
    actions: props.headerActions, temporaryChatEnabled,
    temporaryChatDisabled: booting || turnActive,
    onTemporaryChatEnabledChange: minimal ? props.onTemporaryChatEnabledChange : undefined,
  };
  const headerActions = hasPaneHeaderHost
    ? sharedHeaderActions
    : { ...paneLocalActions, ...sharedHeaderActions };
  const inlineActions = actionsPortalTarget === undefined;
  const threadHeader = !hideHeader && (inlineActions || (goalElement && goalPortalTarget === undefined)) ? (
    <ThreadHeader
      {...inlineActions && headerActions}
      className={pane.previewOpen ? "h-10" : undefined}
      title={title}
      minimal={minimal}
      goal={goalElement}
      onToggleSidebar={props.onToggleSidebar}
      theme={props.theme ?? "light"}
      onToggleTheme={props.onToggleTheme ?? NOOP}
      hideSidebarToggleForHostChrome={props.hideSidebarToggleForHostChrome}
      hideSidebarToggle={props.hideSidebarToggle}
      hideThemeButton={props.hideThemeButton}
      hideTitle={props.hideHeaderTitle}
    />
  ) : null;

  const handle = session?.handle;
  const parent = useMemo(() => session?.parentSessionKey
    ? resolveParentSession(session, sessions.find(item => item.key === session.parentSessionKey)) : null, [session, sessions]);
  const visitParent = parent?.navigable && onSelectSession ? () => onSelectSession(parent.key) : undefined;
  const headerSlot = (host: HTMLElement | null | undefined, content: ReactNode) =>
    host && headerActive && !hideHeader && content ? createPortal(content, host) : null;

  const errorNotice = !failureLine && !model.imageRequestError && streamError;
  const inlineError = errorNotice && errorNotice.turnId && messages.some(row => row.role === "user" && row.turnId === errorNotice.turnId
    && row.deliveryStatus === "failed" && row.deliveryErrorKind === errorNotice.kind);
  const retry = (run: () => void) => ({ label: t("common.retry"), run });
  const dismiss = (run: () => void) => ({ label: t("recovery.dismiss"), run });
  const toastViewport = (
    <ThreadToastViewport>
      {opening && connectionOffline && (
        <PersistentToast tone="info" message={t("thread.composer.waitingForConnection")} />
      )}
      {initialHistoryFailed && (
        <PersistentToast tone="error" message={t("thread.history.loadFailed")} detail={history.error ?? undefined} action={retry(refreshHistory)} />
      )}
      {promptNavigation.operation === "search" && promptNavigation.error && (
        <PersistentToast tone="error" message={promptNavigation.error}
          action={promptNavigation.searchRetryable ? retry(promptNavigation.retry) : undefined}
          secondaryAction={dismiss(promptNavigation.cancel)} />
      )}
      {session && messagesReady && (recoveryNeedsDecision && recoveryState ? (
        <RecoveryNotice key={chatId} state={recoveryState} onContinue={stream.continueRecovery} onDismiss={stream.dismissRecovery}
          onOpenSettings={onOpenModelSettings} onInspectImagePreset={model.inspectImagePreset} imageInputBlocked={model.imageInputBlocked}
          providerLabel={recoveryState.failure_provider
            ? providerDisplayLabel(model.settings?.providers ?? [], recoveryState.failure_provider)
            : undefined} />
      ) : failureLine ? (
        <PersistentToast tone="error" message={failureLine} secondaryAction={dismiss(dismissStreamError)} />
      ) : null)}
      {errorNotice && !inlineError && <StreamErrorNotice error={errorNotice} onDismiss={dismissStreamError} onOpenSettings={onOpenModelSettings} />}
      {model.fallbackNotice}
      {sandboxNotice.issue && onOpenSandboxSettings && !streamError && !recoveryNeedsDecision ? (
        <SandboxNotice issue={sandboxNotice.issue} onDismiss={sandboxNotice.dismiss}
          backend={settingsSnapshot?.advanced.exec_sandbox_status?.supported_backend}
          onOpenSettings={() => onOpenSandboxSettings(
            sandboxNotice.issue === "missing" || sandboxNotice.issue === "path" ? "sandbox-launcher" : "sandbox",
          )} />
      ) : null}
    </ThreadToastViewport>
  );

  const viewport = { toastViewport, composer: inlineComposerHost, onComposerLayoutChange: alignSidebar };
  const welcomeViewport = (
    <WelcomeThreadViewport
      {...viewport}
      emptyState={viewportMessages.length ? <ThreadLoadingSkeleton /> : emptyState}
      belowComposer={showHeroComposer && welcome ? heroBelowComposer : undefined}
      initialLoading={!showHeroComposer}
    />
  );

  const reading = !showHeroComposer || !inlineComposerHost;
  return (
    <SubagentTasksContext.Provider value={subagents}>
    <WorkspaceCommands.Provider value={props.commandScope ?? null}>
    <section ref={pane.setSidebarHost} data-preview-open={pane.sidebarOpen || undefined} data-temporary-readonly={temporaryReadOnly || undefined}
      data-thread-art={multiplePanes ? undefined : reading ? "reading" : "hero"}
      className="thread-preview-layout relative flex min-h-0 flex-1 overflow-hidden">
      {!multiplePanes && <ThreadThemeScene reading={reading} />}
      <div ref={setConversationElement} data-active-thread={composerActive ? "" : undefined} className={cn(
        "thread-conversation relative flex min-w-0 flex-1 flex-col overflow-hidden",
        headerPortalTarget === undefined && !hideHeader && "thread-workspace",
      )}>
        {props.hideHeaderTitle && multiplePanes && !temporary && !hasPaneHeaderHost && (
          <div
            data-workbench-pane-header
            className="flex shrink-0 items-center justify-between gap-2 border-b border-border/50 px-3 pb-1.5 pt-[calc(var(--pane-topbar-inset,0px)+0.375rem)] text-[11px]"
          >
            <span className="min-w-0 truncate text-[12px] font-medium text-foreground/90">{title}</span>
            <div className="flex shrink-0 items-center gap-2">
              {parent && <button type="button" disabled={!visitParent} onClick={visitParent} className={cn(
                "inline-flex h-6 items-center rounded-full border border-border/60 bg-foreground/[0.03] px-2 text-[11px] text-muted-foreground",
                visitParent ? "transition-colors hover:bg-foreground/[0.07] hover:text-foreground" : "cursor-default",
              )}>
                {t("thread.subagents.fromParent", { parent: parent.label })}
              </button>}
              {handle && <span aria-label={`Session @${handle.name}`} className="flex h-6 items-center font-mono">
                <SessionHandleLabel id={handle.id}>@{handle.name}</SessionHandleLabel>
              </span>}
            </div>
          </div>
        )}
        {headerPortalTarget === undefined ? threadHeader : null}
        {conversationElement && Array.isArray(quotedContext) && quotedContext.length > 0 && <TextHighlights root={conversationElement} marks={quotedContext} />}
        <FilePreviewAvailabilityProvider
          resolve={previewSessionKey ? resolveFilePreviewAvailability : undefined}
        >
          <FileActionsProvider value={pane.fileActions}>
          <McpCatalogContext.Provider value={toolsCatalog}>
          <ExecSessionCommandsContext.Provider value={sessionCommands}>
          <LinkPreviewProvider token={webuiCapabilities.includes("webui.link-preview.v1") ? token : undefined}>
          <SelectionToolbarContext.Provider value={selectionToolbar}>
          {showWelcomeViewport ? welcomeViewport : (
            <Suspense fallback={welcomeViewport}>
              <WorkspaceCommands.Provider value={promptNavigation.window ? null : props.commandScope ?? null}>
              <LazyThreadConversationViewport
                ref={viewportRef}
                {...viewport}
                {...conversation}
                answerStream={stream.answerStream}
                editing={{ ...editing, onBegin: anchorMessageEdit }}
                navigation={promptNavigation}
                navigationFrame={props.navigationFrame}
                temporary={temporary || (opening && temporaryChatEnabled)}
                isStreaming={firstPrompt ? !connectionOffline && !openingMessage?.options?.sideChannel : turnActive}
                emptyState={emptyState}
                activeTurnId={firstPrompt?.turnId ?? thread.viewportTurnId}
                submittedPromptTurnId={firstPrompt?.turnId ?? pane.submittedTurnId}
                showScrollToBottomButton={!!session}
                cliApps={cliApps}
                mcpPresets={mcpPresets}
                slashCommands={availableSlashCommands}
                onOpenFilePreview={pane.onOpenFilePreview}
                onForkFromMessage={session && props.onForkChat && !channelSession ? thread.handleForkFromMessage : undefined}
                quotedUnits={draft.quotedUnits}
                onQuoteSelection={session ? draft.handleQuoteSelection : undefined}
              />
              </WorkspaceCommands.Provider>
            </Suspense>
          )}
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
      {hasPaneHeaderHost && props.paneActionsPortalTarget && !hideHeader
        ? createPortal(
            <>
              {parent && (
                <button
                  type="button"
                  data-pane-parent-pill
                  disabled={!visitParent}
                  onClick={visitParent}
                  className={cn(
                    "inline-flex h-5 max-w-[9rem] items-center truncate rounded-full border border-border/60 bg-foreground/[0.03] px-2 text-[11px] text-muted-foreground",
                    visitParent ? "transition-colors hover:bg-foreground/[0.07] hover:text-foreground" : "cursor-default",
                  )}
                >
                  <span className="truncate">{t("thread.subagents.fromParent", { parent: parent.label })}</span>
                </button>
              )}
              <ThreadHeaderActions {...paneLocalActions} />
            </>,
            props.paneActionsPortalTarget,
          )
        : null}
      <ComposerUsagePopover {...pane.context} context={composerContextUsage} rounds={composerRoundUsage}
        snapshots={contextGraphSnapshots} hasHistory={hasHistory}>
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
    </WorkspaceCommands.Provider>
    {subagentsEnabled && (
      <SubagentTasksHost {...pane.subagent} enabled active={composerActive} client={client} token={token}
        sessionKey={session?.key ?? null} cliApps={cliApps} mcpPresets={mcpPresets}
        historyEnabled={webuiCapabilities.includes("webui.subagents.history.v1")}
        windowReady={messagesReady && (!initialHistoryLoading || displayMessages.length > 0)}
        onOpenPromotedChat={props.onOpenSubagentChat} renderComposer={renderSubagentComposer}
        onContextChange={setSubagentContext} />
    )}
    </SubagentTasksContext.Provider>
  );
}
