import { Suspense, useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { LoadingRing } from "@/components/ui/loading-ring";
import { useTranslation } from "react-i18next";
import { ChannelPairingProvider } from "@/components/pairing/ChannelPairing";
import { GatewayOfflineBanner } from "@/components/GatewayOfflineBanner";
import { StarPrompt } from "@/components/StarPrompt";
import { WorkspaceTopBar } from "@/components/session/WorkspaceTopBar";
import { RemoteInstances } from "@/components/remote/RemoteInstances";
import { useRemoteConnections } from "@/components/remote/remote-context";
import { LazyRemoteConnectionsPage } from "@/components/remote/LazyRemoteConnectionsPage";
import { isChannelChatAlias } from "@/lib/session-identity";
import { invalidateToolsCatalog } from "@/lib/tools-catalog-cache";
import { expireSettingsRevisits } from "@/lib/settings-revisits";
import { StartupShell } from "@/components/StartupShell";
import type { ComposerDraftStore } from "@/lib/composer-draft";
import { QueuedGuidanceContext } from "@/lib/queued-guidance-presence";
import { LazyThreadShell as ThreadShell, preloadThreadShell, preloadThreadViewport } from "@/components/thread/lazy-thread-shell";
import { ThreadVisibilityContext } from "@/hooks/useThreadVisibility";
import { defaultShellRoute, overviewShellRoute, readShellRoute, type ShellRoute } from "@/shell-route";
import { PaneWorkbench } from "@/components/workbench/PaneWorkbench";
import type { SubagentHandoffMessage } from "@/components/thread/SubagentTasks";
import { transitionSession } from "@/components/thread/session-transition";
import {
  MAX_WORKBENCH_PANES, addWorkbenchPane, attachWorkbenchPane, createWorkbenchTab,
  detachWorkbenchPane, dissolveWorkbenchTab, reconcileWorkbench, setWorkbenchLayout,
  setWorkbenchPaneLayoutOrder, setWorkbenchSplitRatios, workbenchTab, workbenchTabForPane,
} from "@/components/workbench/workbench-model";
import {
  PersistentToast, ThreadToastViewport, ToastProvider, useToast, type ToastNotice,
} from "@/components/ui/toast";
import { AutomationDeletionProvider } from "@/components/AutomationDeletion";
import { useLocalGateway } from "@/hooks/useLocalGateway";
import { useOptimisticArchive } from "@/hooks/useOptimisticArchive";
import { useActiveDialogues, useDialogueFeed, type TemporaryDialogue } from "@/hooks/use-active-dialogues";
import { useSessionAutomationCounts } from "@/hooks/useSessionAutomationCounts";
import { useReconnectRuns } from "@/hooks/useReconnectRuns";
import { useDeferredTitleRefresh } from "@/hooks/useDeferredTitleRefresh";
import { useSkills } from "@/hooks/useSkills";
import { useMediaQuery } from "@/hooks/useMediaQuery";
import { useAppViewport } from "@/hooks/useAppViewport";
import { ThemeProvider, useTheme } from "@/hooks/useTheme";
import { useReadingTypography } from "@/hooks/useReadingTypography";
import { cn } from "@/lib/utils";
import { channelPlatformLabel } from "@/channel-plugins/metadata";
import {
  buildSessionIntelligence,
  isChannelWorkspace,
  type OverviewScope,
  type ProjectWorkspaceGroup,
} from "@/lib/session-intelligence";
import { deriveTitle } from "@/lib/format";
import { BrowserNotifications, useBrowserNotificationLifecycle } from "@/components/BrowserNotifications";
import { ClientProvider, useClient } from "@/providers/ClientProvider";
import { BackgroundProvider } from "@/providers/BackgroundProvider";
import { useVersionCheck } from "@/providers/VersionCheckProvider";
import { useUpdateFlow } from "@/providers/UpdateFlowProvider";
import type { ChatSummary, RuntimeSurface, WorkspaceScopePayload, WorkspacesPayload } from "@/lib/types";
import { Button } from "@/components/ui/button";
import { fetchWorkbenchKeys, fetchWorkspaces } from "@/lib/endpoints/sessions";
import type { SearchMessageTarget } from "@/lib/history-search";
import { isManagedDesktopWindow, isNativeRuntime } from "@/lib/runtime";
import { normalizeWorkspaceScope, scopeWithAccessMode } from "@/lib/workspace";
import { deriveTemporaryChatTitle } from "@/lib/temporary-chat";
import { useShellCatalog } from "@/components/shell/useShellCatalog";
import { useShellLocation, useShellNavigation, SettingsView } from "@/components/shell/useShellNavigation";
import { useThreadCaches } from "@/components/shell/useThreadCaches";
import { useShellRename } from "@/components/shell/useShellRename";
import { useShellSettings } from "@/components/shell/useShellSettings";
import { useGatewayRestart } from "@/components/shell/useGatewayRestart";
import { useSessionDeletion } from "@/components/shell/useSessionDeletion";
import { useVisiblePanes } from "@/components/shell/useVisiblePanes";
import { useShellShortcuts } from "@/components/shell/useShellShortcuts";
import { lazyWithPreload } from "@/lib/lazy-with-preload";
import { AGENTS_CAPABILITY, AGENT_WORK_CAPABILITY } from "@/lib/endpoints/agents";
import { AgentWorkProvider } from "@/components/agents/AgentWorkContext";
import { useChatCreation } from "@/components/shell/useChatCreation";
import {
  useTemporaryChatState, useTemporaryChatActions, useTemporaryChatDisconnect,
} from "@/components/shell/useTemporaryChats";

const SESSION_UPDATES_STORAGE_KEY = "nanobot-webui.sidebar.session-updates.v1";

const AuthForm = lazyWithPreload(() =>
  import("@/components/shell/AuthForm").then(({ AuthForm: component }) => ({ default: component })),
);
export const preloadAuthForm = () => AuthForm.preload();
export const MissionControlView = lazyWithPreload(() =>
  import("@/components/session/MissionControlView").then(({ MissionControlView: component }) => ({ default: component })),
);
const AgentWorkspace = lazyWithPreload(() => import("@/components/agents/AgentWorkspace"));
const SessionSearchDialog = lazyWithPreload(() =>
  import("@/components/SessionSearchDialog").then(({ SessionSearchDialog: component }) => ({ default: component })),
);
function readSessionUpdateChatIds(): Set<string> {
  if (typeof window === "undefined") return new Set();
  try {
    const raw = window.localStorage.getItem(SESSION_UPDATES_STORAGE_KEY);
    const parsed = raw ? JSON.parse(raw) : [];
    if (!Array.isArray(parsed)) return new Set();
    return new Set(parsed.filter((item): item is string => typeof item === "string"));
  } catch {
    return new Set();
  }
}

function writeSessionUpdateChatIds(chatIds: Set<string>): void {
  try {
    window.localStorage.setItem(
      SESSION_UPDATES_STORAGE_KEY,
      JSON.stringify(Array.from(chatIds)),
    );
  } catch {
    // ignore storage errors (private mode, etc.)
  }
}

function preloadShellRoute(route: ShellRoute) {
  if (route.view === "chat" && !route.landing) {
    const shellReady = preloadThreadShell();
    if (route.activeKey) {
      const viewportReady = preloadThreadViewport();
      void Promise.all([shellReady, viewportReady]).then(() => {
        window.setTimeout(() => {
          void import("@/components/MarkdownTextRenderer").catch(() => {});
        }, 0);
      });
    }
  } else if (route.view === "overview" || route.landing) {
    void preloadThreadShell();
    void MissionControlView.preload();
  } else if (route.view === "settings" || route.view === "apps" || route.view === "automations") {
    void SettingsView.preload();
  }
}

function prefetchChat() {
  preloadShellRoute(readShellRoute());
}

export default function App() {
  useAppViewport();
  useBrowserNotificationLifecycle();
  useReadingTypography();
  const { t } = useTranslation();
  const { state, bootstrapWithSecret, retryBootstrap, openAuth, changeModelName, logout, restartEngine } = useLocalGateway(prefetchChat);

  if (state.status === "loading") {
    return <StartupShell />;
  }
  if (state.status === "auth") {
    return (
      <Suspense fallback={<StartupShell />}>
        <AuthForm onSecret={bootstrapWithSecret} sessionExpired={state.reason === "expired"} />
      </Suspense>
    );
  }
  if (state.status === "error") {
    return (
      <main className="flex h-full w-full items-center justify-center px-4 text-center">
        <div role="alert" className="flex max-w-md flex-col items-center gap-3">
          <p className="text-lg font-semibold">{t("app.error.title")}</p>
          <p className="text-sm text-muted-foreground">{state.message}</p>
          <p className="text-xs text-muted-foreground">
            {t("app.error.gatewayHint")}
          </p>
          <div className="mt-2 flex flex-wrap items-center justify-center gap-2">
            <Button type="button" onClick={retryBootstrap}>
              {t("common.retry")}
            </Button>
            <Button type="button" variant="outline" onClick={() => window.location.reload()}>
              {t("app.loading.reloadPage")}
            </Button>
            <Button type="button" variant="ghost" onClick={openAuth}>
              {t("app.error.signIn")}
            </Button>
          </div>
        </div>
      </main>
    );
  }

  return (
    <ClientProvider
      key={state.generation}
      client={state.client}
      token={state.token}
      modelName={state.modelName}
      ingressLimits={state.ingressLimits}
      webuiCapabilities={state.webuiCapabilities}
      allowUpdateFlow={state.runtimeSurface !== "native"}
    >
      <BrowserNotifications client={state.client} />
      <QueuedGuidanceContext.Provider value={state.queue}>
        <BackgroundProvider><RemoteInstances><ToastProvider><AutomationDeletionProvider><Shell
          runtimeSurface={state.runtimeSurface}
          draftStore={state.draftStore}
          onModelNameChange={changeModelName}
          onLogout={logout}
          onNativeEngineRestart={restartEngine}
        /></AutomationDeletionProvider></ToastProvider></RemoteInstances></BackgroundProvider>
      </QueuedGuidanceContext.Provider>
    </ClientProvider>
  );
}

function Shell({
  draftStore,
  runtimeSurface,
  onModelNameChange,
  onLogout,
  onNativeEngineRestart,
}: {
  draftStore: ComposerDraftStore;
  runtimeSurface: RuntimeSurface;
  onModelNameChange: (modelName: string | null) => void;
  onLogout: () => void;
  onNativeEngineRestart: () => Promise<string>;
}) {
  const { t, i18n } = useTranslation();
  const showToast = useToast()!;
  const remoteConnections = useRemoteConnections();
  const versionCheck = useVersionCheck();
  const updateFlow = useUpdateFlow();
  const localActive = remoteConnections?.localActive !== false;
  const managingConnections = remoteConnections?.managing === true && !remoteConnections?.activeHostId;
  const { theme, preference: themePreference, toggle, setTheme } = useTheme();
  const managementMain = useRef<HTMLElement>(null);
  const reportManagementSurface = remoteConnections?.reportManagementSurface;
  useEffect(() => {
    const main = managementMain.current;
    if (!main || !reportManagementSurface) return;
    const report = () => {
      const rect = main.getBoundingClientRect();
      reportManagementSurface({ left: rect.left, top: rect.top, width: rect.width, height: rect.height }, theme);
    };
    const observer = new ResizeObserver(report);
    observer.observe(main);
    window.addEventListener("resize", report);
    report();
    return () => { observer.disconnect(); window.removeEventListener("resize", report); };
  }, [reportManagementSurface, theme]);
  const { client, getToken, webuiCapabilities } = useClient();
  const agentsEnabled = webuiCapabilities.includes(AGENTS_CAPABILITY);
  const [workTarget, setWorkTarget] = useState<{ taskId?: string; artifactId?: string }>();
  useReconnectRuns(client, getToken);
  const initialRouteRef = useRef<ShellRoute | null>(null);
  if (!initialRouteRef.current) initialRouteRef.current = readShellRoute();

  const temporary = useTemporaryChatState();
  const {
    temporarySessions, setTemporarySessions, temporarySessionList, pendingTemporaryDiscardsRef,
    disconnectedTemporaryKeys, temporaryChatEnabled, setTemporaryChatEnabled,
  } = temporary;
  const {
    setIncludeArchived, sessions, loading, serverArchivedKeys, archivesLoaded, sessionsError,
    refresh, createChat, forkChat, deleteChat, forgetOptimisticChats, sessionsLoaded,
    catalogLoaded, sidebarState, sidebarStateLoading, sidebarStateLoadError, updateSidebarState,
    saveSidebarState, saveSessionTitle, workbenchState, updateWorkbenchState,
  } = useShellCatalog({
    t, showToast, localActive, initialRoute: initialRouteRef.current,
  });

  const location = useShellLocation({
    localActive, managingConnections, initialRoute: initialRouteRef.current, temporarySessions,
  });
  const {
    activeKey, view, pendingLanding, setPendingLanding, chatVisited,
    blankRestoreRevision, setBlankRestoreRevision, renderChat, settingsInitialSection,
    settingsFocus, sessionSearchOpen, setSessionSearchOpen, sessionSearchPresent,
    setSessionSearchPresent, creationNavigation, registerSettingsExitGuard, workspaceError,
    setWorkspaceError, draftWorkspaceScope, setDraftWorkspaceScope, temporarySessionsRef,
  } = location;

  const [topBarThreadActionsHost, setTopBarThreadActionsHost] = useState<HTMLDivElement | null>(null);
  const [topBarGoalHost, setTopBarGoalHost] = useState<HTMLDivElement | null>(null);
  const [overviewScope, setOverviewScope] = useState<OverviewScope>("all");
  const [overviewRequest, setOverviewRequest] = useState({ id: 0, expand: false });
  const sessionProjectsRef = useRef<readonly ProjectWorkspaceGroup[]>([]);
  const mobileWorkbench = useMediaQuery("(max-width: 767px)");
  const lastActivePaneByTabRef = useRef(new Map<string, string>());
  const [creatingPaneKey, setCreatingPaneKey] = useState<string | null>(null);
  const creatingPane = creatingPaneKey !== null;
  const [deletingKeys, setDeletingKeys] = useState<Set<string>>(() => new Set());
  const { sessions: archiveSessions, archivedKeys, pins: archivePins, start: startArchive } = useOptimisticArchive(
    sessions, serverArchivedKeys, archivesLoaded, sessionsLoaded, sidebarState.pinned_keys, updateSidebarState, saveSidebarState, refresh,
  );
  const topicSessions = useMemo(() => deletingKeys.size === 0 ? archiveSessions
    : archiveSessions.filter((session) => !deletingKeys.has(session.key)), [deletingKeys, archiveSessions]);
  const archivedPaneKeys = useMemo(() => new Set(archivedKeys), [archivedKeys]);
  const nativeSessionKeys = useMemo(() => new Set(sessions
    .filter((session) => session.kind !== "channel")
    .map((session) => session.key)), [sessions]);
  const { runStore } = client;
  const runningChatIdList = useSyncExternalStore(runStore.subscribeActive, runStore.getActiveSnapshot);
  const [updatedChatIds, setUpdatedChatIds] = useState<Set<string>>(readSessionUpdateChatIds);
  const [workspaces, setWorkspaces] = useState<WorkspacesPayload | null>(null);
  const { skills, loading: skillsLoading, error: skillsError } = useSkills(getToken);
  const [workspaceOverrides, setWorkspaceOverrides] =
    useState<Record<string, WorkspaceScopePayload>>({});
  const [scopeEdits, setScopeEdits] = useState<Record<string, { pending?: WorkspaceScopePayload; error?: string }>>({});
  const requestWorkspaceScope = useCallback((chatId: string, next: WorkspaceScopePayload) => {
    if (client.status !== "open") {
      setScopeEdits(current => ({ ...current, [chatId]: { error: t("connection.closed") } }));
      return;
    }
    setScopeEdits(current => ({ ...current, [chatId]: { pending: next } }));
    client.setWorkspaceScope(chatId, next);
  }, [client, t]);
  useEffect(() => client.onStatus(status => {
    if (status !== "open") setScopeEdits(current => Object.values(current).some(edit => edit.pending)
      ? Object.fromEntries(Object.entries(current).map(([id, edit]) => [id, edit.pending ? { error: t("connection.closed") } : edit]))
      : current);
  }), [client, t]);
  const visibleChatIdsRef = useRef<ReadonlySet<string>>(new Set());
  const pendingCreatedSessionKeyRef = useRef<string | null>(null);
  const chatActiveKey = view === "overview" ? null : activeKey;
  const activeTemporarySession = chatActiveKey ? temporarySessions[chatActiveKey] ?? null : null;
  const temporaryChatId = activeTemporarySession?.chatId ?? null;
  const temporaryChatActive = temporaryChatId !== null;
  const temporaryChatRequested = temporaryChatActive || temporaryChatEnabled;
  const sessionsEmptyOnError =
    sessionsError !== null && !loading && !sidebarStateLoading && topicSessions.length === 0 && temporarySessionList.length === 0;
  const showHeroOverview =
    !temporaryChatRequested
    && (
      sessions.length > 0
      || temporarySessionList.length > 0
      || archivedKeys.length > 0
      || (view === "overview" && (loading || sidebarStateLoading || sessionsError !== null))
    );

  const { counts: automationCountsByKey, refresh: refreshAutomationCounts } = useSessionAutomationCounts(
    getToken, topicSessions.length > 0 && localActive && !managingConnections && (view === "overview" || (view === "chat" && activeKey === null && showHeroOverview) || sessionSearchOpen),
  );

  const caches = useThreadCaches({ pendingTemporaryDiscardsRef, temporarySessionList, draftStore });
  const { temporaryChatIds, filePreviewStore, threadMessageCache } = caches;

  const dialogueFeed = useDialogueFeed(client);
  const { recordView, togglePin: toggleActiveDialoguePin } = dialogueFeed;

  const {
    searchDestination, composerFocusTarget, consumeComposerFocus, commitNavigation, navigate,
    onOpenSettings, onSettingsIntent, onOpenModelSettings, onInspectImagePreset,
    onOpenSandboxSettings, onOpenApps, onOpenAutomations, onSettingsSectionChange,
  } = useShellNavigation({
    location, remoteConnections, initialRoute: initialRouteRef.current, mobileWorkbench,
    workbenchState, archivedPaneKeys, recordView, preloadRoute: preloadShellRoute,
  });

  const runningChatIds = useMemo(() => new Set(runningChatIdList), [runningChatIdList]);
  const { onCreateTemporaryChat, onCloseTemporaryChat, onTemporaryChatEnabledChange } = useTemporaryChatActions(temporary, {
    client, draftStore, caches, location, navigate, runningChatIds, t, showToast,
  });

  const {
    settingsSnapshot, setSettingsSnapshot, settingsLoading, settingsRefreshGenerationRef,
  } = useShellSettings({ client, getToken, view });
  const effectiveRuntimeSurface =
    settingsSnapshot?.surface ?? settingsSnapshot?.runtime_surface ?? runtimeSurface;
  const showHostChrome = isNativeRuntime(effectiveRuntimeSurface);

  useEffect(() => {
    writeSessionUpdateChatIds(updatedChatIds);
  }, [updatedChatIds]);

  useEffect(() => client.onReady(() => {
    invalidateToolsCatalog(client);
    expireSettingsRevisits(client);
  }), [client]);

  const activeSession = useMemo<ChatSummary | null>(() => {
    if (!chatActiveKey) return null;
    if (temporarySessions[chatActiveKey]) return temporarySessions[chatActiveKey];
    return topicSessions.find((s) => s.key === chatActiveKey) ?? null;
  }, [topicSessions, chatActiveKey, temporarySessions]);
  const activeTabMatch = useMemo(() => (
    chatActiveKey && activeSession?.kind !== "channel" && !temporarySessions[chatActiveKey]
      ? workbenchTabForPane(workbenchState, chatActiveKey)
      : null
  ), [chatActiveKey, activeSession?.kind, temporarySessions, workbenchState]);
  const activeTabKey = activeTabMatch?.tabKey ?? null;
  const activeTabState = activeTabMatch?.tab ?? null;
  const activePaneSession = activeSession;
  useEffect(() => {
    if (!activeTabKey || !chatActiveKey || !activeTabState?.paneKeys.includes(chatActiveKey)) return;
    lastActivePaneByTabRef.current.set(activeTabKey, chatActiveKey);
  }, [chatActiveKey, activeTabKey, activeTabState]);

  const updatedChatIdList = useMemo(() => Array.from(updatedChatIds), [updatedChatIds]);
  const recoveryChatIdList = useMemo(
    () => sessions
      .filter((session) => (
        session.recoveryState?.status === "awaiting_user"
        || session.recoveryState?.status === "failed"
      ))
      .map((session) => session.chatId),
    [sessions],
  );
  const activeChatId = activePaneSession?.chatId ?? null;
  const chatVisible = renderChat && localActive && !managingConnections;
  const renderWorkspaceSurface = (view === "chat" || view === "overview") && !pendingLanding;
  const workspaceSurfaceVisible = renderWorkspaceSurface && localActive && !managingConnections;
  const [openingHistoryKey, setOpeningHistoryKey] = useState(() =>
    chatVisible && !remoteConnections?.embeddedManagement && !initialRouteRef.current?.temporary
      && !activeSession && activeKey?.startsWith("websocket:") ? activeKey : null);
  const openingPaneKey = useRef(openingHistoryKey).current;
  if (openingHistoryKey && (activeKey !== openingHistoryKey || !chatVisible)) setOpeningHistoryKey(null);
  const sessionsByKey = useMemo(() => new Map(topicSessions.map(session => [session.key, session])), [topicSessions]);
  const visibleSessionKeys = useMemo(() => new Set(!chatVisible || !activeSession ? []
    : !mobileWorkbench && activeTabState ? activeTabState.paneKeys.filter(key => nativeSessionKeys.has(key) && sessionsByKey.has(key))
    : [activeSession.key]), [activeSession, activeTabState, chatVisible, mobileWorkbench, nativeSessionKeys, sessionsByKey]);
  useEffect(() => {
    const ids = new Set([...visibleSessionKeys].flatMap(key => {
      const session = sessionsByKey.get(key) ?? temporarySessions[key];
      return session ? [session.chatId] : [];
    }));
    visibleChatIdsRef.current = ids;
    setUpdatedChatIds(current => {
      if (![...ids].some(id => current.has(id))) return current;
      const next = new Set(current);
      for (const id of ids) next.delete(id);
      return next;
    });
  }, [sessionsByKey, temporarySessions, visibleSessionKeys]);
  const sessionWorkspaceScope = (activeChatId ? workspaceOverrides[activeChatId] : null) ?? activePaneSession?.workspaceScope;
  const activeWorkspaceScope = useMemo<WorkspaceScopePayload | null>(() => {
    if (temporaryChatRequested) {
      return workspaces?.default_scope
        ? normalizeWorkspaceScope(scopeWithAccessMode(workspaces.default_scope, "restricted"))
        : null;
    }
    if (activePaneSession?.kind === "channel") return activePaneSession.workspaceScope ?? null;
    return sessionWorkspaceScope ?? draftWorkspaceScope ?? workspaces?.default_scope ?? null;
  }, [
    activePaneSession,
    sessionWorkspaceScope,
    draftWorkspaceScope,
    temporaryChatRequested,
    workspaces?.default_scope,
  ]);
  const activeChatRunning = activeChatId ? runningChatIds.has(activeChatId) : false;

  const refreshWorkspaces = useCallback(async () => {
    try {
      const payload = await fetchWorkspaces(getToken());
      setWorkspaces(payload);
    } catch {
      setWorkspaces(null);
    }
  }, [getToken]);

  useEffect(() => {
    void refreshWorkspaces();
  }, [refreshWorkspaces]);

  useEffect(() => {
    if (!catalogLoaded) return;
    const knownChatIds = new Set(sessions.map((session) => session.chatId));
    setUpdatedChatIds((current) => {
      const next = new Set(
        Array.from(current).filter((chatId) => knownChatIds.has(chatId)),
      );
      return next.size === current.size ? current : next;
    });
    setWorkspaceOverrides((current) => {
      const entries = Object.entries(current).filter(([chatId]) => knownChatIds.has(chatId));
      return entries.length === Object.keys(current).length ? current : Object.fromEntries(entries);
    });
  }, [catalogLoaded, sessions]);

  useEffect(() => {
    if (!sessionsLoaded || sidebarStateLoading) return;
    const archived = new Set(serverArchivedKeys);
    const validKeys = new Set(sessions.map((session) => session.key));
    const active = (key: string) => validKeys.has(key) && !archived.has(key);
    const missingPane = Object.values(workbenchState.tabs).some(({ paneKeys }) => !paneKeys.every(active));
    setIncludeArchived(sidebarState.view.show_archived || sessionSearchOpen || view === "overview" || (view === "chat" && activeKey === null && showHeroOverview) || missingPane
      || Boolean(activeKey && !temporarySessions[activeKey] && !active(activeKey)));
  }, [activeKey, serverArchivedKeys, sessionSearchOpen, sessions, sessionsLoaded, showHeroOverview, sidebarState.view.show_archived,
    sidebarStateLoading, temporarySessions, view, workbenchState]);

  useEffect(() => {
    if (!catalogLoaded || sidebarStateLoading) return;
    if (Object.values(workbenchState.tabs).every(tab => tab.paneKeys.every(key => nativeSessionKeys.has(key)))) return;
    let cancelled = false;
    void fetchWorkbenchKeys(getToken()).then(keys => {
      if (cancelled) return;
      const listed = new Set(nativeSessionKeys);
      for (const key of keys) {
        if (key.startsWith("websocket:")) listed.add(key);
      }
      updateWorkbenchState(current => current === workbenchState ? reconcileWorkbench(current, listed) : current);
    }).catch(() => { /* A failed read cannot confirm deletion. */ });
    return () => { cancelled = true; };
  }, [catalogLoaded, getToken, nativeSessionKeys, sidebarStateLoading, updateWorkbenchState, workbenchState]);

  useEffect(() => {
    if (loading) return;
    const pendingCreatedKey = pendingCreatedSessionKeyRef.current;
    if (pendingCreatedKey && sessions.some((session) => session.key === pendingCreatedKey)) {
      pendingCreatedSessionKeyRef.current = null;
    }
    if (!activeKey) return;
    const currentRoute = readShellRoute();
    if (temporarySessions[activeKey]) return;
    if (currentRoute.temporary) {
      navigate(currentRoute.view === "chat" ? defaultShellRoute() : {
        ...currentRoute, activeKey: null, temporary: false,
      }, { replace: true });
      return;
    }
    if (topicSessions.some((session) => session.key === activeKey)) return;
    // WebKit can commit the new chat route before useSessions' optimistic insert.
    if (pendingCreatedKey === activeKey || !catalogLoaded) return;
    navigate(
      currentRoute.view === "chat"
        ? defaultShellRoute()
        : {
            ...currentRoute,
            activeKey: null,
          },
      { replace: true },
    );
  }, [activeKey, catalogLoaded, loading, navigate, sessions, temporarySessions, topicSessions]);

  const recordThreadUpdate = useCallback((chatId: string) => {
    if (temporarySessionsRef.current[`websocket:${chatId}`]) return;
    const unread = !visibleChatIdsRef.current.has(chatId);
    setUpdatedChatIds(current => {
      if (current.has(chatId) === unread) return current;
      const next = new Set(current);
      if (unread) next.add(chatId); else next.delete(chatId);
      return next;
    });
  }, []);
  useEffect(() => {
    return client.onSessionUpdate((chatId, scope, workspaceScope) => {
      const channelSession = isChannelChatAlias(chatId);
      if (scope === "history_invalidated" || (scope === "thread" && channelSession && !client.hasTranscript(chatId))) {
        const key = client.sessionKeyForChat(chatId);
        if (key) {
          threadMessageCache.delete(key);
          if (scope === "thread") client.threadCache.delete(key);
        }
      }
      if (scope === "thread" || scope === "history_invalidated") recordThreadUpdate(chatId);
      if (channelSession || !workspaceScope) return;
      setScopeEdits(current => {
        if (!current[chatId]) return current;
        const next = { ...current };
        delete next[chatId];
        return next;
      });
      const next = normalizeWorkspaceScope(workspaceScope);
      setWorkspaceOverrides((current) => ({
        ...current,
        [chatId]: next,
      }));
      setDraftWorkspaceScope(next);
      setWorkspaceError(null);
      void refreshWorkspaces();
    });
  }, [client, recordThreadUpdate, refreshWorkspaces, threadMessageCache]);

  useEffect(() => {
    return client.onError((error) => {
      if (error.kind !== "workspace_scope_rejected") return;
      if (error.chatId && !error.turnId) {
        const id = error.chatId;
        setScopeEdits(current => ({ ...current, [id]: { error: t("errors.workspaceScopeRejected.body") } }));
        void refreshWorkspaces();
        return;
      }
      if (error.chatId && error.chatId !== activeChatId) return;
      setWorkspaceError(t("errors.workspaceScopeRejected.body"));
      void refreshWorkspaces();
    });
  }, [activeChatId, client, refreshWorkspaces, t]);

  useEffect(() => {
    if (loading) return;
    const activeRunIds = sessions
      .filter((session) => typeof session.runStartedAt === "number")
      .map((session) => session.chatId);
    if (activeRunIds.length === 0) return;

    for (const chatId of activeRunIds) {
      client.attach(chatId);
    }
  }, [client, loading, sessions]);

  useEffect(() => {
    if (!pendingLanding || loading) return;
    if (sessions.length || temporarySessionList.length) {
      navigate(overviewShellRoute(null), { replace: true, animate: false });
    } else if (sessionsError === null) {
      setPendingLanding(false);
    }
  }, [loading, navigate, pendingLanding, sessions.length, sessionsError, temporarySessionList.length]);

  const applyWorkspaceScope = useCallback(
    (scope: WorkspaceScopePayload) => {
      const next = normalizeWorkspaceScope(scope);
      setWorkspaceError(null);
      if (activeChatId) {
        if (isChannelChatAlias(activeChatId)) return;
        if (temporaryChatActive) {
          setTemporarySessions((current) => {
            if (!activeKey || !current[activeKey]) return current;
            return {
              ...current,
              [activeKey]: { ...current[activeKey], workspaceScope: next },
            };
          });
        } else if (!activeChatRunning) {
          requestWorkspaceScope(activeChatId, next);
        }
        return;
      }
      setDraftWorkspaceScope(next);
    },
    [activeChatId, activeChatRunning, activeKey, requestWorkspaceScope, temporaryChatActive],
  );

  const {
    forkingChatId, pendingAutomationMessage, setPendingAutomationMessage, onCreateChat,
    onStartAutomationChat, onPendingAutomationMessageConsumed, onForkChat,
  } = useChatCreation({
    t, showToast, sessions, createChat, forkChat, sidebarState, creationNavigation,
    setWorkspaceError, setWorkspaceOverrides, pendingCreatedSessionKeyRef, navigate,
    activeWorkspaceScope,
  });

  const syncDraftScopeFromOverview = useCallback((nextScope: OverviewScope) => {
    if (nextScope === "all" || isChannelWorkspace(nextScope.projectId)) return;
    const matched = sessionProjectsRef.current.find((group) => group.project.id === nextScope.projectId)?.project;
    if (!matched) return;
    setWorkspaceError(null);
    if (matched.isGeneral || !matched.path) {
      setDraftWorkspaceScope(
        workspaces?.default_scope ? normalizeWorkspaceScope(workspaces.default_scope) : null,
      );
      return;
    }
    const accessMode = (draftWorkspaceScope ?? workspaces?.default_scope)?.access_mode ?? "restricted";
    setDraftWorkspaceScope(normalizeWorkspaceScope({
      project_path: matched.path,
      project_name: matched.name,
      access_mode: accessMode,
    }));
  }, [draftWorkspaceScope, setDraftWorkspaceScope, setWorkspaceError, workspaces?.default_scope]);

  const handleOverviewScopeChange = useCallback((nextScope: OverviewScope) => {
    setOverviewScope(nextScope);
    syncDraftScopeFromOverview(nextScope);
  }, [syncDraftScopeFromOverview]);

  const onNewChatInProject = useCallback((projectPath?: string, projectName?: string) => {
    const path = projectPath?.trim();
    const accessMode = workspaces?.default_scope.access_mode ?? "restricted";
    setTemporaryChatEnabled(false);
    setDraftWorkspaceScope(path ? normalizeWorkspaceScope({
      project_path: path, project_name: projectName, access_mode: accessMode,
    }) : null);
    setWorkspaceError(null);
    setSessionSearchOpen(false);
    setOverviewRequest(({ id }) => ({ id: id + 1, expand: false }));
    navigate(defaultShellRoute(), { focusComposer: true });
  }, [navigate, workspaces?.default_scope.access_mode]);

  const onNewChat = useCallback(() => {
    const source = view === "chat" && !temporaryChatActive && activeSession?.kind !== "channel" ? sessionWorkspaceScope : null;
    onNewChatInProject(source?.project_path, source?.project_name);
  }, [activeSession?.kind, onNewChatInProject, sessionWorkspaceScope, temporaryChatActive, view]);

  const undoNotice = useCallback((message: string, undo: () => void, onExpire?: () => void): ToastNotice => ({
    message, tone: "success", action: { label: t("toast.undo"), run: undo }, onExpire,
  }), [t]);

  const onDismissNewChat = () => {
    const key = "new:chat";
    const draft = draftStore.get(key, true);
    draftStore.discard(key);
    setBlankRestoreRevision((revision) => revision + 1);
    setDraftWorkspaceScope(null);
    navigate(overviewShellRoute(null), { animate: false });
    const undo = () => {
      if (draftStore.get(key, true)) {
        void createChat(activeWorkspaceScope).then((chatId) => {
          if (draft) draftStore.set(`websocket:${chatId}`, draft, true);
          showToast({ tone: "success", message: t("toast.unarchivedSingle") });
        }).catch(() => showToast({
          tone: "error", message: t("toast.archiveFailed"),
          action: { label: t("common.retry"), run: undo },
        }));
        return;
      }
      if (draft) draftStore.set(key, draft, true);
      setBlankRestoreRevision((revision) => revision + 1);
      setTemporaryChatEnabled(false);
      setDraftWorkspaceScope(activeWorkspaceScope);
      setWorkspaceError(null);
      navigate(defaultShellRoute(), { animate: false });
    };
    showToast(undoNotice(t("toast.archivedSingle"), undo));
  };

  const onSelectChat = useCallback(
    (key: string, searchTarget?: SearchMessageTarget) => {
      if (deletingKeys.has(key)) return;
      const selectedTemporary = temporarySessionsRef.current[key];
      const selected = selectedTemporary
        ?? sessions.find((session) => session.key === key);
      if (selected?.kind !== "channel" && selected?.workspaceScope) {
        setDraftWorkspaceScope(normalizeWorkspaceScope(selected.workspaceScope));
      } else {
        setDraftWorkspaceScope(null);
      }
      setWorkspaceError(null);
      const visibleInCurrentTab = !mobileWorkbench
        && view === "chat"
        && Boolean(activeTabState?.paneKeys.includes(key));
      navigate({
        view: "chat",
        activeKey: key,
        settingsSection: "overview",
        ...(selectedTemporary ? { temporary: true } : {}),
      }, { animate: !visibleInCurrentTab, viewed: true, focusComposer: !searchTarget, searchTarget });
    },
    [activeTabState, deletingKeys, mobileWorkbench, navigate, sessions, view],
  );

  const onSelectAgentWork = async (key: string) => {
    if (!sessionsByKey.has(key)) {
      const navigation = creationNavigation.current;
      pendingCreatedSessionKeyRef.current = key;
      await refresh();
      if (navigation !== creationNavigation.current) return;
    }
    onSelectChat(key);
  };

  const onTogglePin = useCallback((key: string) => {
    updateSidebarState(current => ({ ...current, pinned_keys: current.pinned_keys.includes(key)
      ? current.pinned_keys.filter(pin => pin !== key) : [...current.pinned_keys, key] }));
  }, [updateSidebarState]);

  const {
    onRequestRename, onRequestRenameTab, onRequestRenameProject, tabRenameDialog,
    projectRenameDialog,
  } = useShellRename({
    t, showToast, updateSidebarState, saveSessionTitle, updateWorkbenchState, nativeSessionKeys,
  });

  const titleForSession = useCallback((session: ChatSummary) => (
    sidebarState.title_overrides[session.key]
    || session.title
    || deriveTitle(session.preview, t("chat.newChat"))
  ), [sidebarState.title_overrides, t]);

  const archiveFallback = useRef<{ hash: string } | null>(null);
  useEffect(() => {
    if (!localActive || managingConnections || archiveFallback.current?.hash !== window.location.hash) archiveFallback.current = null;
  }, [activeKey, localActive, managingConnections, view]);
  useEffect(() => () => { archiveFallback.current = null; }, []);

  function onArchiveMany(keys: string[], archive: boolean) {
    if (sidebarStateLoading && !sidebarStateLoadError) return;
    const candidates = new Set(keys);
    const batch = startArchive(topicSessions.filter(row => candidates.has(row.key)), archive,
      (affected, value) => client.archiveSessions(affected, value), () => {
        showToast({ message: t("toast.archiveFailed"), tone: "error", dedupeKey: "archive-failed" });
      }, navigateForArchive, unsent => {
        for (const key of forgetOptimisticChats(unsent)) draftStore.delete(key);
      });
    if (!batch) return;
    const { selected, undo, expire, forward } = batch;
    const notice: ToastNotice = {
      tone: "success",
      detail: selected.length === 1 ? titleForSession(selected[0]) : undefined,
      message: archive
        ? t(selected.length === 1 ? "toast.archivedSingle" : "toast.archived", { count: selected.length })
        : t(selected.length === 1 ? "toast.unarchivedSingle" : "toast.unarchived", { count: selected.length }),
      onExpire: expire,
      action: { label: t("toast.undo"), run: undo },
    };
    if (!forward) {
      showToast({ ...notice, tone: "pending" });
      return;
    }
    const handle = showToast({ ...notice, persistent: true, tone: "pending" });
    void forward.then(saved => { if (saved) handle.update(notice); else handle.dismiss(); });
  }

  const onOverviewIntent = useCallback(() => {
    void MissionControlView.preload();
  }, []);

  const onOpenOverview = useCallback((scope?: OverviewScope) => {
    setSessionSearchOpen(false);
    setTemporaryChatEnabled(false);
    if (scope !== undefined) handleOverviewScopeChange(scope);
    const expand = Boolean(draftStore.get("new:chat", true)?.text.trim());
    setOverviewRequest(({ id }) => ({ id: id + 1, expand }));
    if ((scope === undefined || scope === "all") && !sidebarStateLoading && sessionsError === null && topicSessions.length === 0 && temporarySessionList.length === 0) {
      navigate({ view: "chat", activeKey: null, settingsSection: "overview" });
      return;
    }
    navigate(overviewShellRoute(null));
  }, [draftStore, handleOverviewScopeChange, navigate, sessionsError, sidebarStateLoading, temporarySessionList.length, topicSessions.length]);

  const onOpenSessionSearch = useCallback(() => {
    setSessionSearchOpen(true);
  }, []);

  const paneOrigins = useRef({ sessionsByKey, archivedPaneKeys, workbenchState });
  paneOrigins.current = { sessionsByKey, archivedPaneKeys, workbenchState };
  const onAddPane = useCallback(async () => {
    const tabKey = activeTabKey;
    if (
      !tabKey
      || !activeKey
      || !activeSession
      || activeSession.kind === "channel"
      || creatingPane
      || (activeTabState?.paneKeys.length ?? 0) >= MAX_WORKBENCH_PANES
      || temporarySessionsRef.current[activeKey]
    ) return;
    setSessionSearchOpen(false);
    const visit = ++creationNavigation.current;
    setCreatingPaneKey(activeKey);
    try {
      const scope = sessionWorkspaceScope ?? workspaces?.default_scope ?? null;
      const chatId = await createChat(scope);
      const paneKey = `websocket:${chatId}`;
      const origin = paneOrigins.current;
      const target = workbenchTabForPane(origin.workbenchState, activeKey);
      if (!origin.sessionsByKey.has(activeKey) || origin.archivedPaneKeys.has(activeKey)
        || target.tabKey !== tabKey || target.tab.paneKeys.length >= MAX_WORKBENCH_PANES) return;
      updateWorkbenchState((current) => addWorkbenchPane(current, activeKey, paneKey));
      if (visit !== creationNavigation.current) return;
      pendingCreatedSessionKeyRef.current = paneKey;
      navigate({
        view: "chat",
        activeKey: paneKey,
        settingsSection: "overview",
      }, { animate: false });
      if (scope) {
        setWorkspaceOverrides((current) => ({
          ...current,
          [chatId]: normalizeWorkspaceScope(scope),
        }));
      }
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      showToast({ message: t("workbench.addPane"), tone: "error",
        detail: detail.startsWith("workspace_scope_rejected:") ? t("errors.workspaceScopeRejected.body") : detail });
    } finally {
      setCreatingPaneKey(null);
    }
  }, [
    activeKey,
    activeSession,
    activeTabKey,
    activeTabState,
    sessionWorkspaceScope,
    workspaces?.default_scope,
    createChat,
    creatingPane,
    navigate,
    showToast,
    t,
    updateWorkbenchState,
  ]);

  const onAttachExistingPane = useCallback((paneKey: string) => {
    if (
      !activeKey
      || !activeSession
      || activeSession.kind === "channel"
      || !nativeSessionKeys.has(paneKey)
      || paneKey === activeKey
      || (activeTabState?.paneKeys.length ?? 0) >= MAX_WORKBENCH_PANES
      || temporarySessionsRef.current[activeKey]
      || !sessionsByKey.has(paneKey)
      || archivedPaneKeys.has(paneKey)
    ) return;
    setSessionSearchOpen(false);
    updateWorkbenchState((current) => addWorkbenchPane(current, activeKey, paneKey));
    navigate({
      view: "chat",
      activeKey: paneKey,
      settingsSection: "overview",
    }, { animate: false });
  }, [
    activeKey,
    activeSession,
    activeTabState,
    archivedPaneKeys,
    nativeSessionKeys,
    navigate,
    sessionsByKey,
    updateWorkbenchState,
  ]);

  const onDetachActiveWorkbenchPane = useCallback((paneKey: string) => {
    if (!activeTabKey || !activeTabState || !activeTabState.paneKeys.includes(paneKey)) return;
    const remaining = activeTabState.paneKeys.filter((key) => key !== paneKey && sessionsByKey.has(key));
    updateWorkbenchState((current) => (
      remaining.length <= 1
        ? dissolveWorkbenchTab(current, activeTabKey)
        : detachWorkbenchPane(current, activeTabKey, paneKey)
    ));
    if (paneKey === activeKey && remaining[0]) {
      navigate({
        view: "chat",
        activeKey: remaining[0],
        settingsSection: "overview",
      }, { animate: false });
    }
  }, [activeKey, activeTabKey, activeTabState, navigate, sessionsByKey, updateWorkbenchState]);

  const onSelectSearchResult = useCallback(
    (key: string, target?: SearchMessageTarget) => {
      setSessionSearchOpen(false);
      onSelectChat(key, target);
    },
    [onSelectChat],
  );

  const onBackToChat = useCallback(() => {
    const nextKey = (() => {
      if (!activeKey) return null;
      if (temporarySessionsRef.current[activeKey]) return activeKey;
      if (topicSessions.some((session) => session.key === activeKey)) return activeKey;
      return null;
    })();
    if (!nextKey && topicSessions.length > 0) {
      navigate(overviewShellRoute(null));
      return;
    }
    navigate({
      view: "chat",
      activeKey: nextKey,
      temporary: Boolean(nextKey && temporarySessionsRef.current[nextKey]),
      settingsSection: "overview",
    }, { viewed: true });
  }, [activeKey, navigate, topicSessions]);

  useShellShortcuts({
    localActive, managingConnections, activeKey, view, sessionSearchOpen, setSessionSearchOpen,
    onNewChat, onOpenOverview, onOpenSettings, onOpenApps, onOpenAutomations, onBackToChat,
  });

  useEffect(() => {
    return client.onRuntimeModelUpdate((modelName) => {
      onModelNameChange(modelName);
    });
  }, [client, onModelNameChange]);

  useEffect(() => {
    const clearUpdate = (chatId: string) => setUpdatedChatIds((current) => {
      if (!current.has(chatId)) return current;
      const next = new Set(current);
      next.delete(chatId);
      return next;
    });
    runStore.getActiveSnapshot().forEach(clearUpdate);
    return runStore.subscribeActive((chatId, active) => {
      if (active) clearUpdate(chatId);
      else recordThreadUpdate(chatId);
    });
  }, [runStore, recordThreadUpdate]);

  useTemporaryChatDisconnect(temporary, { client, filePreviewStore, temporarySessionsRef, showToast, t });

  const { isRestarting, onRestart } = useGatewayRestart({
    t, showToast, client, getToken, setSettingsSnapshot, settingsRefreshGenerationRef,
    activeSession,
  });

  const onTurnEnd = useDeferredTitleRefresh(
    temporaryChatActive ? null : activePaneSession,
    refresh,
  );

  const onRequestDeleteMany = useSessionDeletion({
    t, showToast, deleteChat, activeKey, view, setDeletingKeys, topicSessions, filePreviewStore,
    navigate, activeTabState, draftStore,
  });

  const headerTitle = temporaryChatActive
    ? deriveTemporaryChatTitle(activeSession?.preview, t("temporaryChat.title"))
    : activeSession
    ? titleForSession(activeSession)
    : t("app.brand");

  const {
    workbenchPaneSessions, paneChromeEnabled, activeTabVisible, renderedWorkbenchPanes,
    renderedActivePaneKey, renderedWorkbenchLayout, renderedWorkbenchSplitRatios, paneGroups,
    activePaneLimitReached,
  } = useVisiblePanes({
    activeKey: chatActiveKey, workbenchState, nativeSessionKeys, temporaryChatActive, activeSession,
    activeTabState, openingPaneKey, sessionsByKey, titleForSession, headerTitle,
  });

  const onActivateWorkbenchPane = useCallback((paneKey: string) => {
    onSelectChat(paneKey);
  }, [onSelectChat]);

  const onOpenSubagentChat = useCallback(async (
    sessionKey: string,
    initialMessage?: SubagentHandoffMessage,
    beforeNavigate?: () => void,
  ) => {
    pendingCreatedSessionKeyRef.current = sessionKey;
    const chatId = sessionKey.startsWith("websocket:")
      ? sessionKey.slice("websocket:".length)
      : null;
    try {
      await refresh();
    } catch {
      // Proceed even if catalog refresh fails transiently; deep-link hydration will still load.
    }
    const route: ShellRoute = {
      view: "chat",
      activeKey: sessionKey,
      settingsSection: "overview",
    };
    transitionSession(() => {
      beforeNavigate?.();
      if (chatId && initialMessage) {
        setPendingAutomationMessage({
          id: `subagent-handoff:${chatId}:${Date.now()}:${Math.random().toString(36).slice(2, 8)}`,
          chatId,
          content: initialMessage.content,
          images: initialMessage.images,
          options: initialMessage.options,
        });
      }
      commitNavigation(route, { viewed: true, focusComposer: true });
    }, true, "promote-subagent");
  }, [commitNavigation, refresh]);

  const onSelectSidebarTab = useCallback((tabKey: string) => {
    const tab = workbenchTab(workbenchState, tabKey);
    if (!tab) return;
    const visiblePaneKeys = tab.paneKeys.filter((key) => nativeSessionKeys.has(key) && sessionsByKey.has(key));
    const rememberedPaneKey = lastActivePaneByTabRef.current.get(tabKey);
    const paneKey = rememberedPaneKey && visiblePaneKeys.includes(rememberedPaneKey)
      ? rememberedPaneKey
      : visiblePaneKeys[0];
    if (paneKey) onSelectChat(paneKey);
  }, [nativeSessionKeys, sessionsByKey, onSelectChat, workbenchState]);

  const onCreateWorkbenchTab = useCallback(async (paneKey: string) => {
    const anchor = sessionsByKey.get(paneKey);
    if (!anchor || anchor.kind === "channel" || creatingPane) return;
    const visit = ++creationNavigation.current;
    setCreatingPaneKey(paneKey);
    try {
      const scope = workspaceOverrides[anchor.chatId] ?? anchor.workspaceScope ?? workspaces?.default_scope ?? null;
      const chatId = await createChat(scope);
      const newPaneKey = `websocket:${chatId}`;
      updateWorkbenchState((current) => addWorkbenchPane(current, paneKey, newPaneKey));
      if (visit !== creationNavigation.current) return;
      pendingCreatedSessionKeyRef.current = newPaneKey;
      navigate({ view: "chat", activeKey: newPaneKey, settingsSection: "overview" }, { animate: false });
      if (scope) {
        setWorkspaceOverrides((current) => ({ ...current, [chatId]: normalizeWorkspaceScope(scope) }));
      }
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      showToast({ message: t("workbench.addPane"), tone: "error",
        detail: detail.startsWith("workspace_scope_rejected:") ? t("errors.workspaceScopeRejected.body") : detail });
    } finally {
      setCreatingPaneKey(null);
    }
  }, [createChat, creatingPane, navigate, sessionsByKey, showToast, t, updateWorkbenchState, workspaceOverrides, workspaces?.default_scope]);

  const onCreateWorkbenchGroup = useCallback((paneKeys: string[]) => {
    const valid = paneKeys.filter(key => nativeSessionKeys.has(key)).slice(0, MAX_WORKBENCH_PANES);
    if (valid.length < 2) return;
    updateWorkbenchState((current) => {
      let next = createWorkbenchTab(current, valid[0]);
      const tabKey = workbenchTabForPane(next, valid[0]).tabKey;
      for (let i = 1; i < valid.length; i += 1) {
        next = attachWorkbenchPane(next, tabKey, valid[i]);
      }
      return next;
    });
    onSelectChat(valid[0]);
  }, [nativeSessionKeys, onSelectChat, updateWorkbenchState]);

  const onAttachPanesToTab = useCallback((tabKey: string, paneKeys: string[]) => {
    updateWorkbenchState((current) => {
      let next = current;
      for (const paneKey of paneKeys) {
        if (nativeSessionKeys.has(paneKey)) next = attachWorkbenchPane(next, tabKey, paneKey);
      }
      return next;
    });
  }, [nativeSessionKeys, updateWorkbenchState]);

  const onDetachPaneFromTab = useCallback((tabKey: string, paneKey: string) => {
    updateWorkbenchState((current) => detachWorkbenchPane(current, tabKey, paneKey));
  }, [updateWorkbenchState]);

  const onDissolveWorkbenchTab = useCallback((tabKey: string) => {
    updateWorkbenchState((current) => dissolveWorkbenchTab(current, tabKey));
  }, [updateWorkbenchState]);

  useEffect(() => {
    if (!localActive) return;
    if (view === "overview") {
      document.title = t("app.documentTitle.base");
      return;
    }
    if (view === "settings") {
      document.title = t("app.documentTitle.chat", {
        title: t("settings.sidebar.title"),
      });
      return;
    }
    if (view === "apps") {
      document.title = t("app.documentTitle.chat", {
        title: t("settings.nav.apps", { defaultValue: "Apps" }),
      });
      return;
    }
    if (view === "agents") {
      document.title = t("app.documentTitle.chat", { title: t("namedAgents.title") });
      return;
    }
    if (view === "automations") {
      document.title = t("app.documentTitle.chat", {
        title: t("settings.nav.automations", { defaultValue: "Automations" }),
      });
      return;
    }
    if (view === "remote") {
      document.title = t("app.documentTitle.chat", { title: t("remote.title") });
      return;
    }
    document.title = activeSession
      ? t("app.documentTitle.chat", { title: headerTitle })
      : t("app.documentTitle.base");
  }, [localActive, activeSession, headerTitle, i18n.resolvedLanguage, t, view]);

  const visiblePins = useMemo(() => archivePins.filter((key) => !archivedPaneKeys.has(key)),
    [archivedPaneKeys, archivePins]);

  const sessionIntelligence = useMemo(
    () => buildSessionIntelligence(sidebarStateLoading ? [] : topicSessions, {
      pinnedKeys: visiblePins,
      archivedKeys,
      runningChatIds: runningChatIdList,
      updatedChatIds: updatedChatIdList,
      recoveryChatIds: recoveryChatIdList,
      titleOverrides: sidebarState.title_overrides,
      projectNameOverrides: sidebarState.project_name_overrides,
      automationCountsByKey,
      paneGroups,
      activeKey: chatVisible ? activeKey : null,
      defaultWorkspacePath: workspaces?.default_scope.project_path ?? null,
      generalLabel: t("chat.groups.all", { defaultValue: "Topics" }),
      channelLabel: platform => channelPlatformLabel(t, platform),
      fallbackTitle: t("chat.newChat"),
    }),
    [
      activeKey,
      archivedKeys,
      automationCountsByKey,
      recoveryChatIdList,
      runningChatIdList,
      paneGroups,
      sidebarState.project_name_overrides,
      sidebarState.title_overrides,
      sidebarStateLoading,
      t,
      topicSessions,
      updatedChatIdList,
      chatVisible,
      visiblePins,
      workspaces?.default_scope.project_path,
    ],
  );
  sessionProjectsRef.current = sessionIntelligence.projects;

  const temporaryDialogues = useMemo(() => temporarySessionList.map((session): TemporaryDialogue => ({
    session, title: deriveTemporaryChatTitle(session.preview, t("temporaryChat.title")),
    attention: runningChatIds.has(session.chatId) ? "running" : "idle",
  })), [temporarySessionList, t, runningChatIds]);
  const activeDialogues = useActiveDialogues(client, {
    catalog: sessionIntelligence.byKey, temporary: temporaryDialogues, feed: dialogueFeed,
    deleting: deletingKeys, archived: archivedPaneKeys, updatedChatIds, visible: visibleSessionKeys,
    fallbackTitle: t("chat.newChat"),
  });

  function navigateForArchive(keys: string[]) {
    const route = readShellRoute();
    if (!localActive || managingConnections || route.view !== "chat" || !route.activeKey || !keys.includes(route.activeKey)) return;
    const sibling = activeTabState?.paneKeys.find(key => !keys.includes(key) && !archivedPaneKeys.has(key) && sessionsByKey.has(key));
    const projectId = sessionIntelligence.byKey.get(route.activeKey)?.project.id;
    const remaining = activeDialogues.filter(({ key }) => !keys.includes(key) && (sessionsByKey.has(key) || temporarySessions[key]));
    const sameProject = remaining.filter(({ key }) => projectId && sessionIntelligence.byKey.get(key)?.project.id === projectId);
    const next = sibling ?? sameProject.find(({ reason }) => reason === "recovery" || reason === "updated")?.key
      ?? sameProject[0]?.key ?? remaining[0]?.key;
    navigate(next ? { view: "chat", activeKey: next, settingsSection: "overview" } : overviewShellRoute(null), { animate: false });
    const fallback = { hash: window.location.hash };
    archiveFallback.current = fallback;
    return () => {
      if (archiveFallback.current === fallback && window.location.hash === fallback.hash) navigate(route, { animate: false, replace: true });
    };
  }

  const activeEnrichedSession = useMemo(
    () => (chatActiveKey && !temporaryChatActive ? sessionIntelligence.byKey.get(chatActiveKey) ?? null : null),
    [chatActiveKey, sessionIntelligence.byKey, temporaryChatActive],
  );

  const availableUpdate = localActive && !isNativeRuntime(effectiveRuntimeSurface)
    && versionCheck.result?.type === "update" && versionCheck.result.latestVersion !== versionCheck.dismissedVersion
    ? {
        version: versionCheck.result.latestVersion,
        onDismiss: versionCheck.dismiss,
        onRequestUpdate: updateFlow.open,
        installationMethod: updateFlow.pending ? null : versionCheck.installationMethod,
      }
    : undefined;

  useEffect(() => {
    document.documentElement.classList.toggle("native-host", showHostChrome);
    return () => {
      document.documentElement.classList.remove("native-host");
    };
  }, [showHostChrome]);

  return (
    <ThemeProvider theme={theme}>
      <ChannelPairingProvider>
      <AgentWorkProvider enabled={agentsEnabled && localActive && webuiCapabilities.includes(AGENT_WORK_CAPABILITY)}
        openSession={onSelectAgentWork} openWork={(taskId, artifactId) => {
          setSessionSearchOpen(false);
          setWorkTarget({ taskId, artifactId });
          if (view !== "agents") navigate({ view: "agents", activeKey, settingsSection: "overview" });
        }}>
      <StarPrompt ready={localActive && !managingConnections && !loading && !sidebarStateLoading} />
      <div
        data-workspace-shell=""
        className={cn(
          "relative flex h-full w-full flex-col overflow-hidden",
          showHostChrome && "host-window-shell",
        )}
      >
        <WorkspaceTopBar
          view={managingConnections ? "remote" : view}
          activeSettingsSection={settingsInitialSection}
          intelligence={sessionIntelligence}
          activeDialogues={activeDialogues}
          mobile={mobileWorkbench}
          temporarySessions={sidebarStateLoading ? [] : temporarySessionList}
          activeSession={activeEnrichedSession}
          activeTemporaryTitle={temporaryChatActive ? headerTitle : null}
          activeTemporaryKey={activeTemporarySession?.key}
          visibleSessionKeys={visibleSessionKeys}
          groupPanes={workbenchPaneSessions.flatMap(session => sessionIntelligence.byKey.get(session.key) ?? [])}
          theme={theme}
          hostChromeInset={showHostChrome}
          availableUpdate={availableUpdate}
          onOpenOverview={onOpenOverview}
          onBackToChat={managingConnections ? () => remoteConnections?.closeManagement() : onBackToChat}
          onSelectSession={onSelectChat}
          onTogglePinActiveDialogue={toggleActiveDialoguePin}
          onDetachPane={onDetachActiveWorkbenchPane}
          onCloseTemporaryChat={onCloseTemporaryChat}
          onRequestRename={onRequestRename}
          onNewChat={onNewChat}
          onNewChatInProject={onNewChatInProject}
          onArchiveSession={(key, archive) => onArchiveMany([key], archive)}
          onDismissNewChat={renderChat && !activeKey && !temporaryChatEnabled && !managingConnections && draftWorkspaceScope !== null ? onDismissNewChat : undefined}
          onOpenSearch={onOpenSessionSearch}
          onOpenAgents={agentsEnabled ? () => {
            if (!managingConnections && view === "agents") return onBackToChat();
            setWorkTarget(undefined);
            setSessionSearchOpen(false);
            navigate({ view: "agents", activeKey, settingsSection: "overview" });
          } : undefined}
          onOpenApps={() => (!managingConnections && view === "apps" && settingsInitialSection === "apps" ? onBackToChat() : onOpenApps())}
          onOpenSkills={() => (!managingConnections && view === "apps" && settingsInitialSection === "skills" ? onBackToChat() : onOpenSettings("skills"))}
          onOpenChannels={() => (!managingConnections && view === "apps" && settingsInitialSection === "channels" ? onBackToChat() : onOpenSettings("channels"))}
          onOpenAutomations={() => (!managingConnections && view === "automations" ? onBackToChat() : onOpenAutomations())}
          onOpenSettings={() => (!managingConnections && view === "settings" ? onBackToChat() : onOpenSettings())}
          onOpenUpdates={() => onOpenSettings("about")}
          onOverviewIntent={onOverviewIntent}
          onSettingsIntent={onSettingsIntent}
          onToggleTheme={toggle}
          onThreadActionsHostChange={setTopBarThreadActionsHost}
          onGoalHostChange={setTopBarGoalHost}
        />

        {localActive ? <GatewayOfflineBanner client={client} /> : null}

        <div className="relative flex min-h-0 flex-1 w-full overflow-hidden">
          {sessionSearchOpen || sessionSearchPresent ? (
            <Suspense fallback={null}>
              <SessionSearchDialog
                getToken={getToken}
                open={sessionSearchOpen}
                onPresenceChange={setSessionSearchPresent}
                onOpenChange={setSessionSearchOpen}
                sessions={topicSessions}
                activeKey={chatVisible ? activeKey : null}
                loading={loading}
                titleOverrides={sidebarState.title_overrides}
                projectNameOverrides={sidebarState.project_name_overrides}
                archivedKeys={archivedKeys}
                runningChatIds={runningChatIdList}
                updatedChatIds={updatedChatIdList}
                recoveryChatIds={recoveryChatIdList}
                automationCountsByKey={automationCountsByKey ?? undefined}
                defaultWorkspacePath={workspaces?.default_scope.project_path ?? null}
                messageCache={threadMessageCache}
                onSelect={onSelectSearchResult}
              />
            </Suspense>
          ) : null}

          <main ref={managementMain}
            data-theme-surface
            data-workspace-stage=""
            aria-hidden={managingConnections && remoteConnections?.embeddedManagement || undefined}
            {...(managingConnections && remoteConnections?.embeddedManagement ? { inert: "" } : {})}
            className="relative flex h-full min-w-0 flex-1 flex-col overflow-hidden bg-background"
          >
            <div className={cn("absolute inset-0 flex flex-col", managingConnections && "hidden")}
              aria-hidden={managingConnections || undefined} {...(managingConnections ? { inert: "" } : {})}>
              {pendingLanding && (loading || sessionsError === null) && localActive && !managingConnections ? (
                <StartupShell embedded surface="overview" />
              ) : null}
              {(renderWorkspaceSurface || chatVisited) && <div
                className={cn(
                  "absolute inset-0 flex flex-col",
                  view !== "chat" && view !== "overview" && "hidden",
                )}
              >
                <ThreadVisibilityContext.Provider key={blankRestoreRevision} value={workspaceSurfaceVisible}>
                  <Suspense fallback={<StartupShell embedded surface={view === "overview" ? "overview" : "chat"} existingChat={Boolean(chatActiveKey)} />}>
                    {chatVisible && renderedWorkbenchPanes.some(pane => pane.key === creatingPaneKey || pane.key === `websocket:${forkingChatId}`) && (
                      <ThreadToastViewport>
                        <PersistentToast
                          tone="info"
                          icon={<LoadingRing className="size-3.5 shrink-0" />}
                          message={t(creatingPane ? "workbench.addPane" : "message.forkFromHere")}
                        />
                      </ThreadToastViewport>
                    )}
                    <PaneWorkbench
                      panes={renderedWorkbenchPanes}
                      activePaneKey={renderedActivePaneKey}
                      layout={renderedWorkbenchLayout}
                      splitRatios={renderedWorkbenchSplitRatios}
                      chrome={paneChromeEnabled}
                      hideHeaderHost
                      showLayoutControl={activeTabVisible}
                      addPaneDisabled={creatingPane || activePaneLimitReached}
                      addPaneDisabledLabel={activePaneLimitReached
                        ? t("workbench.paneLimit", {
                            count: MAX_WORKBENCH_PANES,
                          })
                        : undefined}
                      attachableTopics={paneChromeEnabled
                        ? sessionIntelligence.open
                            .filter(({ session }) => session.kind !== "channel" && !activeTabState?.paneKeys.includes(session.key) && session.key !== activeKey)
                            .map((item) => ({
                              key: item.session.key,
                              title: item.title,
                              projectName: item.project.name,
                              handle: item.session.handle,
                            }))
                        : undefined}
                      onActivatePane={onActivateWorkbenchPane}
                      onAddPane={onAddPane}
                      onAttachPane={onAttachExistingPane}
                      onDetachPane={onDetachActiveWorkbenchPane}
                      onLayoutChange={(layout) => {
                        if (!activeTabKey) return;
                        updateWorkbenchState((current) => (
                          setWorkbenchLayout(current, activeTabKey, layout)
                        ));
                      }}
                      onPaneOrderChange={(paneKeys) => {
                        if (!activeTabKey) return;
                        updateWorkbenchState((current) => (
                          setWorkbenchPaneLayoutOrder(current, activeTabKey, paneKeys)
                        ));
                      }}
                      onSplitRatiosChange={(splitRatios) => {
                        if (!activeTabKey) return;
                        updateWorkbenchState((current) => (
                          setWorkbenchSplitRatios(current, activeTabKey, splitRatios)
                        ));
                      }}
                      renderPane={(pane, context) => {
                        if (!paneChromeEnabled) {
                          return (
                            <ThreadShell
                              session={activeSession}
                              searchTarget={workspaceSurfaceVisible && searchDestination && searchDestination.key === activeSession?.key ? searchDestination.target : undefined}
                              openingHistoryKey={view === "overview" ? null : openingHistoryKey}
                              onNavigationFocus={workspaceSurfaceVisible && composerFocusTarget === chatActiveKey ? consumeComposerFocus : undefined}
                              sessions={topicSessions}
                              titleOverrides={sidebarState.title_overrides}
                              title={headerTitle}
                              temporary={temporaryChatRequested}
                              temporaryReadOnly={Boolean(activeTemporarySession && disconnectedTemporaryKeys.has(activeTemporarySession.key))}
                              temporaryChatIds={temporaryChatIds}
                              messageCache={threadMessageCache}
                              filePreviewStore={filePreviewStore}
                              draftStore={draftStore}
                              temporaryChatEnabled={temporaryChatEnabled}
                              onTemporaryChatEnabledChange={
                                !chatActiveKey ? onTemporaryChatEnabledChange : undefined
                              }
                              onToggleSidebar={() => onOpenOverview()}
                              onCreateChat={
                                temporaryChatEnabled ? onCreateTemporaryChat : onCreateChat
                              }
                              pendingFirstMessage={pendingAutomationMessage}
                              onPendingFirstMessageConsumed={onPendingAutomationMessageConsumed}
                              onForkChat={temporaryChatActive || forkingChatId ? undefined : onForkChat}
                              onTurnEnd={onTurnEnd}
                              theme={theme}
                              onToggleTheme={toggle}
                              hideSidebarToggle
                              hideThemeButton
                              hideHeaderTitle
                              hideHeader={false}
                              actionsPortalTarget={topBarThreadActionsHost}
                              goalPortalTarget={topBarGoalHost}
                              headerActive={workspaceSurfaceVisible}
                              composerActive={workspaceSurfaceVisible}
                              workspaceScope={activeWorkspaceScope}
                              workspaceDefaultScope={workspaces?.default_scope ?? null}
                              workspaceControls={workspaces?.controls ?? null}
                              workspaceScopeDisabled={activeChatRunning}
                              pendingWorkspaceScope={activeChatId ? scopeEdits[activeChatId]?.pending : undefined}
                              workspaceError={(activeChatId && scopeEdits[activeChatId]?.error) || workspaceError}
                              onWorkspaceScopeChange={applyWorkspaceScope}
                              settingsSnapshot={settingsSnapshot}
                              settingsLoading={settingsLoading}
                              onOpenModelSettings={onOpenModelSettings}
                              onInspectImagePreset={onInspectImagePreset}
                              onOpenSandboxSettings={onOpenSandboxSettings}
                              onOpenSubagentChat={temporaryChatActive ? undefined : onOpenSubagentChat}
                              onSelectSession={onSelectChat}
                              skills={skills}
                              heroScrollToTopSignal={overviewRequest.id}
                              heroBelowComposer={workspaceSurfaceVisible && !chatActiveKey && showHeroOverview ? (
                                <div
                                  className={sessionsEmptyOnError ? "hidden" : "h-full w-full"}
                                  aria-hidden={sessionsEmptyOnError || undefined}
                                  {...(sessionsEmptyOnError ? { inert: "" } : {})}
                                >
                                  <Suspense fallback={<StartupShell embedded surface="overview" />}>
                                    <MissionControlView
                                      request={overviewRequest}
                                      refreshAutomationCounts={refreshAutomationCounts}
                                      intelligence={sessionIntelligence}
                                      temporarySessions={sidebarStateLoading ? [] : temporarySessionList}
                                      loading={sidebarStateLoading}
                                      activeKey={chatActiveKey}
                                      scope={overviewScope}
                                      onScopeChange={handleOverviewScopeChange}
                                      onSelectSession={onSelectChat}
                                      onCloseTemporaryChat={onCloseTemporaryChat}
                                      onSelectWorkbenchGroup={onSelectSidebarTab}
                                      onNewChat={onNewChat}
                                      onNewChatInProject={onNewChatInProject}
                                      onTogglePin={onTogglePin}
                                      onArchiveMany={onArchiveMany}
                                      onRequestDeleteMany={(items) => { void onRequestDeleteMany(items); }}
                                      onRequestRename={onRequestRename}
                                      onRequestRenameProject={onRequestRenameProject}
                                      onRequestRenameTab={onRequestRenameTab}
                                      onCreateTab={mobileWorkbench ? undefined : (paneKey) => { void onCreateWorkbenchTab(paneKey); }}
                                      onCreateGroup={mobileWorkbench ? undefined : onCreateWorkbenchGroup}
                                      onAttachPanesToTab={mobileWorkbench ? undefined : onAttachPanesToTab}
                                      onDetachPaneFromTab={mobileWorkbench ? undefined : onDetachPaneFromTab}
                                      onDissolveTab={mobileWorkbench ? undefined : onDissolveWorkbenchTab}
                                    />
                                  </Suspense>
                                </div>
                              ) : undefined}
                            />
                          );
                        }

                        const paneSession = workbenchPaneSessions.find(
                          (session) => session.key === pane.key,
                        );
                        if (!paneSession) return null;
                        const paneScope = workspaceOverrides[paneSession.chatId]
                          ?? paneSession.workspaceScope
                          ?? workspaces?.default_scope
                          ?? null;
                        const paneRunning = runningChatIds.has(paneSession.chatId);
                        return (
                          <ThreadShell
                            session={paneSession}
                            searchTarget={chatVisible && context.active && searchDestination?.key === paneSession.key ? searchDestination.target : undefined}
                            openingHistoryKey={pane.key === openingHistoryKey ? openingHistoryKey : null}
                            sessions={topicSessions}
                            titleOverrides={sidebarState.title_overrides}
                            title={pane.title}
                            temporaryChatIds={temporaryChatIds}
                            messageCache={threadMessageCache}
                            filePreviewStore={filePreviewStore}
                            draftStore={draftStore}
                            onToggleSidebar={() => onOpenOverview()}
                            onCreateChat={onCreateChat}
                            pendingFirstMessage={pendingAutomationMessage}
                            onPendingFirstMessageConsumed={onPendingAutomationMessageConsumed}
                            onForkChat={forkingChatId ? undefined : onForkChat}
                            onTurnEnd={context.active ? onTurnEnd : () => void refresh()}
                            theme={theme}
                            onToggleTheme={toggle}
                            hideSidebarToggle
                            hideThemeButton
                            hideHeaderTitle
                            headerActions={context.headerActions}
                            headerPortalTarget={context.headerPortalTarget}
                            actionsPortalTarget={topBarThreadActionsHost}
                            goalPortalTarget={topBarGoalHost}
                            headerActive={chatVisible && context.active}
                            composerPortalTarget={context.composerPortalTarget}
                            composerTargetControl={context.composerTargetControl}
                            navigationFrame={context.navigationFrame}
                            composerActive={chatVisible && context.active}
                            onNavigationFocus={chatVisible && context.active && composerFocusTarget === pane.key ? consumeComposerFocus : undefined}
                            multiplePanes={context.multiplePanes}
                            composerInputAriaLabel={t("workbench.composerAria", {
                              title: pane.title,
                            })}
                            emptyComposerVariant="thread"
                            workspaceScope={paneScope}
                            workspaceDefaultScope={workspaces?.default_scope ?? null}
                            workspaceControls={workspaces?.controls ?? null}
                            workspaceScopeDisabled={paneRunning}
                            pendingWorkspaceScope={scopeEdits[paneSession.chatId]?.pending}
                            workspaceError={scopeEdits[paneSession.chatId]?.error ?? (context.active ? workspaceError : null)}
                            onWorkspaceScopeChange={(scope) => {
                              if (paneRunning) return;
                              setWorkspaceError(null);
                              requestWorkspaceScope(paneSession.chatId, normalizeWorkspaceScope(scope));
                            }}
                            settingsSnapshot={settingsSnapshot}
                            settingsLoading={settingsLoading}
                            onOpenModelSettings={onOpenModelSettings}
                            onInspectImagePreset={onInspectImagePreset}
                            onOpenSandboxSettings={onOpenSandboxSettings}
                            onOpenSubagentChat={onOpenSubagentChat}
                            onSelectSession={onSelectChat}
                            skills={skills}
                          />
                        );
                      }}
                    />
                  </Suspense>
                </ThreadVisibilityContext.Provider>
              </div>}
              {view !== "chat" && view !== "overview" && (
                <div className="absolute inset-0 flex flex-col">
                  {view === "agents" ? (
                    <Suspense fallback={<StartupShell embedded />}>
                      {agentsEnabled ? <AgentWorkspace target={workTarget} onSelectSession={onSelectAgentWork}
                        presets={settingsSnapshot?.model_presets.map(preset => preset.name)} />
                        : <Button variant="ghost" onClick={onBackToChat}>{t("settings.backToChat")}</Button>}
                    </Suspense>
                  ) : view === "remote" ? <LazyRemoteConnectionsPage
                    hostChromeInset={showHostChrome}
                    onBackToChat={onBackToChat}
                  /> : <Suspense fallback={<StartupShell embedded />}>
                    <SettingsView
                      registerExitGuard={registerSettingsExitGuard}
                      themePreference={themePreference}
                      initialSection={settingsInitialSection}
                      focusTarget={settingsFocus}
                      initialSettings={settingsSnapshot}
                      showSidebar={view === "settings"}
                      mainNavigationExpanded={false}
                      onChangeTheme={setTheme}
                      onBackToChat={onBackToChat}
                      onModelNameChange={onModelNameChange}
                      onSettingsChange={setSettingsSnapshot}
                      skills={skills}
                      skillsLoading={skillsLoading}
                      skillsError={skillsError}
                      onStartAutomationChat={onStartAutomationChat}
                      titleOverrides={sidebarState.title_overrides}
                      sessions={topicSessions}
                      onSectionChange={onSettingsSectionChange}
                      onLogout={isManagedDesktopWindow() ? undefined : onLogout}
                      onRestart={onRestart}
                      onNativeEngineRestart={onNativeEngineRestart}
                      isRestarting={isRestarting}
                      hostChromeInset={false}
                      hideHostSwitcher
                      hideBackButton
                    />
                  </Suspense>}
                </div>
              )}
            </div>
            {managingConnections && !remoteConnections?.embeddedManagement && <div className="absolute inset-0 flex flex-col">
              <LazyRemoteConnectionsPage
                hostChromeInset={showHostChrome}
                onBackToChat={() => remoteConnections?.closeManagement()}
              />
            </div>}
          </main>
        </div>

        {tabRenameDialog}
        {projectRenameDialog}
      </div>
      </AgentWorkProvider>
      </ChannelPairingProvider>
    </ThemeProvider>
  );
}
