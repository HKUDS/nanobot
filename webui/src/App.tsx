import { Suspense, useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { AutomationDeletionProvider } from "@/components/AutomationDeletion";
import { BrowserNotifications, useBrowserNotificationLifecycle } from "@/components/BrowserNotifications";
import { GatewayOfflineBanner } from "@/components/GatewayOfflineBanner";
import { StarPrompt } from "@/components/StarPrompt";
import { StartupShell } from "@/components/StartupShell";
import { ChannelPairingProvider } from "@/components/pairing/ChannelPairing";
import { LazyRemoteConnectionsPage } from "@/components/remote/LazyRemoteConnectionsPage";
import { RemoteInstances } from "@/components/remote/RemoteInstances";
import { useRemoteConnections } from "@/components/remote/remote-context";
import { WorkspaceTopBar } from "@/components/session/WorkspaceTopBar";
import { DesktopWindowChrome } from "@/components/shell/DesktopWindowControls";
import { useChatCreation } from "@/components/shell/useChatCreation";
import { useGatewayRestart } from "@/components/shell/useGatewayRestart";
import { useOverview } from "@/components/shell/useOverview";
import { useSessionDeletion } from "@/components/shell/useSessionDeletion";
import { useSessionOverlay } from "@/components/shell/useSessionOverlay";
import { useShellCatalog } from "@/components/shell/useShellCatalog";
import { useShellNavigation, SettingsView } from "@/components/shell/useShellNavigation";
import { useShellRename } from "@/components/shell/useShellRename";
import { useShellSettings } from "@/components/shell/useShellSettings";
import { useShellShortcuts } from "@/components/shell/useShellShortcuts";
import { useTemporaryChats } from "@/components/shell/useTemporaryChats";
import { useVisiblePanes } from "@/components/shell/useVisiblePanes";
import { useWorkbenchActions } from "@/components/shell/useWorkbenchActions";
import { LazyThreadShell as ThreadShell, preloadThreadShell, preloadThreadViewport } from "@/components/thread/lazy-thread-shell";
import { Button } from "@/components/ui/button";
import { LoadingRing } from "@/components/ui/loading-ring";
import { PersistentToast, ThreadToastViewport, ToastProvider } from "@/components/ui/toast";
import { PaneWorkbench } from "@/components/workbench/PaneWorkbench";
import { useDialogueFeed } from "@/hooks/use-active-dialogues";
import { useAppViewport } from "@/hooks/useAppViewport";
import { useDeferredTitleRefresh } from "@/hooks/useDeferredTitleRefresh";
import { useLocalGateway } from "@/hooks/useLocalGateway";
import { useReadingTypography } from "@/hooks/useReadingTypography";
import { useReconnectRuns } from "@/hooks/useReconnectRuns";
import { useSkills } from "@/hooks/useSkills";
import { WorkspaceCommands } from "@/hooks/useWorkspaceCommand";
import { ThemeProvider, useTheme } from "@/hooks/useTheme";
import { ThreadVisibilityContext } from "@/hooks/useThreadVisibility";
import { OverviewIcon, WorkspaceIcon } from "@/icons";
import type { ComposerDraftStore } from "@/lib/composer-draft";
import { lazyNamed } from "@/lib/lazy-with-preload";
import { QueuedGuidanceContext } from "@/lib/queued-guidance-presence";
import { isManagedDesktopWindow, isNativeRuntime } from "@/lib/runtime";
import { expireSettingsRevisits } from "@/lib/settings-revisits";
import { invalidateToolsCatalog } from "@/lib/tools-catalog-cache";
import type { RuntimeSurface } from "@/lib/types";
import { cn } from "@/lib/utils";
import { projectNameFromPath } from "@/lib/workspace";
import { BackgroundProvider } from "@/providers/BackgroundProvider";
import { ClientProvider, useClient } from "@/providers/ClientProvider";
import { useUpdateFlow } from "@/providers/UpdateFlowProvider";
import { useVersionCheck } from "@/providers/VersionCheckProvider";
import { defaultShellRoute, readShellRoute, type ShellRoute } from "@/shell-route";

const AuthForm = lazyNamed(() => import("@/components/shell/AuthForm"), m => m.AuthForm);
export const preloadAuthForm = () => AuthForm.preload();
export const MissionControlView = lazyNamed(() => import("@/components/session/MissionControlView"), m => m.MissionControlView);
const SessionSearchDialog = lazyNamed(() => import("@/components/SessionSearchDialog"), m => m.SessionSearchDialog);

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

  let content: ReactNode;
  if (state.status === "loading") {
    content = <StartupShell />;
  } else if (state.status === "auth") {
    content = (
      <Suspense fallback={<StartupShell />}>
        <AuthForm onSecret={bootstrapWithSecret} sessionExpired={state.reason === "expired"} />
      </Suspense>
    );
  } else if (state.status === "error") {
    content = (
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
  } else {
    content = (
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

  return (
    <>
      {content}
      <DesktopWindowChrome fallbackDrag={state.status === "auth" || state.status === "error"} />
    </>
  );
}

function Shell({ draftStore, runtimeSurface, onModelNameChange, onLogout, onNativeEngineRestart }: {
  draftStore: ComposerDraftStore;
  runtimeSurface: RuntimeSurface;
  onModelNameChange: (modelName: string | null) => void;
  onLogout: () => void;
  onNativeEngineRestart: () => Promise<string>;
}) {
  const { t, i18n } = useTranslation();
  const { client, getToken } = useClient();
  const { theme, preference, toggle, setTheme } = useTheme();
  const [initial] = useState(readShellRoute);
  useReconnectRuns(client, getToken);
  const remote = useRemoteConnections();
  const catalog = useShellCatalog(initial, remote?.localActive !== false);
  const temporary = useTemporaryChats(draftStore);
  const feed = useDialogueFeed(client);
  const nav = useShellNavigation(initial, remote, catalog, temporary, feed.recordView, preloadShellRoute);
  const panes = useVisiblePanes(catalog, nav, temporary);
  const overlay = useSessionOverlay(catalog, nav, temporary, panes);
  const creation = useChatCreation(catalog, nav, temporary, overlay);
  const actions = useWorkbenchActions(catalog, nav, overlay, panes);
  const overview = useOverview(catalog, nav, temporary, panes, overlay, feed);
  const deletion = useSessionDeletion(catalog, nav, temporary, panes, overview);
  const rename = useShellRename(catalog);
  const shortcuts = useShellShortcuts(nav, overview.shared.onNewChat, overview.onOpenOverview, toggle);
  const { source: { loading, error, refresh }, topicSessions } = catalog;
  const { route: { view, activeKey, settingsSection, settingsFocus }, chatKey, localActive,
    managing, localVisible, chatVisible, workspaceVisible, onBackToChat, openSettings } = nav;
  const { currentTemp, session, headerTitle, workbench, onSelectSession } = panes;
  const { intelligence, emptyError } = overview;
  const { forkingChatId, onStartAutomationChat } = creation;
  const { creatingPaneKey } = actions;
  const { skills, loading: skillsLoading, error: skillsError } = useSkills(getToken);
  const settings = useShellSettings({ client, getToken, view });
  const { settingsSnapshot, settingsLoading, setSettingsSnapshot } = settings;
  // The thread scopes image error toasts to these handlers.
  const onOpenModelSettings = useCallback(() => openSettings("models"), [openSettings]);
  const onInspectImagePreset = useCallback((name: string) => openSettings("models", `image-input:${name}`), [openSettings]);
  const restart = useGatewayRestart(session, settings);
  const onTurnEnd = useDeferredTitleRefresh(currentTemp ? null : session, refresh);
  const [actionsPortalTarget, setActionsHost] = useState<HTMLDivElement | null>(null);
  const [goalPortalTarget, setGoalHost] = useState<HTMLDivElement | null>(null);
  const [searchPresent, setSearchPresent] = useState(false);
  const versionCheck = useVersionCheck();
  const updateFlow = useUpdateFlow();
  const hostChromeInset = isNativeRuntime(settingsSnapshot?.surface ?? settingsSnapshot?.runtime_surface ?? runtimeSurface);
  const availableUpdate = localActive && !hostChromeInset && versionCheck.result?.type === "update"
    && versionCheck.result.latestVersion !== versionCheck.dismissedVersion ? {
      version: versionCheck.result.latestVersion,
      onDismiss: versionCheck.dismiss,
      onRequestUpdate: updateFlow.open,
      installationMethod: updateFlow.pending ? null : versionCheck.installationMethod,
    } : undefined;

  useEffect(() => client.onRuntimeModelUpdate(onModelNameChange), [client, onModelNameChange]);
  useEffect(() => client.onReady(() => {
    invalidateToolsCatalog(client);
    expireSettingsRevisits(client);
  }), [client]);
  useEffect(() => {
    if (!localActive) return;
    const title = {
      overview: null,
      chat: session ? headerTitle : null,
      settings: t("settings.sidebar.title"),
      apps: t("settings.nav.apps", { defaultValue: "Apps" }),
      automations: t("settings.nav.automations", { defaultValue: "Automations" }),
      remote: t("remote.title"),
    }[view];
    document.title = title === null ? t("app.documentTitle.base") : t("app.documentTitle.chat", { title });
  }, [localActive, session, headerTitle, i18n.resolvedLanguage, t, view]);
  useEffect(() => {
    document.documentElement.classList.toggle("native-host", hostChromeInset);
    return () => document.documentElement.classList.remove("native-host");
  }, [hostChromeInset]);
  const managementMain = useRef<HTMLElement>(null);
  const reportManagementSurface = remote?.reportManagementSurface;
  useEffect(() => {
    const main = managementMain.current;
    if (!main || !reportManagementSurface) return;
    const report = () => {
      const { left, top, width, height } = main.getBoundingClientRect();
      reportManagementSurface({ left, top, width, height }, theme);
    };
    const observer = new ResizeObserver(report);
    observer.observe(main);
    window.addEventListener("resize", report);
    report();
    return () => { observer.disconnect(); window.removeEventListener("resize", report); };
  }, [reportManagementSurface, theme]);

  const topics = { sessions: topicSessions, titleOverrides: catalog.sidebar.state.title_overrides };
  const common = {
    ...overview.shared, onSelectSession, onRequestRename: rename.onRequestRename,
    onCloseTemporaryChat(key: string) {
      if (key === activeKey) nav.setWorkspaceError(null);
      temporary.close(key, key === activeKey ? nav.replaceChat : undefined);
    },
  };
  const hero = workspaceVisible && !chatKey && overview.showHero ? (
    <div className={emptyError ? "hidden" : "h-full w-full"}
      aria-hidden={emptyError || undefined} {...(emptyError ? { inert: "" } : {})}>
      <Suspense fallback={<StartupShell embedded surface="overview" />}>
        <MissionControlView
          {...common}
          {...overview.overview}
          {...actions.overview}
          {...deletion}
          onSelectWorkbenchGroup={actions.onSelectWorkbenchGroup}
          onTogglePin={catalog.onTogglePin}
          onRequestRenameProject={rename.onRequestRenameProject}
          onRequestRenameTab={rename.onRequestRenameTab}
        />
      </Suspense>
    </div>
  ) : undefined;
  const isNewChatLanding = workspaceVisible && view === "chat" && !chatKey;
  const activeWorkspaceName = overlay.activeWorkspaceScope
    ? overlay.activeWorkspaceScope.project_name?.trim() || projectNameFromPath(overlay.activeWorkspaceScope.project_path)
    : null;
  const heroHeader = isNewChatLanding && !overlay.temporaryRequested ? (
    <div data-testid="new-chat-hero-header" className="flex max-w-md flex-col items-center gap-1.5 px-5 text-center">
      <h1 className="text-[1.375rem] font-medium tracking-[-0.02em] text-foreground/90 sm:text-[1.5rem]">
        {t("sidebar.newChat")}
      </h1>
      {activeWorkspaceName && (
        <p className="inline-flex max-w-full items-center gap-1.5 text-[13px] text-muted-foreground/80">
          <WorkspaceIcon className="h-3.5 w-3.5 shrink-0 text-muted-foreground/70" aria-hidden />
          <span className="truncate">{t("missionControl.startingInWorkspace", { workspace: activeWorkspaceName })}</span>
        </p>
      )}
    </div>
  ) : undefined;
  const heroFooter = isNewChatLanding && overview.hasTopics ? (
    <button
      type="button"
      data-testid="new-chat-view-all-topics"
      onPointerEnter={() => void MissionControlView.preload()}
      onFocus={() => void MissionControlView.preload()}
      onClick={() => overview.onOpenOverview("all")}
      className="icon-action inline-flex h-8 items-center gap-1.5 rounded-full px-3 text-[12.5px] font-medium text-muted-foreground/80 transition-[color,background-color,scale] duration-150 motion-reduce:transition-none hover:bg-foreground/[0.05] hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring dark:hover:bg-white/[0.07]"
    >
      <OverviewIcon className="h-3.5 w-3.5 shrink-0" aria-hidden />
      <span>{t("missionControl.viewAllTopics")}</span>
    </button>
  ) : undefined;

  // Render both the landing thread and native panes at the same reconciliation depth.
  // Only native panes receive workbench portal hosts; the hero keeps its inline composer.
  const renderPane: React.ComponentProps<typeof PaneWorkbench>["renderPane"] = (pane, context) => {
    const native = workbench.chrome;
    const row = native ? catalog.sessionsByKey.get(pane.key) : session;
    if (row === undefined) return null;
    const key = native ? pane.key : chatKey;
    const { active: paneActive, ...portals } = context;
    const active = !native || paneActive;
    const visible = native ? chatVisible && active : workspaceVisible;
    const mode = native ? {
      ...portals,
      composerInputAriaLabel: t("workbench.composerAria", { title: pane.title }),
      emptyComposerVariant: "thread" as const,
    } : {
      hideHeader: false,
      temporary: overlay.temporaryRequested,
      temporaryReadOnly: Boolean(currentTemp?.disconnected),
      temporaryChatEnabled: nav.temporaryEnabled,
      onTemporaryChatEnabledChange: chatKey ? undefined : (enabled: boolean) => {
        if (!nav.workspace) return;
        nav.setTemporaryEnabled(enabled);
        nav.setWorkspaceError(null);
        if (enabled && nav.route.view === "overview") nav.navigate(defaultShellRoute());
      },
      heroScrollToTopSignal: overview.overview.request.id,
      heroHeader,
      heroBelowComposer: hero,
      heroFooter,
    };
    return (
      <ThreadShell
        {...mode}
        commandScope={visible ? shortcuts.bind : null}
        {...topics}
        {...temporary.caches}
        {...creation.firstMessage}
        {...overlay.workspaceFor(row, active)}
        session={row}
        title={pane.title}
        searchTarget={visible && nav.destination?.key === row?.key ? nav.destination?.target : undefined}
        openingHistoryKey={key === panes.openingHistoryKey ? key : null}
        onNavigationFocus={visible && nav.focus === key ? nav.consumeFocus : undefined}
        onToggleSidebar={() => overview.onOpenOverview()}
        onForkChat={currentTemp || forkingChatId ? undefined : creation.onForkChat}
        onTurnEnd={active ? onTurnEnd : () => void refresh()}
        theme={theme}
        onToggleTheme={toggle}
        hideSidebarToggle
        hideThemeButton
        hideHeaderTitle
        actionsPortalTarget={actionsPortalTarget}
        goalPortalTarget={goalPortalTarget}
        headerActive={visible}
        composerActive={visible}
        settingsSnapshot={settingsSnapshot}
        settingsLoading={settingsLoading}
        onOpenModelSettings={onOpenModelSettings}
        onInspectImagePreset={onInspectImagePreset}
        onOpenSandboxSettings={target => openSettings("advanced", target)}
        onOpenSubagentChat={currentTemp ? undefined : creation.onOpenSubagentChat}
        onSelectSession={onSelectSession}
        skills={skills}
      />
    );
  };
  const attachableTopics = workbench.chrome ? intelligence.open
    .filter(({ session }) => session.kind !== "channel" && !panes.tab?.paneKeys.includes(session.key) && session.key !== activeKey)
    .map(({ session, title, project }) => ({ key: session.key, title, projectName: project.name, handle: session.handle })) : undefined;
  const showProgress = chatVisible && workbench.panes.some(pane => pane.key === creatingPaneKey || pane.key === `websocket:${forkingChatId}`);
  const embedded = managing && remote?.embeddedManagement;
  const back = managing ? () => remote?.closeManagement() : onBackToChat;
  return (
    <ThemeProvider theme={theme}>
      <ChannelPairingProvider>
        <StarPrompt ready={localVisible && !loading && !catalog.sidebar.loading} />
        <div data-workspace-shell="" className={cn("relative flex h-full w-full flex-col overflow-hidden", hostChromeInset && "host-window-shell")}>
          <WorkspaceCommands.Provider value={shortcuts.bind}>
          <WorkspaceTopBar
            {...common}
            {...shortcuts.topBar}
            onTogglePin={catalog.onTogglePin}
            view={managing ? "remote" : view}
            activeSettingsSection={settingsSection}
            activeDialogues={overview.activeDialogues}
            mobile={nav.mobile}
            activeSession={chatKey && !currentTemp ? intelligence.byKey.get(chatKey) ?? null : null}
            activeTemporaryTitle={currentTemp ? headerTitle : null}
            activeTemporaryKey={currentTemp?.session.key}
            visibleSessionKeys={panes.visibleSessionKeys}
            groupPanes={panes.group.flatMap(row => intelligence.byKey.get(row.key) ?? [])}
            theme={theme}
            hostChromeInset={hostChromeInset}
            availableUpdate={availableUpdate}
            onOpenOverview={overview.onOpenOverview}
            onBackToChat={back}
            onTogglePinActiveDialogue={feed.togglePin}
            onDetachPane={actions.workbench.onDetachPane}
            onArchiveSession={(key, archive) => deletion.onArchiveMany([key], archive)}
            onOverviewIntent={() => void MissionControlView.preload()}
            onToggleTheme={toggle}
            onThreadActionsHostChange={setActionsHost}
            onGoalHostChange={setGoalHost}
          />
          </WorkspaceCommands.Provider>
          {localActive ? <GatewayOfflineBanner client={client} /> : null}
          <div className="relative flex min-h-0 flex-1 w-full overflow-hidden">
            {nav.searchOpen || searchPresent ? (
              <Suspense fallback={null}>
                <SessionSearchDialog
                  {...overview.search}
                  getToken={getToken}
                  open={nav.searchOpen}
                  mode={nav.searchMode}
                  onModeChange={nav.openSearch}
                  commands={shortcuts.commands}
                  topicTitle={workspaceVisible && session ? headerTitle : undefined}
                  onPresenceChange={setSearchPresent}
                  onOpenChange={nav.setSearchOpen}
                  sessions={topicSessions}
                  temporarySessions={temporary.sessions}
                  loading={loading}
                  messageCache={temporary.caches.messageCache}
                  onSelect={(key, target) => {
                    nav.setSearchOpen(false);
                    onSelectSession(key, target);
                  }}
                />
              </Suspense>
            ) : null}
            <main ref={managementMain} data-theme-surface data-workspace-stage=""
              aria-hidden={embedded || undefined} {...(embedded ? { inert: "" } : {})}
              className="relative flex h-full min-w-0 flex-1 flex-col overflow-hidden bg-background">
              <div className={cn("absolute inset-0 flex flex-col", managing && "hidden")}
                aria-hidden={managing || undefined} {...(managing ? { inert: "" } : {})}>
                {nav.pendingLanding && (loading || error === null) && localVisible ? <StartupShell embedded surface="overview" /> : null}
                {nav.mounted && <div className={cn("absolute inset-0 flex flex-col", !nav.workspace && "hidden")}>
                  <ThreadVisibilityContext.Provider value={workspaceVisible}>
                    <Suspense fallback={<StartupShell embedded surface={view === "overview" ? "overview" : "chat"} existingChat={Boolean(chatKey)} />}>
                      {showProgress && (
                        <ThreadToastViewport>
                          <PersistentToast
                            tone="info"
                            icon={<LoadingRing className="size-3.5 shrink-0" />}
                            message={t(creatingPaneKey !== null ? "workbench.addPane" : "message.forkFromHere")}
                          />
                        </ThreadToastViewport>
                      )}
                      <PaneWorkbench
                        {...workbench}
                        {...actions.workbench}
                        hideHeaderHost
                        attachableTopics={attachableTopics}
                        renderPane={renderPane}
                      />
                    </Suspense>
                  </ThreadVisibilityContext.Provider>
                </div>}
                {!nav.workspace && (
                  <div className="absolute inset-0 flex flex-col">
                    {view === "remote" ? <LazyRemoteConnectionsPage hostChromeInset={hostChromeInset} onBackToChat={onBackToChat} />
                    : <Suspense fallback={<StartupShell embedded />}>
                      <SettingsView
                        {...nav.settings}
                        {...restart}
                        {...topics}
                        themePreference={preference}
                        initialSection={settingsSection}
                        focusTarget={settingsFocus}
                        initialSettings={settingsSnapshot}
                        showSidebar={view === "settings"}
                        mainNavigationExpanded={false}
                        onChangeTheme={setTheme}
                        onBackToChat={onBackToChat}
                        onModelNameChange={onModelNameChange}
                        onSettingsChange={setSettingsSnapshot}
                        skills={skills}
                        projectPath={overlay.activeWorkspaceScope?.project_path}
                        sessionKey={session?.kind === "channel" || currentTemp ? undefined : session?.key}
                        skillsLoading={skillsLoading}
                        skillsError={skillsError}
                        onStartAutomationChat={onStartAutomationChat}
                        onLogout={isManagedDesktopWindow() ? undefined : onLogout}
                        onNativeEngineRestart={onNativeEngineRestart}
                        hostChromeInset={false}
                        hideHostSwitcher
                        hideBackButton
                      />
                    </Suspense>}
                  </div>
                )}
              </div>
              {managing && !embedded && <div className="absolute inset-0 flex flex-col">
                <LazyRemoteConnectionsPage hostChromeInset={hostChromeInset} onBackToChat={back} />
              </div>}
            </main>
          </div>
          {rename.tabDialog}
          {rename.projectDialog}
        </div>
      </ChannelPairingProvider>
    </ThemeProvider>
  );
}
