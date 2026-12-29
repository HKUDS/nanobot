import { Suspense, useCallback, useEffect, useRef, useState, lazy, useMemo } from "react";
import { useTranslation } from "react-i18next";
import { AnimatePresence, m } from "motion/react";
import { MessageSquare } from "@/icons";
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
import { useShellCatalog } from "@/components/shell/useShellCatalog";
import { useShellNavigation, SettingsView, chatRoute } from "@/components/shell/useShellNavigation";
import { useShellSettings } from "@/components/shell/useShellSettings";
import { useTemporaryChats } from "@/components/shell/useTemporaryChats";
import { useVisiblePanes } from "@/components/shell/useVisiblePanes";
import { LazyThreadShell as ThreadShell, preloadThreadShell, preloadThreadViewport } from "@/components/thread/lazy-thread-shell";
import type { SubagentHandoffMessage } from "@/components/thread/SubagentTasks";
import { transitionSession } from "@/components/thread/session-transition";
import type { SettingsSectionKey } from "@/components/settings/contracts";
import { Button } from "@/components/ui/button";
import { LoadingRing } from "@/components/ui/loading-ring";
import { MOTION_SPRINGS } from "@/components/ui/motion-presets";
import { useMotionAllowed } from "@/components/ui/motion-primitives";
import { PersistentToast, ThreadToastViewport, ToastProvider, useToast, type ToastController, type ToastNotice } from "@/components/ui/toast";
import { PaneWorkbench } from "@/components/workbench/PaneWorkbench";
import { useDialogueFeed, useActiveDialogues, type TemporaryDialogue } from "@/hooks/use-active-dialogues";
import { useAppViewport } from "@/hooks/useAppViewport";
import { useDeferredTitleRefresh } from "@/hooks/useDeferredTitleRefresh";
import { useLocalGateway } from "@/hooks/useLocalGateway";
import { useReadingTypography } from "@/hooks/useReadingTypography";
import { useReconnectRuns } from "@/hooks/useReconnectRuns";
import { useSessionAutomationCounts } from "@/hooks/useSessionAutomationCounts";
import { useSkills } from "@/hooks/useSkills";
import { WorkspaceCommands, useCommandBindings } from "@/hooks/useWorkspaceCommand";
import { ThemeProvider, useTheme } from "@/hooks/useTheme";
import { ThreadVisibilityContext } from "@/hooks/useThreadVisibility";
import { isUnsentDraftKey, NEW_CHAT_DRAFT_KEY, NEW_TEMPORARY_DRAFT_KEY } from "@/application/composer/draft";
import type { FirstMessageOptions } from "@/application/composer/delivery";
import type { SendAttachment, SendOptions } from "@/application/composer/message";
import { detachActivePane, finishPaneCreation, groupPanes } from "@/application/shell/pane-commands";
import { activeScope, reduceSessionOverlay, scopeDestination, sessionOverlay } from "@/application/shell/session-overlay";
import { renameWorkbenchTab, MAX_WORKBENCH_PANES, addWorkbenchPane, attachWorkbenchPane, detachWorkbenchPane, dissolveWorkbenchTab, reconcileWorkbench, setWorkbenchLayout, setWorkbenchPaneLayoutOrder, setWorkbenchSplitRatios, workbenchTab } from "@/application/shell/workbench-model";
import { channelPlatformLabel } from "@/channel-plugins/metadata";
import { currentLocale } from "@/i18n";
import { fetchSettings, fetchWorkbenchKeys, fetchWorkspaces } from "@/lib/api";
import type { ComposerDraftStore } from "@/lib/composer-draft";
import { hasAnyOverlayMounted, hasOpenDialogSurface } from "@/lib/dom-overlays";
import { displayTitle } from "@/lib/format";
import { fmtDateTime } from "@/lib/format-time";
import { lazyNamed } from "@/lib/lazy-with-preload";
import { QueuedGuidanceContext } from "@/lib/queued-guidance-presence";
import { isManagedDesktopWindow, isNativeRuntime } from "@/lib/runtime";
import { isChannelChatAlias } from "@/lib/session-identity";
import { buildSessionIntelligence, isChannelWorkspace, type OverviewScope } from "@/lib/session-intelligence";
import { expireSettingsRevisits } from "@/lib/settings-revisits";
import { matchShortcut, type Command, type Commands } from "@/lib/shortcuts";
import { deriveTemporaryChatTitle } from "@/lib/temporary-chat";
import { invalidateToolsCatalog } from "@/lib/tools-catalog-cache";
import type { RuntimeSurface, ChatSummary, SessionDeleteItem, SessionAutomationJob, WorkspaceScopePayload as Scope, WorkspacesPayload } from "@/lib/types";
import { cn } from "@/lib/utils";
import { normalizeWorkspaceScope } from "@/lib/workspace";
import { BackgroundProvider } from "@/providers/BackgroundProvider";
import { ClientProvider, useClient } from "@/providers/ClientProvider";
import { useUpdateFlow } from "@/providers/UpdateFlowProvider";
import { useVersionCheck } from "@/providers/VersionCheckProvider";
import { defaultShellRoute, readShellRoute, type ShellRoute, RESTART_ROUTE_KEY, RESTART_STARTED_KEY, rememberRestartRoute, shellViewForSettingsSection, overviewShellRoute } from "@/shell-route";
const STORAGE_KEY = "nanobot-webui.sidebar.session-updates.v1";
const LAYER = "absolute inset-0 flex flex-col";
const TOPIC_SHORTCUTS: Command[] = ["archive", "previous", "next", "previousPane", "nextPane"];
const EDIT_BLOCKED: Command[] = [...TOPIC_SHORTCUTS, "detach", "newChat", "overview"];
const UNITS = { day: 86_400_000, hour: 3_600_000, minute: 60_000, second: 1000 };
const readStore = <T,>(read: () => T, fallback: T): T => { try { return read(); } catch { return fallback; } };
const writeStore = (run: () => void) => { try { run(); } catch { /* Storage is optional. */ } };
const errMsg = (error: unknown) => error instanceof Error ? error.message : String(error);
const randId = () => `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
const inert = (hidden: boolean) => ({ "aria-hidden": hidden || undefined, ...(hidden ? { inert: "" } : {}) });
const projectScope = (path: string, name: string | undefined, accessMode?: Scope["access_mode"]) =>
  normalizeWorkspaceScope({ project_path: path, project_name: name, access_mode: accessMode ?? "restricted" });
function restoreOverlay() {
  const parsed = readStore<unknown>(() => JSON.parse(window.localStorage.getItem(STORAGE_KEY) ?? "[]"), []);
  return sessionOverlay(new Set(Array.isArray(parsed) ? parsed.filter((id): id is string => typeof id === "string") : []));
}
function duration(ms: number, locale: string) {
  const exact = Object.entries(UNITS).find(([, size]) => ms >= size && ms % size === 0);
  const [unit, size] = exact ?? (["minute", UNITS.minute] as const);
  return new Intl.NumberFormat(locale, {
    style: "unit", unit, unitDisplay: "long", maximumFractionDigits: exact ? 0 : 1,
  }).format(ms / size);
}
function editorTarget(event: KeyboardEvent) {
  const target = event.target instanceof HTMLElement ? event.target : document.activeElement;
  return target instanceof HTMLElement && (target.isContentEditable
    || target.closest('input, textarea, select, [role="textbox"], [contenteditable="true"]')) ? target : null;
}
function returnFocus() {
  const active = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  const menu = active?.closest<HTMLElement>('[role="menu"]');
  if (menu?.id) {
    for (const el of document.querySelectorAll<HTMLElement>("[aria-controls]")) {
      if (el.getAttribute("aria-controls") === menu.id) return el;
    }
  }
  return document.querySelector<HTMLElement>('[aria-haspopup="menu"][aria-expanded="true"]')
    ?? (active === document.body ? null : active);
}
function AutomationDeleteToastDetails({ groups, onExcludeSession }: {
  groups: { item: SessionDeleteItem; jobs: SessionAutomationJob[] }[]; onExcludeSession: (key: string) => void;
}) {
  const { t } = useTranslation();
  const locale = currentLocale();
  const motionAllowed = useMotionAllowed();
  const schedule = ({ schedule: s, kind, payload }: SessionAutomationJob) => {
    if (s.kind === "at" && s.at_ms) return t("settings.automations.schedule.at", { time: fmtDateTime(s.at_ms, locale) });
    if (s.kind === "every" && s.every_ms) return t("settings.automations.schedule.every", { duration: duration(s.every_ms, locale) });
    if (s.kind === "cron" && s.expr) return s.expr;
    const local = kind === "local_trigger" || s.kind === "local" || payload.kind === "local_trigger";
    return t(local ? "settings.automations.commandCondition" : "settings.automations.schedule.custom");
  };
  return <div className="max-h-64 divide-y divide-border/60 overflow-y-auto overscroll-contain">
    <AnimatePresence mode="popLayout" initial={false}>
      {groups.map(({ item, jobs }) => <m.section key={item.key} layout={motionAllowed} initial={false}
        exit={motionAllowed ? { opacity: 0, height: 0, scale: 0.97 } : undefined}
        transition={MOTION_SPRINGS.smooth} className="overflow-hidden px-3.5 py-2.5">
        <div className="flex items-center justify-between gap-3">
          <div className="flex min-w-0 items-center gap-2">
            <MessageSquare aria-hidden="true" className="h-3.5 w-3.5 shrink-0 text-muted-foreground/80" />
            <span className="min-w-0 truncate text-[13px] font-medium leading-5 text-foreground">{item.label}</span>
          </div>
          <Button type="button" variant="ghost" size="sm" aria-label={t("toast.excludeSessionAria", { title: item.label })}
            onClick={() => onExcludeSession(item.key)}
            className="h-6 shrink-0 rounded-full border border-border/70 bg-background/70 px-2.5 text-[11.5px] font-medium leading-4 text-muted-foreground transition-[color,background-color,border-color,transform] duration-150 hover:border-border hover:bg-muted/75 hover:text-foreground motion-safe:active:scale-95">
            {t("toast.excludeSession")}
          </Button>
        </div>
        <ul className="mt-1.5 space-y-0.5 pl-[1.375rem]">
          {jobs.map(job => {
            const dot = !job.enabled ? "bg-muted-foreground/35"
              : (job.state.last_status === "error" || job.state.last_error) ? "bg-destructive" : "bg-emerald-500";
            return <li key={job.id} className="flex items-center justify-between gap-3 rounded-lg px-2 py-1 text-[12.5px] leading-5 transition-colors hover:bg-muted/45">
              <div className="flex min-w-0 items-center gap-2">
                <span aria-hidden="true" className={`h-1.5 w-1.5 shrink-0 rounded-full ${dot}`} />
                <span className="min-w-0 truncate text-foreground/90">{job.name || job.id}</span>
              </div>
              {job.enabled
                ? <span className="shrink-0 text-[11.5px] leading-4 tabular-nums text-muted-foreground">{schedule(job)}</span>
                : <span className="shrink-0 rounded-full bg-muted px-2.5 py-0.5 text-[11px] font-medium leading-4 text-muted-foreground">
                    {t("settings.automations.status.paused")}
                  </span>}
            </li>;
          })}
        </ul>
      </m.section>)}
    </AnimatePresence>
  </div>;
}
const RenameDialog = lazy(() => import("@/components/RenameDialog").then(module => ({ default: module.RenameDialog })));
const AuthForm = lazyNamed(() => import("@/components/shell/AuthForm"), m => m.AuthForm);
export const preloadAuthForm = () => AuthForm.preload();
export const MissionControlView = lazyNamed(() => import("@/components/session/MissionControlView"), m => m.MissionControlView);
const SessionSearchDialog = lazyNamed(() => import("@/components/SessionSearchDialog"), m => m.SessionSearchDialog);
function preloadShellRoute(route: ShellRoute) {
  if (route.view === "chat" && !route.landing) {
    const shellReady = preloadThreadShell();
    if (route.activeKey) {
      void Promise.all([shellReady, preloadThreadViewport()]).then(() => {
        window.setTimeout(() => { void import("@/components/MarkdownTextRenderer").catch(() => {}); }, 0);
      });
    }
  } else if (route.view === "overview" || route.landing) {
    void preloadThreadShell();
    void MissionControlView.preload();
  } else if (route.view === "settings" || route.view === "apps" || route.view === "automations") {
    void SettingsView.preload();
  }
}
const prefetchChat = () => preloadShellRoute(readShellRoute());
type CreateChat = NonNullable<FirstMessageOptions["onCreateChat"]>;
export default function App() {
  useAppViewport();
  useBrowserNotificationLifecycle();
  useReadingTypography();
  const { t } = useTranslation();
  const { state, bootstrapWithSecret, retryBootstrap, openAuth, changeModelName, logout, restartEngine } = useLocalGateway(prefetchChat);
  if (state.status === "loading") return <StartupShell />;
  if (state.status === "auth") {
    return <Suspense fallback={<StartupShell />}>
      <AuthForm onSecret={bootstrapWithSecret} sessionExpired={state.reason === "expired"} />
    </Suspense>;
  }
  if (state.status === "error") {
    return <main className="flex h-full w-full items-center justify-center px-4 text-center">
      <div role="alert" className="flex max-w-md flex-col items-center gap-3">
        <p className="text-lg font-semibold">{t("app.error.title")}</p>
        <p className="text-sm text-muted-foreground">{state.message}</p>
        <p className="text-xs text-muted-foreground">{t("app.error.gatewayHint")}</p>
        <div className="mt-2 flex flex-wrap items-center justify-center gap-2">
          <Button type="button" onClick={retryBootstrap}>{t("common.retry")}</Button>
          <Button type="button" variant="outline" onClick={() => window.location.reload()}>{t("app.loading.reloadPage")}</Button>
          <Button type="button" variant="ghost" onClick={openAuth}>{t("app.error.signIn")}</Button>
        </div>
      </div>
    </main>;
  }
  return <ClientProvider key={state.generation} client={state.client} token={state.token} modelName={state.modelName}
    ingressLimits={state.ingressLimits} webuiCapabilities={state.webuiCapabilities}
    allowUpdateFlow={state.runtimeSurface !== "native"}>
    <BrowserNotifications client={state.client} />
    <QueuedGuidanceContext.Provider value={state.queue}>
      <BackgroundProvider><RemoteInstances><ToastProvider><AutomationDeletionProvider><Shell
        runtimeSurface={state.runtimeSurface} draftStore={state.draftStore} onModelNameChange={changeModelName}
        onLogout={logout} onNativeEngineRestart={restartEngine} /></AutomationDeletionProvider></ToastProvider></RemoteInstances></BackgroundProvider>
    </QueuedGuidanceContext.Provider>
  </ClientProvider>;
}
function Shell({ draftStore, runtimeSurface, onModelNameChange, onLogout, onNativeEngineRestart }: {
  draftStore: ComposerDraftStore; runtimeSurface: RuntimeSurface;
  onModelNameChange: (modelName: string | null) => void; onLogout: () => void;
  onNativeEngineRestart: () => Promise<string>;
}) {
  const { t, i18n } = useTranslation();
  const { client, getToken } = useClient();
  const showToast = useToast()!;
  const { theme, preference, toggle, setTheme } = useTheme();
  const [initial] = useState(readShellRoute);
  useReconnectRuns(client, getToken);
  const remote = useRemoteConnections();
  const catalog = useShellCatalog(initial, remote?.localActive !== false);
  const temporary = useTemporaryChats(draftStore);
  const feed = useDialogueFeed(client);
  const nav = useShellNavigation(initial, remote, catalog, temporary, feed.recordView, preloadShellRoute);
  const panes = useVisiblePanes(catalog, nav, temporary);
  const { sidebar, source, archive, catalogLoaded, topicSessions, sessionsByKey, nativeSessionKeys,
    archivedPaneKeys, workbenchState, updateWorkbenchState, visiblePins, sessionsLoaded, setIncludeArchived,
    running, runningChatIds, recoveryChatIds, titleForSession, setDeletingKeys } = catalog;
  const { sessions, error, loading, refresh, createChat, forkChat } = source;
  const { title_overrides: titleOverrides, project_name_overrides: projectNameOverrides, view: preferences } = sidebar.state;
  const { route, chatKey, draft, setDraft, setWorkspaceError, temporaryEnabled, setTemporaryEnabled,
    searchOpen, searchMode, openSearch, setSearchOpen, navigate, commit, beginCreation, expectSession,
    localActive, managing, localVisible, chatVisible, workspaceVisible, onBackToChat, openSettings } = nav;
  const { view, activeKey, settingsSection, settingsFocus } = route;
  const { visibleSessionKeys, session, currentTemp, paneGroups, tabKey, tab, limitReached,
    headerTitle, workbench, onSelectSession } = panes;
  const { sessions: temps, get: getTemp, create: createTemp, save: saveTemp, caches } = temporary;
  const { messageCache, draftStore: cachedDraftStore, filePreviewStore } = caches;
  const latest = useRef({ catalog, nav, panes });
  latest.current = { catalog, nav, panes };
  // Session overlay (unread, workspace overrides/edits)
  const [overlay, setOverlay] = useState(restoreOverlay);
  // Retain useState's eager bailout for already-visible streaming updates.
  const dispatchOverlay = useCallback((action: Parameters<typeof reduceSessionOverlay>[1]) => {
    setOverlay(current => reduceSessionOverlay(current, action));
  }, []);
  const { unread, overrides, edits } = overlay;
  const visibleIds = useRef(new Set<string>());
  const [workspaces, setWorkspaces] = useState<WorkspacesPayload | null>(null);
  const refreshWorkspaces = useCallback(async () => {
    try { setWorkspaces(await fetchWorkspaces(getToken())); } catch { setWorkspaces(null); }
  }, [getToken]);
  useEffect(() => { void refreshWorkspaces(); }, [refreshWorkspaces]);
  useEffect(() => writeStore(() => window.localStorage.setItem(STORAGE_KEY, JSON.stringify([...unread]))), [unread]);
  useEffect(() => {
    const ids = new Set<string>();
    for (const key of visibleSessionKeys) {
      const row = sessionsByKey.get(key) ?? getTemp(key);
      if (row) ids.add(row.chatId);
    }
    visibleIds.current = ids;
    dispatchOverlay({ type: "visible", ids });
  }, [dispatchOverlay, getTemp, sessionsByKey, visibleSessionKeys]);
  useEffect(() => {
    if (catalogLoaded) dispatchOverlay({ type: "catalog", known: new Set(sessions.map(s => s.chatId)) });
  }, [catalogLoaded, dispatchOverlay, sessions]);
  const recordUpdate = useCallback((id: string) => {
    if (!getTemp(`websocket:${id}`)) dispatchOverlay({ type: "thread", id, unread: !visibleIds.current.has(id) });
  }, [dispatchOverlay, getTemp]);
  useEffect(() => client.onSessionUpdate((id, scope, workspace) => {
    const channel = isChannelChatAlias(id);
    if (scope === "history_invalidated" || (scope === "thread" && channel && !client.hasTranscript(id))) {
      const key = client.sessionKeyForChat(id);
      if (key) {
        messageCache.delete(key);
        if (scope === "thread") client.threadCache.delete(key);
      }
    }
    if (scope === "thread" || scope === "history_invalidated") recordUpdate(id);
    if (channel || !workspace) return;
    const next = normalizeWorkspaceScope(workspace);
    dispatchOverlay({ type: "ack", id, scope: next });
    setDraft(next);
    setWorkspaceError(null);
    void refreshWorkspaces();
  }), [client, dispatchOverlay, messageCache, recordUpdate, refreshWorkspaces, setDraft, setWorkspaceError]);
  useEffect(() => {
    const clear = (id: string) => dispatchOverlay({ type: "thread", id, unread: false });
    client.runStore.getActiveSnapshot().forEach(clear);
    return client.runStore.subscribeActive((id, active) => active ? clear(id) : recordUpdate(id));
  }, [client.runStore, dispatchOverlay, recordUpdate]);
  const activeId = session?.chatId;
  const temporaryRequested = Boolean(currentTemp || temporaryEnabled);
  const fallbackScope = workspaces?.default_scope;
  const activeWorkspaceScope = useMemo(
    () => activeScope(session, temporaryRequested, overrides, draft, fallbackScope),
    [session, temporaryRequested, overrides, draft, fallbackScope]);
  const rememberCreatedScope = useCallback((id: string, scope: Scope) => {
    dispatchOverlay({ type: "created", id, scope: normalizeWorkspaceScope(scope) });
  }, [dispatchOverlay]);
  useEffect(() => client.onStatus(status => {
    if (status !== "open") dispatchOverlay({ type: "disconnected", error: t("connection.closed") });
  }), [client, dispatchOverlay, t]);
  useEffect(() => client.onError(err => {
    if (err.kind !== "workspace_scope_rejected") return;
    const message = t("errors.workspaceScopeRejected.body");
    if (err.chatId && !err.turnId) dispatchOverlay({ type: "rejected", id: err.chatId, error: message });
    else if (!err.chatId || err.chatId === activeId) setWorkspaceError(message);
    else return;
    void refreshWorkspaces();
  }), [activeId, client, dispatchOverlay, refreshWorkspaces, setWorkspaceError, t]);
  function workspaceFor(row: ChatSummary | null, active: boolean) {
    const id = row?.chatId ?? null;
    const edit = id ? edits[id] : undefined;
    const disabled = Boolean(id && running.has(id));
    const pane = workbench.chrome;
    return {
      workspaceScope: pane ? activeScope(row, false, overrides, null, fallbackScope) : activeWorkspaceScope,
      workspaceDefaultScope: fallbackScope ?? null,
      workspaceControls: workspaces?.controls ?? null,
      workspaceScopeDisabled: disabled,
      pendingWorkspaceScope: edit?.pending,
      workspaceError: edit?.error ?? (active ? nav.workspaceError : null),
      onWorkspaceScopeChange(scope: Scope) {
        if (pane && disabled) return;
        setWorkspaceError(null);
        const next = normalizeWorkspaceScope(scope);
        const target = scopeDestination(id, Boolean(currentTemp), disabled);
        if (target === "draft") setDraft(next);
        if (target === "temporary" && row && getTemp(row.key)) saveTemp({ ...row, workspaceScope: next });
        if (target !== "gateway" || !id) return;
        if (client.status !== "open") return dispatchOverlay({ type: "rejected", id, error: t("connection.closed") });
        dispatchOverlay({ type: "requested", id, scope: next });
        client.setWorkspaceScope(id, next);
      },
    };
  }
  // Chat creation, automation handoff & forking
  const [forkingChatId, setForkingChatId] = useState<string | null>(null);
  const [pendingFirstMessage, setPendingFirst] = useState<FirstMessageOptions["pendingFirstMessage"]>(null);
  const onPendingFirstMessageConsumed = useCallback(
    (id: string) => setPendingFirst(current => current?.id === id ? null : current), []);
  const startChat = useCallback(async (ephemeral: boolean, ...args: Parameters<CreateChat>) => {
    const [workspace, message, preset, assigned] = args;
    const stillVisiting = beginCreation();
    const scope = workspace ?? activeWorkspaceScope;
    try {
      const temp = ephemeral ? await createTemp(workspace, message, preset) : null;
      const id = temp?.chatId ?? await createChat(scope, preset, message);
      if (!stillVisiting()) {
        if (temp) client.discardTemporaryChat(id);
        return null;
      }
      assigned?.(id);
      const key = `websocket:${id}`;
      if (temp) { saveTemp(temp); setTemporaryEnabled(false); setWorkspaceError(null); setSearchOpen(false); }
      else expectSession(key);
      navigate(chatRoute(key), { animate: false, preserveTransition: Boolean(assigned) });
      if (!temp && scope) rememberCreatedScope(id, scope);
      return id;
    } catch (err) {
      if (!ephemeral && !stillVisiting()) return null;
      if (ephemeral || !(err instanceof Error && err.message.startsWith("workspace_scope_rejected:"))) throw err;
      setWorkspaceError(t("errors.workspaceScopeRejected.body"));
      return null;
    }
  }, [activeWorkspaceScope, beginCreation, client, createTemp, createChat, expectSession, navigate,
    rememberCreatedScope, saveTemp, setSearchOpen, setTemporaryEnabled, setWorkspaceError, t]);
  const onCreateChat = useCallback<CreateChat>((...args) => startChat(temporaryEnabled, ...args), [temporaryEnabled, startChat]);
  const onStartAutomationChat = useCallback(
    async (content: string, images?: SendAttachment[], options?: SendOptions, preset?: string | null) => {
      const chatId = await startChat(false, options?.workspaceScope, content, preset);
      if (!chatId) return false;
      setPendingFirst({ id: crypto.randomUUID(), chatId, content, images, options });
      return true;
    }, [startChat]);
  const onOpenSubagentChat = useCallback(async (key: string, message?: SubagentHandoffMessage, beforeNavigate?: () => void) => {
    expectSession(key);
    const chatId = key.startsWith("websocket:") ? key.slice("websocket:".length) : null;
    await refresh().catch(() => { /* Deep-link hydration can proceed without a fresh catalog. */ });
    transitionSession(() => {
      beforeNavigate?.();
      if (chatId && message) setPendingFirst({ ...message, id: `subagent-handoff:${chatId}:${randId()}`, chatId });
      commit(chatRoute(key), { viewed: true, focusComposer: true });
    }, true, "promote-subagent");
  }, [commit, expectSession, refresh]);
  const onForkChat = useCallback(async (sourceChatId: string, beforeUserIndex: number) => {
    const row = sessions.find(item => item.chatId === sourceChatId);
    if (forkingChatId || !row || row.kind === "channel") return null;
    const stillVisiting = beginCreation();
    setForkingChatId(sourceChatId);
    try {
      const title = displayTitle(row, titleOverrides, t("chat.newChat"));
      const id = await forkChat(sourceChatId, beforeUserIndex, t("chat.forkTitle", { title }));
      if (stillVisiting()) navigate(chatRoute(`websocket:${id}`));
      return id;
    } catch (err) {
      showToast({ message: t("message.forkFromHere"), detail: errMsg(err), tone: "error" });
      return null;
    } finally { setForkingChatId(null); }
  }, [beginCreation, forkChat, forkingChatId, navigate, sessions, showToast, t, titleOverrides]);
  // Workbench actions
  const [creatingPaneKey, setCreatingPaneKey] = useState<string | null>(null);
  const lastActiveInTab = useRef(new Map<string, string>());
  useEffect(() => {
    if (tabKey && chatKey && tab?.paneKeys.includes(chatKey)) lastActiveInTab.current.set(tabKey, chatKey);
  }, [chatKey, tabKey, tab]);
  useEffect(() => {
    if (!catalogLoaded || sidebar.loading) return;
    if (Object.values(workbenchState.tabs).every(entry => entry.paneKeys.every(key => nativeSessionKeys.has(key)))) return;
    let cancelled = false;
    void fetchWorkbenchKeys(getToken()).then(keys => {
      if (cancelled) return;
      const listed = new Set(nativeSessionKeys);
      for (const key of keys) if (key.startsWith("websocket:")) listed.add(key);
      updateWorkbenchState(current => current === workbenchState ? reconcileWorkbench(current, listed) : current);
    }).catch(() => { /* A failed read cannot confirm deletion. */ });
    return () => { cancelled = true; };
  }, [catalogLoaded, getToken, nativeSessionKeys, sidebar.loading, updateWorkbenchState, workbenchState]);
  const jumpChat = (key: string) => navigate(chatRoute(key), { animate: false });
  const updateTab = <T,>(fn: (s: typeof workbenchState, k: string, v: T) => typeof workbenchState) =>
    (value: T) => { if (tabKey) updateWorkbenchState(current => fn(current, tabKey, value)); };
  async function createBeside(anchor: ChatSummary | null | undefined, group: string | null) {
    if (!anchor || anchor.kind === "channel" || creatingPaneKey !== null) return;
    if (group) setSearchOpen(false);
    const scope = overrides[anchor.chatId] ?? anchor.workspaceScope ?? fallbackScope ?? null;
    const stillVisiting = beginCreation();
    setCreatingPaneKey(anchor.key);
    try {
      const id = await createChat(scope);
      const result = finishPaneCreation(anchor.key, group, id, latest.current.catalog, stillVisiting());
      if (!result) return;
      updateWorkbenchState(result.update);
      if (!result.focus) return;
      expectSession(result.focus);
      jumpChat(result.focus);
      if (scope) rememberCreatedScope(id, scope);
    } catch (err) {
      const detail = errMsg(err);
      showToast({
        message: t("workbench.addPane"), tone: "error",
        detail: detail.startsWith("workspace_scope_rejected:") ? t("errors.workspaceScopeRejected.body") : detail,
      });
    } finally { setCreatingPaneKey(null); }
  }
  const canSplit = workbench.chrome && !limitReached;
  const workbenchActions = {
    onDetachPane(key: string) {
      if (!tabKey || !tab) return;
      const result = detachActivePane(tabKey, tab.paneKeys, key, chatKey, sessionsByKey);
      if (!result) return;
      updateWorkbenchState(result.update);
      if (result.focus) jumpChat(result.focus);
    },
    addPaneDisabled: creatingPaneKey !== null || limitReached,
    addPaneDisabledLabel: limitReached ? t("workbench.paneLimit", { count: MAX_WORKBENCH_PANES }) : undefined,
    onAddPane() { if (tabKey && canSplit) void createBeside(session, tabKey); },
    onAttachPane(key: string) {
      if (!chatKey || !canSplit || key === chatKey || !nativeSessionKeys.has(key) || !sessionsByKey.has(key) || archivedPaneKeys.has(key)) return;
      setSearchOpen(false);
      updateWorkbenchState(current => addWorkbenchPane(current, chatKey, key));
      jumpChat(key);
    },
    onLayoutChange: updateTab(setWorkbenchLayout),
    onPaneOrderChange: updateTab(setWorkbenchPaneLayoutOrder),
    onSplitRatiosChange: updateTab(setWorkbenchSplitRatios),
  };
  const overviewWorkbench = nav.mobile ? {} : {
    onCreateTab: (key: string) => void createBeside(sessionsByKey.get(key), null),
    onCreateGroup(keys: string[]) {
      const valid = keys.filter(key => nativeSessionKeys.has(key)).slice(0, MAX_WORKBENCH_PANES);
      if (valid.length < 2) return;
      updateWorkbenchState(current => groupPanes(current, valid));
      onSelectSession(valid[0]);
    },
    onAttachPanesToTab: (group: string, keys: string[]) => updateWorkbenchState(current => keys.reduce(
      (value, key) => nativeSessionKeys.has(key) ? attachWorkbenchPane(value, group, key) : value, current)),
    onDetachPaneFromTab: (group: string, key: string) => updateWorkbenchState(c => detachWorkbenchPane(c, group, key)),
    onDissolveTab: (group: string) => updateWorkbenchState(c => dissolveWorkbenchTab(c, group)),
  };
  const onSelectWorkbenchGroup = (key: string) => {
    const visible = workbenchTab(workbenchState, key)?.paneKeys.filter(id => nativeSessionKeys.has(id) && sessionsByKey.has(id));
    if (!visible?.length) return;
    const remembered = lastActiveInTab.current.get(key);
    onSelectSession(remembered && visible.includes(remembered) ? remembered : visible[0]);
  };
  // Overview intelligence & active dialogues
  const empty = !topicSessions.length && !temps.length;
  const emptyError = empty && error !== null && !loading && !sidebar.loading;
  const showHero = (view === "overview" || !temporaryRequested) && Boolean(sessions.length || temps.length
    || archive.archivedKeys.length || (view === "overview" && (loading || sidebar.loading || error !== null)));
  const browsing = (searchOpen && searchMode === "sessions") || view === "overview"
    || (view === "chat" && activeKey === null && showHero);
  const { counts: automationCountsByKey, refresh: refreshAutomationCounts } = useSessionAutomationCounts(
    getToken, topicSessions.length > 0 && localVisible && browsing);
  useEffect(() => {
    if (!sessionsLoaded || sidebar.loading) return;
    const open = new Set(sessions.map(row => row.key));
    for (const key of source.archivedKeys) open.delete(key);
    setIncludeArchived(preferences.show_archived || browsing || Boolean(activeKey && !getTemp(activeKey) && !open.has(activeKey))
      || Object.values(workbenchState.tabs).some(entry => entry.paneKeys.some(key => !open.has(key))));
  }, [activeKey, browsing, getTemp, preferences.show_archived, sessions, sessionsLoaded, setIncludeArchived,
    sidebar.loading, source.archivedKeys, temps, workbenchState]);
  const visibleKey = chatVisible ? activeKey : null;
  const searchProps = useMemo(() => ({
    activeKey: visibleKey, titleOverrides, projectNameOverrides, archivedKeys: archive.archivedKeys,
    runningChatIds, updatedChatIds: Array.from(unread), recoveryChatIds, automationCountsByKey,
    defaultWorkspacePath: fallbackScope?.project_path ?? null,
  }), [archive.archivedKeys, automationCountsByKey, fallbackScope?.project_path, projectNameOverrides, recoveryChatIds,
    runningChatIds, titleOverrides, unread, visibleKey]);
  const intelligence = useMemo(() => buildSessionIntelligence(sidebar.loading ? [] : topicSessions, {
    ...searchProps, paneGroups, pinnedKeys: visiblePins, generalLabel: t("chat.groups.all", { defaultValue: "Topics" }),
    channelLabel: platform => channelPlatformLabel(t, platform), fallbackTitle: t("chat.newChat"),
  }), [paneGroups, searchProps, sidebar.loading, t, topicSessions, visiblePins]);
  const temporaryDialogues = useMemo(() => temps.map((item): TemporaryDialogue => ({
    session: item, title: deriveTemporaryChatTitle(item.preview, t("temporaryChat.title")),
    attention: running.has(item.chatId) ? "running" : "idle",
  })), [temps, t, running]);
  const activeDialogues = useActiveDialogues(client, {
    catalog: intelligence.byKey, temporary: temporaryDialogues, feed, deleting: catalog.deletingKeys,
    archived: archivedPaneKeys, updatedChatIds: unread, visible: visibleSessionKeys, fallbackTitle: t("chat.newChat"),
  });
  const [scope, setScope] = useState<OverviewScope>("all");
  const [heroRequest, setHeroRequest] = useState({ id: 0, expand: false });
  const onScopeChange = useCallback((next: OverviewScope) => {
    setScope(next);
    if (next === "all" || isChannelWorkspace(next.projectId)) return;
    const project = intelligence.projects.find(group => group.project.id === next.projectId)?.project;
    if (!project) return;
    setWorkspaceError(null);
    setDraft(project.isGeneral || !project.path
      ? (fallbackScope ? normalizeWorkspaceScope(fallbackScope) : null)
      : projectScope(project.path, project.name, (draft ?? fallbackScope)?.access_mode));
  }, [draft, fallbackScope, intelligence.projects, setDraft, setWorkspaceError]);
  const prepareHero = useCallback((expand: boolean) => {
    setSearchOpen(false);
    setHeroRequest(({ id }) => ({ id: id + 1, expand }));
  }, [setSearchOpen]);
  const onOpenOverview = useCallback((next?: OverviewScope) => {
    const draftKey = temporaryEnabled ? NEW_TEMPORARY_DRAFT_KEY : NEW_CHAT_DRAFT_KEY;
    prepareHero(Boolean(cachedDraftStore.get(draftKey, !temporaryEnabled)?.text.trim()));
    if (next !== undefined) onScopeChange(next);
    const newChat = (!next || next === "all") && empty && !sidebar.loading && error === null;
    navigate(newChat ? defaultShellRoute() : overviewShellRoute());
  }, [cachedDraftStore, empty, error, temporaryEnabled, navigate, onScopeChange, prepareHero, sidebar.loading]);
  const onNewChatInProject = useCallback((projectPath?: string, projectName?: string) => {
    const path = projectPath?.trim();
    prepareHero(false);
    setTemporaryEnabled(false);
    setDraft(path ? projectScope(path, projectName, fallbackScope?.access_mode) : null);
    setWorkspaceError(null);
    navigate(defaultShellRoute(), { focusComposer: true });
  }, [fallbackScope?.access_mode, navigate, prepareHero, setDraft, setTemporaryEnabled, setWorkspaceError]);
  const inheritedScope = view === "chat" && session && !currentTemp && session.kind !== "channel"
    ? overrides[session.chatId] ?? session.workspaceScope : null;
  const onNewChat = useCallback(
    () => onNewChatInProject(inheritedScope?.project_path, inheritedScope?.project_name),
    [inheritedScope, onNewChatInProject]);
  // Archive & deletion with undo / automation confirmation
  const archiveFallback = useRef<{ hash: string } | null>(null);
  useEffect(() => {
    if (!localVisible || archiveFallback.current?.hash !== window.location.hash) archiveFallback.current = null;
  }, [activeKey, localVisible, view]);
  useEffect(() => () => { archiveFallback.current = null; }, []);
  function navigateForArchive(keys: string[]) {
    const current = readShellRoute();
    if (!localVisible || current.view !== "chat" || !current.activeKey || !keys.includes(current.activeKey)) return;
    const sibling = tab?.paneKeys.find(key => !keys.includes(key) && !archivedPaneKeys.has(key) && sessionsByKey.has(key));
    const project = intelligence.byKey.get(current.activeKey)?.project.id;
    const remaining = activeDialogues.filter(({ key }) => !keys.includes(key) && (sessionsByKey.has(key) || getTemp(key)));
    const related = remaining.filter(({ key }) => project && intelligence.byKey.get(key)?.project.id === project);
    const next = sibling ?? related.find(({ reason }) => reason === "recovery" || reason === "updated")?.key
      ?? related[0]?.key ?? remaining[0]?.key;
    navigate(next ? chatRoute(next) : overviewShellRoute(), { animate: false });
    const fallback = { hash: window.location.hash };
    archiveFallback.current = fallback;
    return () => {
      if (archiveFallback.current === fallback && window.location.hash === fallback.hash) {
        navigate(current, { animate: false, replace: true });
      }
    };
  }
  function onArchiveMany(keys: string[], archived: boolean) {
    if (sidebar.loading && !sidebar.loadError) return;
    const candidates = new Set(keys.filter(key => !isUnsentDraftKey(key)));
    if (!candidates.size) return;
    const batch = archive.start(
      topicSessions.filter(row => candidates.has(row.key)), archived,
      (affected, value) => client.archiveSessions(affected, value),
      () => showToast({ message: t("toast.archiveFailed"), tone: "error", dedupeKey: "archive-failed" }),
      navigateForArchive,
      unsent => { for (const key of source.forgetOptimisticChats(unsent)) cachedDraftStore.delete(key); },
    );
    if (!batch) return;
    const { selected, undo, expire, forward } = batch;
    const count = selected.length;
    const msgKey = archived
      ? (count === 1 ? "toast.archivedSingle" : "toast.archived")
      : (count === 1 ? "toast.unarchivedSingle" : "toast.unarchived");
    const notice: ToastNotice = {
      tone: "success", detail: count === 1 ? titleForSession(selected[0]) : undefined,
      message: t(msgKey, { count }), onExpire: expire, action: { label: t("toast.undo"), run: undo },
    };
    const handle = showToast({ ...notice, tone: "pending", persistent: Boolean(forward) });
    void forward?.then(saved => saved ? handle.update(notice) : handle.dismiss());
  }
  // A blocked delete is visible again, but stays reserved until cancelled or confirmed.
  const pendingDeletes = useRef(new Set<string>()).current;
  const reserveDeletes = (items: SessionDeleteItem[]) => items.filter(({ key }) => {
    const row = latest.current.catalog.sessionsByKey.get(key);
    if (!row || row.kind === "channel" || pendingDeletes.has(key)) return false;
    pendingDeletes.add(key);
    return true;
  });
  const revealDeletes = (keys: ReadonlySet<string> | string[], blocked = false) => {
    if (!blocked) for (const key of keys) pendingDeletes.delete(key);
    setDeletingKeys(current => { const next = new Set(current); for (const key of keys) next.delete(key); return next; });
  };
  type Confirmed = ReadonlyMap<string, string[]>;
  function stageDelete(items: SessionDeleteItem[], confirmed?: Confirmed, retry = false): ToastNotice | void {
    if (!items.length) return;
    const keys = new Set(items.map(row => row.key));
    setDeletingKeys(current => new Set([...current, ...keys]));
    if (retry) return commitDelete(items, confirmed);
    const { catalog: c, panes: p, nav: n } = latest.current;
    const { activeKey: active, view: currentView } = n.route;
    let restore: (() => void) | undefined;
    if (currentView === "chat" && active && keys.has(active)) {
      const listed = c.topicSessions;
      const index = listed.findIndex(row => row.key === active);
      const available = (key: string) => !keys.has(key) && c.sessionsByKey.has(key);
      const fallback = p.tab?.paneKeys.find(available)
        ?? listed.slice(index + 1).find(row => available(row.key))?.key
        ?? listed.slice(0, index).reverse().find(row => available(row.key))?.key;
      restore = n.replaceChat(fallback ?? null, true);
    }
    return {
      message: t(items.length === 1 ? "toast.pendingDeleteSingle" : "toast.pendingDelete", { count: items.length }),
      detail: items.length === 1 ? items[0].label : undefined, tone: "pending",
      action: { label: t("toast.undo"), run: () => { revealDeletes(keys); restore?.(); } },
      onExpire: () => commitDelete(items, confirmed),
    };
  }
  function commitDelete(items: SessionDeleteItem[], confirmed?: Confirmed) {
    const batch = randId();
    const blocked = new Map<string, { item: SessionDeleteItem; jobs: SessionAutomationJob[] }>();
    const failed: SessionDeleteItem[] = [];
    function confirmation(): ToastNotice {
      const groups = [...blocked.values()];
      const count = groups.reduce((sum, group) => sum + group.jobs.length, 0);
      return {
        message: groups.length === 1 ? t("toast.confirmDeleteAutomationsSingle")
          : t("toast.confirmDeleteAutomationsMany", { count: groups.length }),
        tone: "pending", persistent: true, dedupeKey: `delete-blocked-${batch}`,
        details: {
          label: count === 1 ? t("toast.automationCountSingle") : t("toast.automationCount", { count }),
          render: controller => <AutomationDeleteToastDetails groups={groups} onExcludeSession={key => {
            pendingDeletes.delete(key);
            blocked.delete(key);
            if (blocked.size) controller.update(confirmation());
            else controller.dismiss();
          }} />,
        },
        secondaryAction: { label: t("common.cancel"), run: () => {
          for (const key of blocked.keys()) pendingDeletes.delete(key);
          blocked.clear();
        } },
        action: { label: t("chat.delete"), tone: "destructive", run: () => {
          const accepted = [...blocked.values()];
          blocked.clear();
          const ids = new Map(accepted.map(({ item, jobs }) => [item.key, jobs.map(job => job.id)]));
          return stageDelete(accepted.map(group => group.item), ids);
        } },
      };
    }
    const reportFailed = (item: SessionDeleteItem) => {
      failed.push(item);
      showToast({
        message: failed.length === 1 ? t("toast.deleteFailedSingle")
          : t("toast.deleteFailedMany", { count: failed.length }),
        detail: failed.map(row => row.label).join(", "), tone: "error", dedupeKey: `delete-failed-${batch}`,
        action: { label: t("common.retry"), run: () => stageDelete(reserveDeletes(failed.splice(0)), confirmed, true) },
      });
    };
    async function remove(item: SessionDeleteItem) {
      const { key } = item;
      const confirmedAutomationIds = confirmed?.get(key);
      try {
        const result = confirmedAutomationIds
          ? await source.deleteChat(key, { confirmedAutomationIds })
          : await source.deleteChat(key);
        if (result.deleted) { filePreviewStore.delete(key); cachedDraftStore.delete(key); }
        else if (result.blocked_by_automations && result.automations?.length) {
          blocked.set(key, { item, jobs: result.automations });
          showToast(confirmation());
        } else reportFailed(item);
      } catch { reportFailed(item); }
      finally { revealDeletes([key], blocked.has(key)); }
    }
    for (const item of items) void remove(item);
  }
  const onRequestDeleteMany = (requested: SessionDeleteItem[]) => {
    const notice = stageDelete(reserveDeletes(requested));
    if (notice) showToast(notice);
  };
  // Rename topics, tabs & projects
  const renameIntents = useRef(new Map<string, { notice?: ToastController }>());
  const onRequestRename = useCallback(async (key: string, title: string) => {
    if (!nativeSessionKeys.has(key)) return;
    renameIntents.current.get(key)?.notice?.dismiss();
    const intent: { notice?: ToastController } = {};
    renameIntents.current.set(key, intent);
    const isLatest = () => renameIntents.current.get(key) === intent;
    const release = () => { if (isLatest()) renameIntents.current.delete(key); };
    try { await sidebar.rename(key, title); release(); }
    catch {
      if (!isLatest()) return;
      intent.notice = showToast({
        tone: "error", message: t("chat.renameFailed"), detail: title,
        action: { label: t("common.retry"), run: () => { if (isLatest()) void onRequestRename(key, title); } },
        secondaryAction: { label: t("common.dismiss"), run: release },
      });
    }
  }, [nativeSessionKeys, sidebar.rename, showToast, t]);
  const [renameTarget, setRenameTarget] = useState<{
    project: boolean; key: string; label: string; focus: HTMLElement | null; open: boolean;
  } | null>(null);
  const openRenameDialog = useCallback((project: boolean, key: string, label: string) => {
    setRenameTarget({ project, key, label, focus: returnFocus(), open: true });
  }, []);
  const onRequestRenameTab = useCallback((key: string, label: string) => openRenameDialog(false, key, label), [openRenameDialog]);
  const onRequestRenameProject = useCallback((key: string, label: string) => openRenameDialog(true, key, label), [openRenameDialog]);
  const closeRenameDialog = () => setRenameTarget(current => current && { ...current, open: false });
  // Keyboard shortcuts & top-bar navigation toggles
  const { scope: commandScope, commands: localCommands, draft: commandDraft, editing: inlineEditing } = useCommandBindings();
  const shortcutsEnabled = localVisible && view !== "remote";
  const commands: Commands = {
    ...localCommands, newChat: onNewChat, search: () => openSearch("sessions"), shortcuts: () => openSearch("shortcuts"),
    overview: view === "overview" && activeKey ? onBackToChat : onOpenOverview, apps: () => openSettings("apps"),
    channels: () => openSettings("channels"), skills: () => openSettings("skills"),
    automations: () => openSettings("automations"), settings: () => openSettings(), theme: toggle,
  };
  // Unlike a composer draft, an inline edit cannot be restored after leaving the topic.
  if (inlineEditing) for (const id of EDIT_BLOCKED) delete commands[id];
  useEffect(() => {
    if (!shortcutsEnabled) return;
    function handleKeyDown(event: KeyboardEvent) {
      const id = matchShortcut(event);
      if (id) {
        const run = commands[id];
        if (!run) return;
        const editor = editorTarget(event);
        if (event.key === "?" && editor) return;
        if (searchOpen) {
          if (id !== "search" && id !== "shortcuts") return;
          if (searchMode === (id === "search" ? "sessions" : "shortcuts")) setSearchOpen(false);
          else run();
        } else {
          if (hasOpenDialogSurface()) return;
          // The composer takes focus on arrival. Allow topic keys there until a draft starts.
          if (localCommands[id] || id === "shortcuts") {
            if (hasAnyOverlayMounted() || (commandDraft && TOPIC_SHORTCUTS.includes(id))) return;
            if (editor && id !== "shortcuts" && id !== "find" && id !== "focus"
              && (commandDraft || !editor.matches("[data-active-composer] textarea"))) return;
          }
          run();
        }
        event.preventDefault();
        return;
      }
      if (nav.workspace || event.key !== "Escape" || event.defaultPrevented || event.isComposing || event.repeat
        || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey || hasAnyOverlayMounted()
        || editorTarget(event)) return;
      event.preventDefault();
      onBackToChat();
    }
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [commands, commandDraft, shortcutsEnabled, localCommands, onBackToChat, searchMode, searchOpen, setSearchOpen, nav.workspace]);
  // Keyboard shortcuts always open a destination. Clicking its active top-bar item toggles back.
  const toggleSection = (section: SettingsSectionKey) => () => {
    if (!managing && view === shellViewForSettingsSection(section) && (view !== "apps" || settingsSection === section)) {
      onBackToChat();
    } else openSettings(section);
  };
  // Settings, gateway restart & shell chrome
  const { skills, loading: skillsLoading, error: skillsError } = useSkills(getToken);
  const { settingsSnapshot, settingsLoading, setSettingsSnapshot, settingsRefreshGenerationRef: refreshGen } =
    useShellSettings({ client, getToken, view });
  // The thread scopes image error toasts to these handlers.
  const onOpenModelSettings = useCallback(() => openSettings("models"), [openSettings]);
  const onInspectImagePreset = useCallback((name: string) => openSettings("models", `image-input:${name}`), [openSettings]);
  const restartAttempt = useRef<{ started: number; disconnected: boolean } | null>(null);
  const [isRestarting, setIsRestarting] = useState(false);
  const restartChatId = useRef<string | null>(null);
  restartChatId.current = session?.kind === "channel" ? null : session?.chatId ?? null;
  const finishRestart = useCallback(() => {
    restartAttempt.current = null;
    setIsRestarting(false);
    writeStore(() => { localStorage.removeItem(RESTART_STARTED_KEY); localStorage.removeItem(RESTART_ROUTE_KEY); });
  }, []);
  const onRestart = useCallback(function restart() {
    const fail = (detail?: string) => {
      finishRestart();
      showToast({
        message: t("app.restart.failed"), detail: detail || undefined, tone: "error", dedupeKey: "restart-failed",
        action: { label: t("common.retry"), run: restart },
      });
    };
    if (["reconnecting", "closed", "error"].includes(client.status)) return fail(t("connection.closed"));
    const id = restartChatId.current ?? client.defaultChatId;
    if (!id) return fail();
    const next = { started: Date.now(), disconnected: false };
    restartAttempt.current = next;
    setIsRestarting(true);
    rememberRestartRoute();
    writeStore(() => localStorage.setItem(RESTART_STARTED_KEY, String(next.started)));
    void client.sendSystemCommand(id, "/restart").catch(err => {
      if (restartAttempt.current === next && !next.disconnected) fail(errMsg(err));
    });
  }, [client, finishRestart, showToast, t]);
  useEffect(() => {
    let cancelled = false;
    let timer: number | undefined;
    async function reloadSettings(version: number, retries = 3) {
      try {
        const payload = await fetchSettings(getToken(), "", client);
        if (!cancelled && version === refreshGen.current) setSettingsSnapshot(payload);
      } catch {
        if (!cancelled && version === refreshGen.current && retries) {
          timer = window.setTimeout(() => void reloadSettings(version, retries - 1), 250);
        }
      }
    }
    const unsubscribe = client.onStatus(status => {
      const started = readStore(() => Number(localStorage.getItem(RESTART_STARTED_KEY)), 0);
      const current = restartAttempt.current ?? (started ? { started, disconnected: false } : null);
      if (!current) return;
      if (status !== "open") { current.disconnected = true; restartAttempt.current = current; return; }
      const elapsed = Date.now() - current.started;
      if (!current.disconnected && elapsed < 1500) return;
      finishRestart();
      showToast({
        message: t("app.restart.completed", { seconds: (elapsed / 1000).toFixed(1) }),
        tone: "success", dedupeKey: "restart-completed",
      });
      void reloadSettings(++refreshGen.current);
    });
    return () => { cancelled = true; unsubscribe(); window.clearTimeout(timer); };
  }, [client, finishRestart, refreshGen, getToken, setSettingsSnapshot, showToast, t]);
  const onTurnEnd = useDeferredTitleRefresh(currentTemp ? null : session, refresh);
  const [actionsPortalTarget, setActionsHost] = useState<HTMLDivElement | null>(null);
  const [goalPortalTarget, setGoalHost] = useState<HTMLDivElement | null>(null);
  const [searchPresent, setSearchPresent] = useState(false);
  const versionCheck = useVersionCheck();
  const updateFlow = useUpdateFlow();
  const hostChromeInset = isNativeRuntime(settingsSnapshot?.surface ?? settingsSnapshot?.runtime_surface ?? runtimeSurface);
  const availableUpdate = localActive && !hostChromeInset && versionCheck.result?.type === "update"
    && versionCheck.result.latestVersion !== versionCheck.dismissedVersion ? {
      version: versionCheck.result.latestVersion, onDismiss: versionCheck.dismiss,
      onRequestUpdate: updateFlow.open,
      installationMethod: updateFlow.pending ? null : versionCheck.installationMethod,
    } : undefined;
  useEffect(() => client.onRuntimeModelUpdate(onModelNameChange), [client, onModelNameChange]);
  useEffect(() => client.onReady(() => { invalidateToolsCatalog(client); expireSettingsRevisits(client); }), [client]);
  useEffect(() => {
    if (!localActive) return;
    const title = {
      overview: null, chat: session ? headerTitle : null, settings: t("settings.sidebar.title"),
      apps: t("settings.nav.apps", { defaultValue: "Apps" }),
      automations: t("settings.nav.automations", { defaultValue: "Automations" }), remote: t("remote.title"),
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
  const topics = { sessions: topicSessions, titleOverrides };
  const bindScope = shortcutsEnabled ? commandScope : null;
  const common = {
    intelligence, temporarySessions: sidebar.loading ? [] : temps, onNewChat, onNewChatInProject,
    onSelectSession, onRequestRename,
    onCloseTemporaryChat(key: string) {
      if (key === activeKey) setWorkspaceError(null);
      temporary.close(key, key === activeKey ? nav.replaceChat : undefined);
    },
  };
  const hero = workspaceVisible && !chatKey && showHero ? <div
    className={emptyError ? "hidden" : "h-full w-full"} {...inert(emptyError)}>
    <Suspense fallback={<StartupShell embedded surface="overview" />}>
      <MissionControlView {...common} {...overviewWorkbench} request={heroRequest} scope={scope}
        onScopeChange={onScopeChange} refreshAutomationCounts={refreshAutomationCounts} loading={sidebar.loading}
        activeKey={chatKey} onArchiveMany={onArchiveMany} onRequestDeleteMany={onRequestDeleteMany}
        onSelectWorkbenchGroup={onSelectWorkbenchGroup} onTogglePin={catalog.onTogglePin}
        onRequestRenameProject={onRequestRenameProject} onRequestRenameTab={onRequestRenameTab} />
    </Suspense>
  </div> : undefined;
  // Render both the landing thread and native panes at the same reconciliation depth.
  // Only native panes receive workbench portal hosts; the hero keeps its inline composer.
  const renderPane: React.ComponentProps<typeof PaneWorkbench>["renderPane"] = (pane, context) => {
    const native = workbench.chrome;
    const row = native ? sessionsByKey.get(pane.key) : session;
    if (row === undefined) return null;
    const key = native ? pane.key : chatKey;
    const { active: paneActive, ...portals } = context;
    const active = !native || paneActive;
    const visible = native ? chatVisible && active : workspaceVisible;
    const mode = native ? {
      ...portals, composerInputAriaLabel: t("workbench.composerAria", { title: pane.title }),
      emptyComposerVariant: "thread" as const,
    } : {
      hideHeader: false, temporary: temporaryRequested,
      temporaryReadOnly: Boolean(currentTemp?.disconnected), temporaryChatEnabled: temporaryEnabled,
      onTemporaryChatEnabledChange: chatKey ? undefined : (enabled: boolean) => {
        if (!nav.workspace) return;
        setTemporaryEnabled(enabled);
        setWorkspaceError(null);
        if (enabled && view === "overview") navigate(defaultShellRoute());
      },
      heroScrollToTopSignal: heroRequest.id, heroBelowComposer: hero,
    };
    return <ThreadShell {...mode} commandScope={visible ? bindScope : null} {...topics} {...caches}
      onCreateChat={onCreateChat} pendingFirstMessage={pendingFirstMessage}
      onPendingFirstMessageConsumed={onPendingFirstMessageConsumed} {...workspaceFor(row, active)} session={row}
      title={pane.title}
      searchTarget={visible && nav.destination?.key === row?.key ? nav.destination?.target : undefined}
      openingHistoryKey={key === panes.openingHistoryKey ? key : null}
      onNavigationFocus={visible && nav.focus === key ? nav.consumeFocus : undefined}
      onToggleSidebar={() => onOpenOverview()} onForkChat={currentTemp || forkingChatId ? undefined : onForkChat}
      onTurnEnd={active ? onTurnEnd : () => void refresh()} theme={theme} onToggleTheme={toggle} hideSidebarToggle
      hideThemeButton hideHeaderTitle actionsPortalTarget={actionsPortalTarget} goalPortalTarget={goalPortalTarget}
      headerActive={visible} composerActive={visible} settingsSnapshot={settingsSnapshot}
      settingsLoading={settingsLoading} onOpenModelSettings={onOpenModelSettings}
      onInspectImagePreset={onInspectImagePreset}
      onOpenSandboxSettings={target => openSettings("advanced", target)}
      onOpenSubagentChat={currentTemp ? undefined : onOpenSubagentChat} onSelectSession={onSelectSession}
      skills={skills} />;
  };
  const attachableTopics = workbench.chrome ? intelligence.open
    .filter(({ session: row }) => row.kind !== "channel" && !tab?.paneKeys.includes(row.key) && row.key !== activeKey)
    .map(({ session: row, title, project }) => ({ key: row.key, title, projectName: project.name, handle: row.handle })) : undefined;
  const showProgress = chatVisible && workbench.panes.some(
    pane => pane.key === creatingPaneKey || pane.key === `websocket:${forkingChatId}`);
  const embedded = Boolean(managing && remote?.embeddedManagement);
  const back = managing ? () => remote?.closeManagement() : onBackToChat;
  const renamePrefix = renameTarget?.project ? "chat.renameProject" : "workbench.renameGroup";
  return <ThemeProvider theme={theme}>
    <ChannelPairingProvider>
      <StarPrompt ready={localVisible && !loading && !sidebar.loading} />
      <div data-workspace-shell="" className={cn("relative flex h-full w-full flex-col overflow-hidden", hostChromeInset && "host-window-shell")}>
        <WorkspaceCommands.Provider value={bindScope}>
          <WorkspaceTopBar {...common} onTogglePin={catalog.onTogglePin}
            onOpenSearch={() => openSearch("sessions")} onOpenShortcuts={shortcutsEnabled ? commands.shortcuts : undefined}
            onOpenApps={toggleSection("apps")} onOpenSkills={toggleSection("skills")} onOpenChannels={toggleSection("channels")}
            onOpenAutomations={toggleSection("automations")} onOpenSettings={toggleSection("overview")}
            onOpenUpdates={() => openSettings("about")} onSettingsIntent={() => void SettingsView.preload()}
            view={managing ? "remote" : view} activeSettingsSection={settingsSection}
            activeDialogues={activeDialogues} mobile={nav.mobile}
            activeSession={chatKey && !currentTemp ? intelligence.byKey.get(chatKey) ?? null : null}
            activeTemporaryTitle={currentTemp ? headerTitle : null} activeTemporaryKey={currentTemp?.session.key}
            visibleSessionKeys={visibleSessionKeys}
            groupPanes={panes.group.flatMap(row => intelligence.byKey.get(row.key) ?? [])} theme={theme}
            hostChromeInset={hostChromeInset} availableUpdate={availableUpdate}
            onOpenOverview={onOpenOverview} onBackToChat={back} onTogglePinActiveDialogue={feed.togglePin}
            onDetachPane={workbenchActions.onDetachPane}
            onArchiveSession={(key, flag) => onArchiveMany([key], flag)}
            onOverviewIntent={() => void MissionControlView.preload()} onToggleTheme={toggle}
            onThreadActionsHostChange={setActionsHost} onGoalHostChange={setGoalHost} />
        </WorkspaceCommands.Provider>
        {localActive ? <GatewayOfflineBanner client={client} /> : null}
        <div className="relative flex min-h-0 flex-1 w-full overflow-hidden">
          {searchOpen || searchPresent ? <Suspense fallback={null}>
            <SessionSearchDialog {...searchProps} getToken={getToken} open={searchOpen}
              mode={searchMode} onModeChange={openSearch} commands={commands}
              topicTitle={workspaceVisible && session ? headerTitle : undefined}
              onPresenceChange={setSearchPresent} onOpenChange={setSearchOpen} sessions={topicSessions}
              temporarySessions={temps} loading={loading} messageCache={messageCache}
              onSelect={(key, target) => { setSearchOpen(false); onSelectSession(key, target); }} />
          </Suspense> : null}
          <main ref={managementMain} data-theme-surface data-workspace-stage="" {...inert(embedded)}
            className="relative flex h-full min-w-0 flex-1 flex-col overflow-hidden bg-background">
            <div className={cn(LAYER, managing && "hidden")} {...inert(managing)}>
              {nav.pendingLanding && (loading || error === null) && localVisible ? <StartupShell embedded surface="overview" /> : null}
              {nav.mounted && <div className={cn(LAYER, !nav.workspace && "hidden")}>
                <ThreadVisibilityContext.Provider value={workspaceVisible}>
                  <Suspense fallback={<StartupShell embedded surface={view === "overview" ? "overview" : "chat"} existingChat={Boolean(chatKey)} />}>
                    {showProgress && <ThreadToastViewport>
                      <PersistentToast tone="info" icon={<LoadingRing className="size-3.5 shrink-0" />}
                        message={t(creatingPaneKey !== null ? "workbench.addPane" : "message.forkFromHere")} />
                    </ThreadToastViewport>}
                    <PaneWorkbench {...workbench} {...workbenchActions} hideHeaderHost
                      attachableTopics={attachableTopics} renderPane={renderPane} />
                  </Suspense>
                </ThreadVisibilityContext.Provider>
              </div>}
              {!nav.workspace && <div className={LAYER}>
                {view === "remote"
                  ? <LazyRemoteConnectionsPage hostChromeInset={hostChromeInset} onBackToChat={onBackToChat} />
                  : <Suspense fallback={<StartupShell embedded />}>
                    <SettingsView {...nav.settings} isRestarting={isRestarting} onRestart={onRestart} {...topics}
                      themePreference={preference} initialSection={settingsSection} focusTarget={settingsFocus}
                      initialSettings={settingsSnapshot} showSidebar={view === "settings"}
                      mainNavigationExpanded={false} onChangeTheme={setTheme} onBackToChat={onBackToChat}
                      onModelNameChange={onModelNameChange} onSettingsChange={setSettingsSnapshot}
                      skills={skills} skillsLoading={skillsLoading} skillsError={skillsError}
                      onStartAutomationChat={onStartAutomationChat}
                      onLogout={isManagedDesktopWindow() ? undefined : onLogout}
                      onNativeEngineRestart={onNativeEngineRestart} hostChromeInset={false} hideHostSwitcher
                      hideBackButton />
                  </Suspense>}
              </div>}
            </div>
            {managing && !embedded && <div className={LAYER}>
              <LazyRemoteConnectionsPage hostChromeInset={hostChromeInset} onBackToChat={back} />
            </div>}
          </main>
        </div>
        {renameTarget && <Suspense fallback={null}>
          <RenameDialog open={renameTarget.open} title={renameTarget.label} returnFocusTo={renameTarget.focus}
            dialogTitle={t(`${renamePrefix}Title`)} description={t(`${renamePrefix}Description`)}
            placeholder={t(`${renamePrefix}Placeholder`)} allowEmpty={renameTarget.project} onCancel={closeRenameDialog}
            onConfirm={title => {
              if (renameTarget.open) {
                if (renameTarget.project) {
                  sidebar.update(current => {
                    const names = { ...current.project_name_overrides };
                    if (title.trim()) names[renameTarget.key] = title.trim();
                    else delete names[renameTarget.key];
                    return { ...current, project_name_overrides: names };
                  });
                } else updateWorkbenchState(c => renameWorkbenchTab(c, renameTarget.key, title));
              }
              closeRenameDialog();
            }} />
        </Suspense>}
      </div>
    </ChannelPairingProvider>
  </ThemeProvider>;
}
