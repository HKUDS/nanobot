import {
  lazy,
  Suspense,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { ArrowRight, CircleHelp, Eye, EyeOff } from "@/icons";
import { LoadingRing } from "@/components/ui/loading-ring";
import { Trans, useTranslation } from "react-i18next";
import { ChannelPairingProvider } from "@/components/pairing/ChannelPairing";
import { GatewayOfflineBanner } from "@/components/GatewayOfflineBanner";
import { StarPrompt } from "@/components/StarPrompt";
import { WorkspaceTopBar } from "@/components/session/WorkspaceTopBar";
import { RemoteInstances } from "@/components/remote/RemoteInstances";
import { useRemoteConnections } from "@/components/remote/remote-context";
import { LazyRemoteConnectionsPage } from "@/components/remote/LazyRemoteConnectionsPage";
import { matchSidebarShortcut } from "@/lib/sidebar-shortcuts";
import { isChannelChatAlias } from "@/lib/session-identity";
import { invalidateToolsCatalog } from "@/lib/tools-catalog-cache";
import type { SettingsSectionKey } from "@/components/settings/SettingsView";
import { StartupShell } from "@/components/StartupShell";
import type { ComposerDraftStore } from "@/lib/composer-draft";
import { QueuedGuidanceContext } from "@/lib/queued-guidance-presence";
import { LazyThreadShell as ThreadShell, preloadThreadShell } from "@/components/thread/lazy-thread-shell";
import { ThreadVisibilityContext } from "@/hooks/useThreadVisibility";
import { type SettingsExitGuard, type SettingsFocusTarget } from "@/components/settings/contracts";
import {
  RESTART_ROUTE_KEY,
  RESTART_STARTED_KEY,
  changesSettingsSurface,
  defaultShellRoute,
  overviewShellRoute,
  readShellRoute,
  rememberRestartRoute,
  shellRouteKey,
  shellViewForSettingsSection,
  writeShellRoute,
  type ShellRoute,
  type ShellView,
} from "@/shell-route";
import { PaneWorkbench } from "@/components/workbench/PaneWorkbench";
import type { SubagentHandoffMessage } from "@/components/thread/SubagentTasks";
import { transitionSession, type ShellTransitionKind } from "@/components/thread/session-transition";
import {
  MAX_WORKBENCH_PANES,
  addWorkbenchPane,
  attachWorkbenchPane,
  createWorkbenchTab,
  detachWorkbenchPane,
  dissolveWorkbenchTab,
  reconcileWorkbench,
  renameWorkbenchTab,
  setWorkbenchLayout,
  setWorkbenchPaneLayoutOrder,
  setWorkbenchSplitRatios,
  workbenchTab,
  workbenchTabForPane,
  type WorkbenchState,
} from "@/components/workbench/workbench-model";
import { PersistentToast, ThreadToastViewport, ToastProvider, useToast, type ToastController, type ToastNotice } from "@/components/ui/toast";
import { AutomationDeletionProvider } from "@/components/AutomationDeletion";
import { AutomationDeleteToastDetails } from "@/components/AutomationDeleteToastDetails";

import { useLocalGateway } from "@/hooks/useLocalGateway";
import { useSessions } from "@/hooks/useSessions";
import { useOptimisticArchive } from "@/hooks/useOptimisticArchive";
import { useActiveDialogues, useDialogueFeed, type TemporaryDialogue } from "@/hooks/use-active-dialogues";
import { useSessionAutomationCounts } from "@/hooks/useSessionAutomationCounts";
import { useReconnectRuns } from "@/hooks/useReconnectRuns";
import { useDeferredTitleRefresh } from "@/hooks/useDeferredTitleRefresh";
import { useSidebarState } from "@/hooks/useSidebarState";
import { useSkills } from "@/hooks/useSkills";
import { useMediaQuery } from "@/hooks/useMediaQuery";
import { useAppViewport } from "@/hooks/useAppViewport";
import type { SendAttachment, SendOptions } from "@/hooks/useNanobotStream";
import { ThemeProvider, useTheme } from "@/hooks/useTheme";
import { useReadingTypography } from "@/hooks/useReadingTypography";
import { cn } from "@/lib/utils";
import { hasAnyOverlayMounted, hasOpenDialogSurface } from "@/lib/dom-overlays";
import { channelPlatformLabel } from "@/channel-plugins/registry";
import { buildSessionIntelligence, type OverviewScope } from "@/lib/session-intelligence";
import { deriveTitle, displayTitle } from "@/lib/format";
import { BrowserNotifications, useBrowserNotificationLifecycle } from "@/components/BrowserNotifications";
import { switchModelPreset } from "@/lib/switch-model-preset";
import { ThreadMessageCache } from "@/lib/thread-message-cache";
import { FilePreviewStore } from "@/hooks/useFilePreviewState";
import { ClientProvider, useClient } from "@/providers/ClientProvider";
import { BackgroundProvider } from "@/providers/BackgroundProvider";
import { useVersionCheck } from "@/providers/VersionCheckProvider";
import { useUpdateFlow } from "@/providers/UpdateFlowProvider";
import type {
  ChatSummary,
  SessionDeleteItem,
  RuntimeSurface,
  SessionAutomationJob,
  SettingsPayload,
  WorkspaceScopePayload,
  WorkspacesPayload,
} from "@/lib/types";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Dialog, DialogContent, DialogDescription, DialogTitle, DialogTrigger } from "@/components/ui/dialog";
import { HoverHint } from "@/components/ui/hover-hint";
import { fetchSettings, fetchWorkbenchKeys, fetchWorkspaces, type SearchMessageTarget } from "@/lib/api";
import { isManagedDesktopWindow, isNativeRuntime } from "@/lib/runtime";
import { projectNameFromPath, scopeWithAccessMode } from "@/lib/workspace";
import {
  createTemporaryChatSession,
  deriveTemporaryChatTitle,
} from "@/lib/temporary-chat";

const SESSION_UPDATES_STORAGE_KEY = "nanobot-webui.sidebar.session-updates.v1";
let settingsViewLoaded = false;
const loadSettingsView = () => import("@/components/settings/SettingsView").then((module) => {
  settingsViewLoaded = true;
  return module;
});
const SettingsView = lazy(async () => {
  const module = await loadSettingsView();
  return { default: module.SettingsView };
});
const loadMissionControlView = () => import("@/components/session/MissionControlView");
const MissionControlView = lazy(async () => {
  const module = await loadMissionControlView();
  return { default: module.MissionControlView };
});
const LanguageSwitcher = lazy(async () => {
  const module = await import("@/components/LanguageSwitcher");
  return { default: module.LanguageSwitcher };
});
interface NavigationOptions {
  replace?: boolean;
  animate?: boolean;
  viewed?: boolean;
  focusComposer?: boolean;
  searchTarget?: SearchMessageTarget;
}

const SessionSearchDialog = lazy(async () => {
  const module = await import("@/components/SessionSearchDialog");
  return { default: module.SessionSearchDialog };
});
const RenameDialog = lazy(async () => {
  const module = await import("@/components/RenameDialog");
  return { default: module.RenameDialog };
});

function AuthForm({ onSecret, sessionExpired = false }: {
  onSecret: (secret: string, onAuthRejected: () => void) => void;
  sessionExpired?: boolean;
}) {
  const { t } = useTranslation();
  const inputRef = useRef<HTMLInputElement>(null);
  const [value, setValue] = useState("");
  const [passwordVisible, setPasswordVisible] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [helpOpen, setHelpOpen] = useState(false);
  const lastHelpTriggerRef = useRef<HTMLButtonElement | null>(null);
  const [validationError, setValidationError] = useState<"required" | "invalid" | null>(null);
  const helpTitle = t("app.auth.helpTitle");
  const passwordLabel = t("app.auth.label");
  const requiredMessage = t("app.auth.required");
  const invalidMessage = t("app.auth.invalid");
  const errorMessage = validationError === "required" ? requiredMessage
    : validationError === "invalid" ? invalidMessage : null;

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (submitting) return;
    const secret = value.trim();
    if (!secret) {
      setValue("");
      setValidationError("required");
      inputRef.current?.focus();
      return;
    }
    setSubmitting(true);
    onSecret(secret, () => {
      setValue("");
      setPasswordVisible(false);
      setSubmitting(false);
      setValidationError("invalid");
      inputRef.current?.focus();
    });
  };

  return (
    <main className="flex h-full w-full flex-col overflow-y-auto bg-background">
      <div className="mx-5 mt-3.5 flex shrink-0 items-center gap-2 self-end sm:mx-8">
        <Suspense fallback={null}>
          <LanguageSwitcher className="h-8 min-w-0 gap-2 px-3 text-xs" />
        </Suspense>
        <Dialog open={helpOpen} onOpenChange={setHelpOpen}>
          <HoverHint content={helpTitle} side="bottom" align="end">
            <DialogTrigger asChild>
              <Button
                type="button"
                variant="ghost"
                size="icon"
                aria-label={helpTitle}
                onClick={(event) => { lastHelpTriggerRef.current = event.currentTarget; }}
                className="h-11 w-11 rounded-full text-muted-foreground"
              >
                <CircleHelp className="h-[18px] w-[18px]" aria-hidden />
              </Button>
            </DialogTrigger>
          </HoverHint>
          <DialogContent
            className="max-w-md gap-4"
            onCloseAutoFocus={(event) => {
              if (!lastHelpTriggerRef.current) return;
              event.preventDefault();
              lastHelpTriggerRef.current.focus();
            }}
          >
            <DialogTitle className="pe-8 leading-snug">{helpTitle}</DialogTitle>
            <div className="min-w-0 space-y-4 text-sm leading-6 text-muted-foreground">
              <div>
                <DialogDescription className="leading-6">{t("app.auth.helpLoginLink")}</DialogDescription>
                <code className="mt-2 block rounded-compact bg-muted px-3 py-2 font-mono text-xs leading-5 text-foreground [overflow-wrap:anywhere]">
                  nanobot webui --no-open
                </code>
              </div>
              <div className="space-y-2">
                <p>
                  <Trans
                    i18nKey="app.auth.helpConfig"
                    components={{ code: <code className="font-mono text-xs text-foreground [overflow-wrap:anywhere]" /> }}
                  />
                </p>
                <code className="block rounded-compact bg-muted px-3 py-2 font-mono text-xs leading-5 text-foreground [overflow-wrap:anywhere]">
                  channels.websocket.tokenIssueSecret
                </code>
                <p className="text-xs leading-5">
                  <Trans
                    i18nKey="app.auth.helpFallback"
                    components={{ code: <code className="font-mono text-xs text-foreground [overflow-wrap:anywhere]" /> }}
                  />
                </p>
              </div>
            </div>
          </DialogContent>
        </Dialog>
      </div>
      <div className="flex flex-1 shrink-0 items-center justify-center px-4 pb-14 pt-6 sm:px-6 sm:pb-20">
        <section
          aria-labelledby="webui-auth-title"
          className="w-full max-w-[27rem] rounded-modal border border-border/70 bg-muted/55 px-6 pb-6 pt-12 sm:px-12 sm:pb-8 sm:pt-14"
        >
          <div className="text-center">
            <div className="mx-auto mb-7 grid h-24 w-24 place-items-center rounded-full bg-gradient-to-b from-card to-card/35 shadow-[0_16px_28px_hsl(var(--foreground)/0.10)] dark:shadow-[0_16px_28px_rgba(0,0,0,0.28)]">
              <img src="/brand/nanobot_mark.svg" alt="" width={56} height={56}
                draggable={false} className="h-14 w-14 select-none" />
            </div>
            <h1 id="webui-auth-title" className="text-balance text-2xl font-semibold tracking-tight text-foreground">
              {t("app.auth.title")}
            </h1>
            {sessionExpired ? (
              <p role="status" className="mt-2 text-balance text-sm leading-5 text-muted-foreground">
                {t("app.auth.sessionExpired")}
              </p>
            ) : null}
          </div>
          <form onSubmit={handleSubmit} className="mt-8">
            <label htmlFor="webui-access-password" className="sr-only">{passwordLabel}</label>
            <div className="relative">
              <Input
                ref={inputRef}
                id="webui-access-password"
                name="webui-access-password"
                type={passwordVisible ? "text" : "password"}
                autoComplete="current-password"
                placeholder={passwordLabel}
                value={value}
                onChange={(e) => {
                  setValue(e.target.value);
                  setValidationError(null);
                }}
                readOnly={submitting}
                aria-invalid={validationError ? true : undefined}
                aria-describedby={validationError ? "webui-auth-error" : undefined}
                className="h-12 rounded-full border-border bg-background/85 ps-4 pe-14 text-base"
                autoFocus
              />
              <Button
                type="button"
                variant="ghost"
                size="icon"
                disabled={submitting}
                aria-label={t(
                  passwordVisible ? "app.auth.hidePassword" : "app.auth.showPassword",
                )}
                aria-controls="webui-access-password"
                onClick={() => setPasswordVisible((visible) => !visible)}
                className="absolute end-0.5 top-1/2 h-11 w-11 -translate-y-1/2 rounded-full text-muted-foreground hover:text-foreground"
              >
                {passwordVisible ? (
                  <EyeOff className="h-4 w-4" aria-hidden />
                ) : (
                  <Eye className="h-4 w-4" aria-hidden />
                )}
              </Button>
            </div>
            <div className="mt-2 grid px-4 text-[13px] leading-5 text-destructive">
              <span aria-hidden="true" className="invisible col-start-1 row-start-1">{requiredMessage}</span>
              <span aria-hidden="true" className="invisible col-start-1 row-start-1">{invalidMessage}</span>
              {errorMessage ? (
                <p id="webui-auth-error" role="alert" className="col-start-1 row-start-1">{errorMessage}</p>
              ) : null}
            </div>
            <Button type="submit" size="lg" disabled={submitting} aria-busy={submitting || undefined}
              className="relative mt-3 w-full rounded-full px-11">
              {t("app.auth.submit")}
              {submitting ? (
                <LoadingRing className="absolute end-4 h-4 w-4" />
              ) : (
                <ArrowRight className="absolute end-4 h-4 w-4 rtl:rotate-180" aria-hidden />
              )}
            </Button>
          </form>
          <div className="mt-5 text-center">
            <Button
              type="button"
              variant="link"
              size="sm"
              data-testid="auth-inline-help-trigger"
              onClick={(event) => {
                lastHelpTriggerRef.current = event.currentTarget;
                setHelpOpen(true);
              }}
              className="h-auto gap-1.5 px-1 py-1 text-xs text-muted-foreground hover:text-foreground"
            >
              <CircleHelp className="h-3.5 w-3.5 shrink-0" aria-hidden />
              {helpTitle}
            </Button>
          </div>
        </section>
      </div>
    </main>
  );
}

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

function normalizeWorkspaceScope(scope: WorkspaceScopePayload): WorkspaceScopePayload {
  const accessMode = scope.access_mode === "restricted" ? "restricted" : "full";
  return {
    ...scope,
    project_name: scope.project_name ?? projectNameFromPath(scope.project_path),
    access_mode: accessMode,
    restrict_to_workspace: accessMode === "restricted",
  };
}

function prefetchChat() {
  const route = readShellRoute();
  if (route.view === "chat" && !route.landing) {
    preloadThreadShell();
    if (route.activeKey) {
      void import("@/components/MarkdownTextRenderer");
    }
  } else if (route.view === "overview" || route.landing) {
    void loadMissionControlView();
  }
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
    return <AuthForm onSecret={bootstrapWithSecret} sessionExpired={state.reason === "expired"} />;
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
  const showToast = useToast()!; // App always renders Shell inside ToastProvider.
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
  const remoteConnectionsRef = useRef(remoteConnections);
  remoteConnectionsRef.current = remoteConnections;
  const { client, getToken } = useClient();
  useReconnectRuns(client, getToken);
  const initialRouteRef = useRef<ShellRoute | null>(null);
  if (!initialRouteRef.current) initialRouteRef.current = readShellRoute();
  const lastAppliedRouteKeyRef = useRef(shellRouteKey(initialRouteRef.current));
  const [includeArchived, setIncludeArchived] = useState(
    () => initialRouteRef.current!.view === "overview",
  );
  const {
    sessions,
    loading,
    archivedKeys: serverArchivedKeys,
    archivesLoaded,
    error: sessionsError,
    refresh,
    createChat,
    forkChat,
    deleteChat,
    forgetOptimisticChats,
  } = useSessions(includeArchived);
  // Failed reads retain an empty list or partial reload cache, not proof of deletion.
  const sessionsLoaded = !loading && sessionsError === null;
  const catalogLoaded = sessionsLoaded && archivesLoaded;
  const {
    state: sidebarState,
    loading: sidebarStateLoading,
    loadError: sidebarStateLoadError,
    retryLoad: retrySidebarStateLoad,
    saveError: sidebarStateSaveError,
    retrySave: retrySidebarStateSave,
    update: updateSidebarState,
    updateConfirmed: saveSidebarState,
    rename: saveSessionTitle,
  } =
    useSidebarState(sessions, catalogLoaded);
  useEffect(() => {
    if (!localActive || !sessionsError || loading) return;
    const controller = showToast({
      message: t("app.error.sessionsLoadFailed"),
      detail: sessionsError,
      tone: "error",
      persistent: true,
      dedupeKey: "sessions-load-failed",
      action: {
        label: t("common.retry"),
        run: () => {
          void refresh();
        },
      },
    });
    return () => controller.dismiss();
  }, [loading, localActive, refresh, sessionsError, showToast, t]);
  useEffect(() => {
    if (!localActive || !sidebarStateLoadError) return;
    const controller = showToast({
      message: t("app.error.sidebarStateLoadFailed"),
      detail: sidebarStateLoadError,
      tone: "error",
      persistent: true,
      dedupeKey: "sidebar-state-load-failed",
      action: {
        label: t("common.retry"),
        run: () => {
          retrySidebarStateLoad();
        },
      },
    });
    return () => controller.dismiss();
  }, [localActive, retrySidebarStateLoad, showToast, sidebarStateLoadError, t]);
  useEffect(() => {
    if (!localActive || !sidebarStateSaveError) return;
    const controller = showToast({
      message: t("app.error.sidebarStateSaveFailed"),
      detail: sidebarStateSaveError,
      tone: "error",
      persistent: true,
      dedupeKey: "sidebar-state-save-failed",
      action: {
        label: t("common.retry"),
        run: () => {
          retrySidebarStateSave();
        },
      },
    });
    return () => controller.dismiss();
  }, [localActive, retrySidebarStateSave, showToast, sidebarStateSaveError, t]);
  const [activeKey, setActiveKey] = useState<string | null>(
    initialRouteRef.current.activeKey,
  );
  const [view, setView] = useState<ShellView>(initialRouteRef.current.view);
  const [pendingLanding, setPendingLanding] = useState(Boolean(initialRouteRef.current.landing));
  const [chatVisited, setChatVisited] = useState(false);
  const [blankRestoreRevision, setBlankRestoreRevision] = useState(0);
  const renderChat = view === "chat" && !pendingLanding;
  useEffect(() => {
    if (renderChat) setChatVisited(true);
  }, [renderChat]);
  useEffect(() => {
    // Normalize legacy links while retaining their return destination in history.
    if (new URLSearchParams(window.location.hash.split("?")[1]).has("chat")) {
      writeShellRoute(initialRouteRef.current!, true);
    }
  }, []);
  const [temporarySessions, setTemporarySessions] = useState<Record<string, ChatSummary>>({});
  const pendingTemporaryDiscardsRef = useRef(new Map<string, { session: ChatSummary; wasDisconnected: boolean }>());
  const [disconnectedTemporaryKeys, setDisconnectedTemporaryKeys] = useState<Set<string>>(() => new Set());
  const disconnectedTemporaryKeysRef = useRef(disconnectedTemporaryKeys);
  disconnectedTemporaryKeysRef.current = disconnectedTemporaryKeys;
  const disconnectedTemporaryToastRef = useRef<ToastController | null>(null);
  const [temporaryChatEnabled, setTemporaryChatEnabled] = useState(false);
  const [settingsInitialSection, setSettingsInitialSection] =
    useState<SettingsSectionKey>(initialRouteRef.current.settingsSection);
  const [settingsFocus, setSettingsFocus] = useState<SettingsFocusTarget | undefined>(initialRouteRef.current.settingsFocus);
  const [topBarThreadActionsHost, setTopBarThreadActionsHost] = useState<HTMLDivElement | null>(null);
  const [topBarGoalHost, setTopBarGoalHost] = useState<HTMLDivElement | null>(null);
  const [overviewScope, setOverviewScope] = useState<OverviewScope>("all");
  const [sessionSearchOpen, setSessionSearchOpen] = useState(false);
  const [sessionSearchPresent, setSessionSearchPresent] = useState(false);
  const mobileWorkbench = useMediaQuery("(max-width: 767px)");
  const workbenchState = sidebarState.workbench;
  const updateWorkbenchState = useCallback((
    updater: (current: WorkbenchState) => WorkbenchState,
  ) => {
    void updateSidebarState((current) => {
      const next = updater(current.workbench);
      return next === current.workbench ? current : { ...current, workbench: next };
    });
  }, [updateSidebarState]);
  const lastActivePaneByTabRef = useRef(new Map<string, string>());
  const [creatingPaneKey, setCreatingPaneKey] = useState<string | null>(null);
  const creatingPane = creatingPaneKey !== null;
  const [forkingChatId, setForkingChatId] = useState<string | null>(null);
  // Creation replies may populate the catalog, but only the initiating visit may navigate.
  const creationNavigation = useRef(0);
  useEffect(() => () => { creationNavigation.current++; }, [localActive, managingConnections]);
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
  const [pendingTabRename, setPendingTabRename] = useState<{
    key: string;
    label: string;
    returnFocus: HTMLElement | null;
  } | null>(null);
  const lastTabRenameRef = useRef<{ key: string; label: string; returnFocus: HTMLElement | null } | null>(null);
  if (pendingTabRename) lastTabRenameRef.current = pendingTabRename;
  const [pendingProjectRename, setPendingProjectRename] = useState<{
    key: string;
    label: string;
    returnFocus: HTMLElement | null;
  } | null>(null);
  const lastProjectRenameRef = useRef<{ key: string; label: string; returnFocus: HTMLElement | null } | null>(null);
  if (pendingProjectRename) lastProjectRenameRef.current = pendingProjectRename;
  const restartAttemptRef = useRef(0);
  const restartSawDisconnectRef = useRef(false);
  const restartStartedAtRef = useRef(0);
  const [isRestarting, setIsRestarting] = useState(false);
  const { runStore } = client;
  const runningChatIdList = useSyncExternalStore(runStore.subscribeActive, runStore.getActiveSnapshot);
  const [updatedChatIds, setUpdatedChatIds] = useState<Set<string>>(readSessionUpdateChatIds);
  const [workspaces, setWorkspaces] = useState<WorkspacesPayload | null>(null);
  const { skills, loading: skillsLoading, error: skillsError } = useSkills(getToken);
  const [settingsSnapshot, setSettingsSnapshot] = useState<SettingsPayload | null>(null);
  const [settingsLoading, setSettingsLoading] = useState(true);
  const settingsSnapshotRef = useRef(settingsSnapshot);
  settingsSnapshotRef.current = settingsSnapshot;
  const settingsOwnsSnapshot = view === "settings" || view === "apps" || view === "automations";
  const settingsRefreshGenerationRef = useRef(0);
  const [pendingAutomationMessage, setPendingAutomationMessage] = useState<{
    id: string;
    chatId: string;
    content: string;
    images?: SendAttachment[];
    options?: SendOptions;
  } | null>(null);
  const settingsExitGuardRef = useRef<SettingsExitGuard | null>(null);
  const currentShellRouteRef = useRef<ShellRoute>({ view, activeKey, settingsSection: settingsInitialSection });
  currentShellRouteRef.current = {
    view, activeKey, settingsSection: settingsInitialSection,
    settingsFocus,
    temporary: Boolean(activeKey && temporarySessions[activeKey]),
  };
  const registerSettingsExitGuard = useCallback((guard: SettingsExitGuard | null) => {
    settingsExitGuardRef.current = guard;
  }, []);
  const [workspaceError, setWorkspaceError] = useState<string | null>(null);
  const [draftWorkspaceScope, setDraftWorkspaceScope] =
    useState<WorkspaceScopePayload | null>(null);
  const [workspaceOverrides, setWorkspaceOverrides] =
    useState<Record<string, WorkspaceScopePayload>>({});
  // Pending selections are presentation only, never used to build a send or file request.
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
  const temporarySessionsRef = useRef<Record<string, ChatSummary>>({});
  const effectiveRuntimeSurface =
    settingsSnapshot?.surface ?? settingsSnapshot?.runtime_surface ?? runtimeSurface;
  const showHostChrome = isNativeRuntime(effectiveRuntimeSurface);
  const activeTemporarySession = activeKey ? temporarySessions[activeKey] ?? null : null;
  const temporaryChatId = activeTemporarySession?.chatId ?? null;
  const temporaryChatActive = temporaryChatId !== null;
  const temporaryChatRequested = temporaryChatActive || temporaryChatEnabled;
  const temporarySessionList = useMemo(
    () => Object.values(temporarySessions).sort((a, b) => (
      Date.parse(b.createdAt ?? "") - Date.parse(a.createdAt ?? "")
    )),
    [temporarySessions],
  );
  const { counts: automationCountsByKey, refresh: refreshAutomationCounts } = useSessionAutomationCounts(
    getToken, topicSessions.length > 0 && localActive && !managingConnections && (view === "overview" || sessionSearchOpen),
  );

  const temporaryChatIds = useMemo(
    () => temporarySessionList.map((session) => session.chatId),
    [temporarySessionList],
  );
  // Pane shells can unmount during navigation. Keep replay state for this app
  // session, pinning temporary chats because they cannot reload disk history.
  const retainedTemporaryChatIdsRef = useRef(new Set<string>());
  const [filePreviewStore] = useState(() => new FilePreviewStore());
  const [threadMessageCache] = useState(() => new ThreadMessageCache(
    (key) => retainedTemporaryChatIdsRef.current.has(key),
  ));
  useEffect(() => {
    const retained = new Set([
      ...temporaryChatIds,
      ...[...pendingTemporaryDiscardsRef.current.values()].map((entry) => entry.session.chatId),
    ]);
    for (const chatId of retainedTemporaryChatIdsRef.current) {
      if (!retained.has(chatId)) {
        threadMessageCache.delete(chatId);
        filePreviewStore.delete(`websocket:${chatId}`);
        draftStore.delete(`websocket:${chatId}`);
      }
    }
    retainedTemporaryChatIdsRef.current = retained;
  }, [temporaryChatIds, threadMessageCache, filePreviewStore, draftStore]);

  const dialogueFeed = useDialogueFeed(client);
  const { recordView, togglePin: toggleActiveDialoguePin } = dialogueFeed;
  const recordRouteView = useCallback((route: ShellRoute) => {
    if (route.view === "chat" && route.activeKey && !archivedPaneKeys.has(route.activeKey)) {
      recordView(route.activeKey, Boolean(route.temporary || temporarySessionsRef.current[route.activeKey]));
    }
  }, [archivedPaneKeys, recordView]);
  const [searchDestination, setSearchDestination] = useState<{ key: string; target: SearchMessageTarget } | null>(null);
  const [composerFocusTarget, setComposerFocusTarget] = useState<string | null>();
  const consumeComposerFocus = useCallback(() => setComposerFocusTarget(undefined), []);
  const commitNavigation = useCallback((route: ShellRoute, options?: NavigationOptions) => {
    setSearchDestination(options?.searchTarget && route.activeKey ? { key: route.activeKey, target: { ...options.searchTarget } } : null);
    setComposerFocusTarget(options?.focusComposer ? route.activeKey : undefined);
    creationNavigation.current++;
    if (options?.viewed) recordRouteView(route);
    // The visible sidebar always belongs to its existing host. Navigation
    // dismisses global management without switching to a different host.
    if (remoteConnectionsRef.current?.managing) remoteConnectionsRef.current.closeManagement();
    setActiveKey(route.activeKey);
    setView(route.view);
    setSettingsInitialSection(route.settingsSection);
    setSettingsFocus(route.settingsFocus);
    const normalizedRoute: ShellRoute = {
      ...route,
      temporary: route.temporary || Boolean(route.activeKey && temporarySessionsRef.current[route.activeKey]),
    };
    lastAppliedRouteKeyRef.current = shellRouteKey(normalizedRoute);
    writeShellRoute(normalizedRoute, options?.replace);
  }, [recordRouteView]);
  const changesVisibleSession = useCallback((current: ShellRoute, next: ShellRoute) => {
    if (current.view !== "chat" || next.view !== "chat" || current.activeKey === next.activeKey) return false;
    if (mobileWorkbench || !current.activeKey || !next.activeKey) return true;
    return workbenchTabForPane(workbenchState, current.activeKey).tabKey
      !== workbenchTabForPane(workbenchState, next.activeKey).tabKey;
  }, [mobileWorkbench, workbenchState]);
  const shellTransitionFor = useCallback((current: ShellRoute, next: ShellRoute): ShellTransitionKind | null => {
    if (changesVisibleSession(current, next)) return "session";
    if (current.view === next.view) return null;
    if (!settingsViewLoaded && (next.view === "settings" || next.view === "apps" || next.view === "automations")) {
      return null;
    }
    if (next.view === "settings") return "enter-settings";
    if (current.view === "settings") return "exit-settings";
    return "switch-view";
  }, [changesVisibleSession]);
  const navigate = useCallback(
    (route: ShellRoute, options?: NavigationOptions) => {
      creationNavigation.current++;
      setPendingLanding(false);
      const current = currentShellRouteRef.current;
      const transitionKind = shellTransitionFor(current, route);
      const leave = () => transitionSession(
        () => commitNavigation(route, options),
        options?.animate !== false && transitionKind !== null,
        transitionKind ?? "session",
      );
      if (changesSettingsSurface(current, route) && settingsExitGuardRef.current) {
        settingsExitGuardRef.current(leave, { promptRestart: current.view !== route.view });
      } else leave();
    },
    [commitNavigation, shellTransitionFor],
  );

  useEffect(() => {
    const applyRoute = () => {
      const route = readShellRoute();
      const targetKey = shellRouteKey(route);
      if (targetKey === lastAppliedRouteKeyRef.current) return;
      const current = currentShellRouteRef.current;
      if (changesSettingsSurface(current, route) && settingsExitGuardRef.current) {
        writeShellRoute(current, false);
        settingsExitGuardRef.current(() => {
          lastAppliedRouteKeyRef.current = targetKey;
          setSearchDestination(null);
          creationNavigation.current++;
          setPendingLanding(Boolean(route.landing));
          if (route.view === "remote") setSessionSearchOpen(false);
          recordRouteView(route);
          setActiveKey(route.activeKey);
          setView(route.view);
          setSettingsInitialSection(route.settingsSection);
          setSettingsFocus(route.settingsFocus);
          writeShellRoute(route, true);
          setWorkspaceError(null);
          if (route.view === "chat" && !route.activeKey) setDraftWorkspaceScope(null);
        }, { promptRestart: current.view !== route.view });
        return;
      }
      lastAppliedRouteKeyRef.current = targetKey;
      setSearchDestination(null);
      creationNavigation.current++;
      setPendingLanding(Boolean(route.landing));
      if (route.view === "remote") setSessionSearchOpen(false);
      const transitionKind = shellTransitionFor(current, route);
      transitionSession(() => {
        recordRouteView(route);
        setActiveKey(route.activeKey);
        setView(route.view);
        setSettingsInitialSection(route.settingsSection);
        setSettingsFocus(route.settingsFocus);
        setWorkspaceError(null);
        if (route.view === "chat" && !route.activeKey) {
          setDraftWorkspaceScope(null);
        }
      }, transitionKind !== null, transitionKind ?? "session");
    };
    window.addEventListener("hashchange", applyRoute);
    window.addEventListener("popstate", applyRoute);
    return () => {
      window.removeEventListener("hashchange", applyRoute);
      window.removeEventListener("popstate", applyRoute);
    };
  }, [recordRouteView, shellTransitionFor]);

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

  useEffect(() => {
    if (settingsOwnsSnapshot || settingsSnapshotRef.current !== null) {
      setSettingsLoading(false);
      return;
    }
    let cancelled = false;
    const requestGeneration = settingsRefreshGenerationRef.current;
    setSettingsLoading(true);
    fetchSettings(getToken(), "", client)
      .then((payload) => {
        if (!cancelled && requestGeneration === settingsRefreshGenerationRef.current) {
          setSettingsSnapshot(payload);
        }
      })
      .catch(() => {
        if (!cancelled && requestGeneration === settingsRefreshGenerationRef.current) {
          setSettingsSnapshot(null);
        }
      })
      .finally(() => {
        if (!cancelled) setSettingsLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [client, getToken, settingsOwnsSnapshot]);

  useEffect(() => {
    writeSessionUpdateChatIds(updatedChatIds);
  }, [updatedChatIds]);

  useEffect(() => client.onReady(() => invalidateToolsCatalog(client)), [client]);

  const activeSession = useMemo<ChatSummary | null>(() => {
    if (!activeKey) return null;
    if (temporarySessions[activeKey]) return temporarySessions[activeKey];
    return topicSessions.find((s) => s.key === activeKey) ?? null;
  }, [topicSessions, activeKey, temporarySessions]);
  const activeTabMatch = useMemo(() => (
    activeKey && activeSession?.kind !== "channel" && !temporarySessions[activeKey]
      ? workbenchTabForPane(workbenchState, activeKey)
      : null
  ), [activeKey, activeSession?.kind, temporarySessions, workbenchState]);
  const activeTabKey = activeTabMatch?.tabKey ?? null;
  const activeTabState = activeTabMatch?.tab ?? null;
  const activePaneSession = activeSession;
  useEffect(() => {
    if (!activeTabKey || !activeKey || !activeTabState?.paneKeys.includes(activeKey)) return;
    lastActivePaneByTabRef.current.set(activeTabKey, activeKey);
  }, [activeKey, activeTabKey, activeTabState]);
  const runningChatIds = useMemo(() => new Set(runningChatIdList), [runningChatIdList]);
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
  const [openingHistoryKey, setOpeningHistoryKey] = useState(() =>
    chatVisible && !remoteConnections?.embeddedManagement && !initialRouteRef.current?.temporary
      && !activeSession && activeKey?.startsWith("websocket:") ? activeKey : null);
  // A cold deep link can turn out to be a secondary pane. Keep its React identity even after tab discovery.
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
    // Keep fetching the archived row until the server also sees the open chat as restored.
    const archived = new Set(serverArchivedKeys);
    const validKeys = new Set(sessions.map((session) => session.key));
    const active = (key: string) => validKeys.has(key) && !archived.has(key);
    const missingPane = Object.values(workbenchState.tabs).some(({ paneKeys }) => !paneKeys.every(active));
    setIncludeArchived(sidebarState.view.show_archived || sessionSearchOpen || view === "overview" || missingPane
      || Boolean(activeKey && !temporarySessions[activeKey] && !active(activeKey)));
  }, [activeKey, serverArchivedKeys, sessionSearchOpen, sessions, sessionsLoaded, sidebarState.view.show_archived,
    sidebarStateLoading, temporarySessions, view, workbenchState]);

  useEffect(() => {
    if (!catalogLoaded || sidebarStateLoading) return;
    if (Object.values(workbenchState.tabs).every(tab => tab.paneKeys.every(key => nativeSessionKeys.has(key)))) return;
    // Other windows' unsent panes are not in the session list. Confirm before pruning shared layout.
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
    // WebKit can commit the route before useSessions' optimistic insert.
    // Keep that just-created destination valid until the session list catches up.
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
      }, { animate: false });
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
      }, { animate: false });
      return nextSession.chatId;
    },
    [client, navigate],
  );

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

  const onNewChatInProject = useCallback((projectPath?: string, projectName?: string) => {
    const path = projectPath?.trim();
    const accessMode = workspaces?.default_scope.access_mode ?? "restricted";
    navigate(defaultShellRoute(), { focusComposer: true });
    setTemporaryChatEnabled(false);
    setDraftWorkspaceScope(path ? normalizeWorkspaceScope({
      project_path: path, project_name: projectName, access_mode: accessMode,
    }) : null);
    setWorkspaceError(null);
    setSessionSearchOpen(false);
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
    // Overview normally keeps the composer mounted; this one has been dismissed.
    setChatVisited(false);
    setDraftWorkspaceScope(null);
    navigate(overviewShellRoute(null), { animate: false });
    const undo = () => {
      if (draftStore.get(key, true)) {
        // Leave the newer start page alone; the dismissed draft gets its own topic.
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
      // The start page may already be mounted with an empty composer.
      setBlankRestoreRevision((revision) => revision + 1);
      setTemporaryChatEnabled(false);
      setDraftWorkspaceScope(activeWorkspaceScope);
      setWorkspaceError(null);
      navigate(defaultShellRoute(), { animate: false });
    };
    showToast(undoNotice(t("toast.archivedSingle"), undo));
  };

  const onTemporaryChatEnabledChange = useCallback((enabled: boolean) => {
    if (view !== "chat" || activeKey) return;
    setTemporaryChatEnabled(enabled);
    setWorkspaceError(null);
  }, [activeKey, view]);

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

    if (!needsUndo) {
      client.discardTemporaryChat(session.chatId);
    }
    let fallbackHash: string | null = null;
    if (wasActive) {
      setWorkspaceError(null);
      // Closing invalidates the source session immediately. Commit its replacement
      // in the same batch rather than leaving cleanup an invalid active route
      // while a view-transition capture is pending.
      navigate({
        view: "chat",
        activeKey: remaining[0]?.key ?? null,
        settingsSection: "overview",
        ...(remaining[0] ? { temporary: true } : {}),
      }, { replace: true, animate: false });
      fallbackHash = window.location.hash;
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

  const onTogglePin = useCallback((key: string) => {
    updateSidebarState(current => ({ ...current, pinned_keys: current.pinned_keys.includes(key)
      ? current.pinned_keys.filter(pin => pin !== key) : [...current.pinned_keys, key] }));
  }, [updateSidebarState]);

  type RenameIntent = { notice?: ToastController };
  const renameIntents = useRef(new Map<string, RenameIntent>());
  const onRequestRename = useCallback(async (key: string, title: string) => {
    if (!nativeSessionKeys.has(key)) return;
    renameIntents.current.get(key)?.notice?.dismiss();
    const intent: RenameIntent = {};
    renameIntents.current.set(key, intent);
    const isLatest = () => renameIntents.current.get(key) === intent;
    const release = () => { if (isLatest()) renameIntents.current.delete(key); };
    try {
      await saveSessionTitle(key, title);
      release();
    } catch {
      if (!isLatest()) return;
      intent.notice = showToast({
        tone: "error", message: t("chat.renameFailed"), detail: title,
        action: { label: t("common.retry"), run: () => { if (isLatest()) void onRequestRename(key, title); } },
        secondaryAction: { label: t("common.dismiss"), run: release },
      });
    }
  }, [nativeSessionKeys, saveSessionTitle, showToast, t]);

  const captureDialogReturnFocus = useCallback((): HTMLElement | null => {
    const active = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const menu = active?.closest<HTMLElement>('[role="menu"]');
    if (menu?.id) {
      for (const candidate of document.querySelectorAll<HTMLElement>("[aria-controls]")) {
        if (candidate.getAttribute("aria-controls") === menu.id) return candidate;
      }
    }
    const openTrigger = document.querySelector<HTMLElement>('[aria-haspopup="menu"][aria-expanded="true"]');
    if (openTrigger) return openTrigger;
    return active && active !== document.body ? active : null;
  }, []);

  const onRequestRenameTab = useCallback((key: string, label: string) => {
    setPendingTabRename({ key, label, returnFocus: captureDialogReturnFocus() });
  }, [captureDialogReturnFocus]);

  const onConfirmTabRename = useCallback((title: string) => {
    if (!pendingTabRename) return;
    updateWorkbenchState((current) => (
      renameWorkbenchTab(current, pendingTabRename.key, title)
    ));
    setPendingTabRename(null);
  }, [pendingTabRename, updateWorkbenchState]);

  const onRequestRenameProject = useCallback((key: string, label: string) => {
    setPendingProjectRename({ key, label, returnFocus: captureDialogReturnFocus() });
  }, [captureDialogReturnFocus]);

  const onConfirmProjectRename = useCallback(
    (title: string) => {
      if (!pendingProjectRename) return;
      const key = pendingProjectRename.key;
      setPendingProjectRename(null);
      void updateSidebarState((current) => {
        const projectNameOverrides = { ...current.project_name_overrides };
        const cleaned = title.trim();
        if (cleaned) {
          projectNameOverrides[key] = cleaned;
        } else {
          delete projectNameOverrides[key];
        }
        return {
          ...current,
          project_name_overrides: projectNameOverrides,
        };
      });
    },
    [pendingProjectRename, updateSidebarState],
  );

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

  const onOpenOverview = useCallback((scope?: OverviewScope) => {
    setSessionSearchOpen(false);
    if ((scope === undefined || scope === "all") && !sidebarStateLoading && sessionsError === null && topicSessions.length === 0 && temporarySessionList.length === 0) {
      navigate({ view: "chat", activeKey: null, settingsSection: "overview" });
      return;
    }
    if (scope !== undefined) setOverviewScope(scope);
    navigate(overviewShellRoute(activeKey));
  }, [activeKey, navigate, sessionsError, sidebarStateLoading, temporarySessionList.length, topicSessions.length]);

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
      // A late success still belongs to the original group, not the current view.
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

  const onOpenSettings = useCallback((section: SettingsSectionKey = "overview") => {
    setSessionSearchOpen(false);
    navigate({ view: shellViewForSettingsSection(section), activeKey, settingsSection: section });
  }, [activeKey, navigate]);

  const onSettingsIntent = useCallback(() => {
    void loadSettingsView();
  }, []);

  const onOpenModelSettings = useCallback(() => {
    onOpenSettings("models");
  }, [onOpenSettings]);
  const onInspectImagePreset = useCallback((name: string) => {
    setSessionSearchOpen(false);
    navigate({ view: "settings", activeKey, settingsSection: "models", settingsFocus: `image-input:${name}` });
  }, [activeKey, navigate]);
  const onOpenSandboxSettings = useCallback((target: SettingsFocusTarget) => {
    setSessionSearchOpen(false);
    navigate({ view: "settings", activeKey, settingsSection: "advanced", settingsFocus: target });
  }, [activeKey, navigate]);

  const onOpenApps = useCallback(() => {
    setSessionSearchOpen(false);
    navigate({ view: "apps", activeKey, settingsSection: "apps" });
  }, [activeKey, navigate]);

  const onOpenAutomations = useCallback(() => {
    setSessionSearchOpen(false);
    navigate({ view: "automations", activeKey, settingsSection: "automations" });
  }, [activeKey, navigate]);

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

  useEffect(() => {
    const actions = {
      newChat: onNewChat,
      search: () => setSessionSearchOpen((open) => !open),
      overview: () => {
        if (view === "overview" && activeKey) onBackToChat();
        else onOpenOverview();
      },
      apps: onOpenApps,
      automations: onOpenAutomations,
      settings: () => onOpenSettings(),
    };
    const handleKeyDown = (event: globalThis.KeyboardEvent) => {
      if (!localActive) return;
      const action = matchSidebarShortcut(event);
      if (!action) return;
      if (managingConnections || view === "remote") return;
      if (hasOpenDialogSurface()) {
        if (action === "search" && sessionSearchOpen) {
          event.preventDefault();
          setSessionSearchOpen(false);
        }
        return;
      }
      event.preventDefault();
      actions[action]();
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [activeKey, localActive, managingConnections, onBackToChat, onNewChat, onOpenApps, onOpenAutomations, onOpenOverview, onOpenSettings, sessionSearchOpen, view]);

  // Allow Escape to return to chat from secondary surfaces (Settings, Apps, Automations).
  useEffect(() => {
    if (!localActive || managingConnections || view === "chat" || view === "overview" || view === "remote") return;
    const handleEscape = (event: globalThis.KeyboardEvent) => {
      if (
        event.key !== "Escape"
        || event.defaultPrevented
        || event.isComposing
        || event.repeat
        || event.altKey
        || event.ctrlKey
        || event.metaKey
        || event.shiftKey
        || hasAnyOverlayMounted()
      ) return;
      const target = event.target instanceof HTMLElement ? event.target : null;
      if (target && (target.tagName === "INPUT" || target.tagName === "TEXTAREA" || target.tagName === "SELECT" || target.isContentEditable)) {
        return;
      }
      event.preventDefault();
      onBackToChat();
    };
    window.addEventListener("keydown", handleEscape);
    return () => window.removeEventListener("keydown", handleEscape);
  }, [localActive, managingConnections, onBackToChat, view]);

  const onSettingsSectionChange = useCallback(
    (section: SettingsSectionKey) => {
      const route = { view: shellViewForSettingsSection(section), activeKey, settingsSection: section };
      // The page has completed or retained its outgoing drafts for in-page transitions.
      if (currentShellRouteRef.current.view === route.view) commitNavigation(route);
      else navigate(route);
    },
    [activeKey, commitNavigation, navigate],
  );

  const clearRestartStorage = useCallback(() => {
    try {
      window.localStorage.removeItem(RESTART_STARTED_KEY);
      window.localStorage.removeItem(RESTART_ROUTE_KEY);
    } catch {
      // ignore storage errors
    }
  }, []);

  const onRestartRef = useRef<() => void>(() => {});
  const onRestart = useCallback(() => {
    const failRestart = (detail?: string) => {
      restartAttemptRef.current += 1;
      restartSawDisconnectRef.current = false;
      restartStartedAtRef.current = 0;
      setIsRestarting(false);
      clearRestartStorage();
      showToast({
        message: t("app.restart.failed"),
        detail: detail || undefined,
        tone: "error",
        dedupeKey: "restart-failed",
        action: { label: t("common.retry"), run: () => onRestartRef.current() },
      });
    };
    if (client.status === "reconnecting" || client.status === "closed" || client.status === "error") {
      failRestart(t("connection.closed"));
      return;
    }
    const chatId = activeSession?.kind === "channel" ? client.defaultChatId : activeSession?.chatId ?? client.defaultChatId;
    if (!chatId) {
      failRestart();
      return;
    }
    const attempt = ++restartAttemptRef.current;
    restartSawDisconnectRef.current = false;
    restartStartedAtRef.current = Date.now();
    setIsRestarting(true);
    rememberRestartRoute();
    try {
      window.localStorage.setItem(RESTART_STARTED_KEY, String(restartStartedAtRef.current));
    } catch {
      // ignore storage errors
    }
    void client.sendSystemCommand(chatId, "/restart").catch((error: unknown) => {
      if (restartAttemptRef.current !== attempt || restartSawDisconnectRef.current) return;
      failRestart(error instanceof Error ? error.message : String(error));
    });
  }, [activeSession, clearRestartStorage, client, showToast, t]);
  onRestartRef.current = onRestart;

  useEffect(() => {
    return client.onRuntimeModelUpdate((modelName) => {
      onModelNameChange(modelName);
    });
  }, [client, onModelNameChange]);

  useEffect(() => {
    // A run can start and finish between paints. Track unread edges, not renders.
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

  useEffect(() => {
    let cancelled = false;
    let retryTimer: number | undefined;
    const refreshSettings = (generation: number, attempt = 0): void => {
      void fetchSettings(getToken(), "", client)
        .then((payload) => {
          if (!cancelled && generation === settingsRefreshGenerationRef.current) {
            setSettingsSnapshot(payload);
          }
        })
        .catch(() => {
          if (cancelled || generation !== settingsRefreshGenerationRef.current || attempt >= 3) return;
          retryTimer = window.setTimeout(() => refreshSettings(generation, attempt + 1), 250);
        });
    };
    const unsubscribe = client.onStatus((status) => {
      // Another tab can consume the reload marker before this tab reconnects.
      const startedAt = restartStartedAtRef.current || (() => {
        try {
          return Number(window.localStorage.getItem(RESTART_STARTED_KEY) ?? "0");
        } catch {
          return 0;
        }
      })();
      if (!startedAt) return;
      if (status !== "open") {
        restartStartedAtRef.current = startedAt;
        restartSawDisconnectRef.current = true;
        return;
      }
      const elapsedMs = Date.now() - startedAt;
      if (!restartSawDisconnectRef.current && elapsedMs < 1500) return;
      clearRestartStorage();
      const refreshGeneration = ++settingsRefreshGenerationRef.current;
      restartAttemptRef.current += 1;
      restartStartedAtRef.current = 0;
      setIsRestarting(false);
      showToast({ message: t("app.restart.completed", { seconds: (elapsedMs / 1000).toFixed(1) }), tone: "success", dedupeKey: "restart-completed" });
      refreshSettings(refreshGeneration);
    });
    return () => {
      cancelled = true;
      unsubscribe();
      if (retryTimer !== undefined) window.clearTimeout(retryTimer);
    };
  }, [clearRestartStorage, client, getToken, showToast, t]);

  const onTurnEnd = useDeferredTitleRefresh(
    temporaryChatActive ? null : activePaneSession,
    refresh,
  );

  const deleteContext = useRef({ topicSessions, activeKey, activeTabState, view });
  deleteContext.current = { topicSessions, activeKey, activeTabState, view };
  // A blocked row is visible again, but its confirmation still owns the key.
  const pendingDeleteKeys = useRef(new Set<string>());
  const onRequestDeleteMany = useCallback((requested: SessionDeleteItem[]) => {
    const pending = pendingDeleteKeys.current;
    const live = new Set(deleteContext.current.topicSessions
      .filter(session => session.kind !== "channel").map(session => session.key));
    const unique = requested.filter(item => {
      if (!live.has(item.key) || pending.has(item.key)) return false;
      pending.add(item.key);
      return true;
    });
    if (!unique.length) return;

    function reveal(items: SessionDeleteItem[]) {
      setDeletingKeys(current => {
        const next = new Set(current);
        for (const item of items) next.delete(item.key);
        return next;
      });
    }

    function stage(items: SessionDeleteItem[], confirmedByKey?: ReadonlyMap<string, string[]>): ToastNotice {
      const keys = new Set(items.map(item => item.key));
      setDeletingKeys(current => new Set([...current, ...keys]));
      const { topicSessions: listed, activeKey: active, activeTabState: tab, view } = deleteContext.current;
      let rollbackNavigation: (() => void) | undefined;
      if (view === "chat" && active && keys.has(active)) {
        const previousRoute = readShellRoute();
        const index = listed.findIndex(session => session.key === active);
        const available = new Set(listed.filter(session => !keys.has(session.key)).map(session => session.key));
        const fallback = tab?.paneKeys.find(key => available.has(key))
          ?? listed.slice(index + 1).find(session => available.has(session.key))?.key
          ?? listed.slice(0, index).reverse().find(session => available.has(session.key))?.key ?? null;
        navigate({ view: "chat", activeKey: fallback, settingsSection: "overview" }, { replace: true });
        const fallbackHash = window.location.hash;
        rollbackNavigation = () => {
          if (window.location.hash === fallbackHash) {
            navigate(previousRoute, { replace: true, animate: false });
          }
        };
      }
      return {
        message: t(items.length === 1 ? "toast.pendingDeleteSingle" : "toast.pendingDelete", { count: items.length }),
        detail: items.length === 1 ? items[0].label : undefined,
        tone: "pending",
        action: { label: t("toast.undo"), run: () => {
          for (const item of items) pending.delete(item.key);
          reveal(items);
          rollbackNavigation?.();
        } },
        onExpire: () => { commitBatch(items, confirmedByKey); },
      };
    }

    function commitBatch(items: SessionDeleteItem[], confirmedByKey?: ReadonlyMap<string, string[]>) {
      const batchId = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
      const blockedDedupeKey = `delete-blocked-${batchId}`;
      const failedDedupeKey = `delete-failed-${batchId}`;
      const blockedGroups: Array<{ item: SessionDeleteItem; jobs: SessionAutomationJob[] }> = [];
      const failedItems: SessionDeleteItem[] = [];

      function buildBlockedNotice(): ToastNotice {
        const snapshot = [...blockedGroups];
        const totalJobs = snapshot.reduce((sum, group) => sum + group.jobs.length, 0);
        const cancelAll = () => {
          for (const group of blockedGroups) pending.delete(group.item.key);
          blockedGroups.length = 0;
        };
        return {
          message: snapshot.length === 1
            ? t("toast.confirmDeleteAutomationsSingle")
            : t("toast.confirmDeleteAutomationsMany", { count: snapshot.length }),
          tone: "pending",
          persistent: true,
          dedupeKey: blockedDedupeKey,
          details: {
            label: totalJobs === 1 ? t("toast.automationCountSingle") : t("toast.automationCount", { count: totalJobs }),
            render: controller => (
              <AutomationDeleteToastDetails
                groups={snapshot}
                onExcludeSession={(key) => {
                  pending.delete(key);
                  const idx = blockedGroups.findIndex((group) => group.item.key === key);
                  if (idx >= 0) blockedGroups.splice(idx, 1);
                  if (!blockedGroups.length) controller.dismiss();
                  else controller.update(buildBlockedNotice());
                }}
              />
            ),
          },
          secondaryAction: { label: t("common.cancel"), run: cancelAll },
          action: {
            label: t("chat.delete"),
            tone: "destructive",
            run: () => {
              const confirmedItems = [...blockedGroups];
              blockedGroups.length = 0;
              const nextConfirmed = new Map(confirmedItems.map((group) => [
                group.item.key,
                group.jobs.map((job) => job.id),
              ]));
              return stage(confirmedItems.map((group) => group.item), nextConfirmed);
            },
          },
        };
      }

      function reportFailed(item: SessionDeleteItem) {
        if (!failedItems.some((entry) => entry.key === item.key)) {
          failedItems.push(item);
        }
        const snapshot = [...failedItems];
        const detail = snapshot.map((entry) => entry.label).join(", ");
        showToast({
          message: snapshot.length === 1
            ? t("toast.deleteFailedSingle")
            : t("toast.deleteFailedMany", { count: snapshot.length }),
          detail,
          tone: "error",
          dedupeKey: failedDedupeKey,
          action: {
            label: t("common.retry"),
            run: () => {
              const retryItems = [...failedItems];
              failedItems.length = 0;
              const retryLive = new Set(deleteContext.current.topicSessions
                .filter(session => session.kind !== "channel").map(session => session.key));
              const eligible = retryItems.filter((entry) => {
                if (!retryLive.has(entry.key) || pending.has(entry.key)) return false;
                pending.add(entry.key);
                return true;
              });
              if (!eligible.length) return;
              setDeletingKeys(current => new Set([...current, ...eligible.map(entry => entry.key)]));
              commitBatch(eligible, confirmedByKey);
            },
          },
        });
      }

      for (const item of items) {
        const confirmedAutomationIds = confirmedByKey?.get(item.key);
        void (async () => {
          try {
            const result = confirmedAutomationIds
              ? await deleteChat(item.key, { confirmedAutomationIds })
              : await deleteChat(item.key);
            if (result.deleted) {
              filePreviewStore.delete(item.key);
              draftStore.delete(item.key);
            } else if (result.blocked_by_automations && result.automations?.length) {
              reveal([item]);
              const existingIdx = blockedGroups.findIndex((group) => group.item.key === item.key);
              if (existingIdx >= 0) blockedGroups[existingIdx] = { item, jobs: result.automations };
              else blockedGroups.push({ item, jobs: result.automations });
              showToast(buildBlockedNotice());
              return;
            } else {
              pending.delete(item.key);
              reveal([item]);
              reportFailed(item);
              return;
            }
          } catch {
            pending.delete(item.key);
            reveal([item]);
            reportFailed(item);
            return;
          }
          pending.delete(item.key);
          reveal([item]);
        })();
      }
    }

    showToast(stage(unique));
  }, [deleteChat, draftStore, filePreviewStore, navigate, showToast, t]);

  const headerTitle = temporaryChatActive
    ? deriveTemporaryChatTitle(activeSession?.preview, t("temporaryChat.title"))
    : activeSession
    ? titleForSession(activeSession)
    : t("app.brand");
  const workbenchPaneSessions = useMemo(() => (activeTabState?.layoutPaneKeys ?? [])
    .flatMap(key => nativeSessionKeys.has(key) ? sessionsByKey.get(key) ?? [] : []), [activeTabState, nativeSessionKeys, sessionsByKey]);
  const paneChromeEnabled = Boolean(activeKey && activeSession && !temporaryChatActive && activeTabState);
  const activeTabVisible = Boolean(
    activeTabState
    && (activeTabState.explicit || activeTabState.paneKeys.length > 1),
  );
  const renderedWorkbenchPanes = useMemo(() => {
    if (paneChromeEnabled) {
      return workbenchPaneSessions.map((session) => ({
        key: session.key,
        reactKey: session.key !== openingPaneKey && session.key === activeTabState?.paneKeys[0]
          ? "tab-root"
          : `pane:${session.key}`,
        title: titleForSession(session),
        handle: session.handle,
      }));
    }
    return [{
      key: activeKey ?? "new-topic",
      reactKey: activeKey && activeKey === openingPaneKey ? `pane:${activeKey}` : "tab-root",
      title: headerTitle,
      handle: activeSession?.handle ?? null,
    }];
  }, [
    activeKey,
    activeSession?.handle,
    activeTabState?.paneKeys,
    openingPaneKey,
    headerTitle,
    paneChromeEnabled,
    titleForSession,
    workbenchPaneSessions,
  ]);
  const renderedActivePaneKey = activeKey ?? renderedWorkbenchPanes[0].key;
  const renderedWorkbenchLayout = paneChromeEnabled && activeTabState
    ? activeTabState.layout
    : "columns";
  const renderedWorkbenchSplitRatios = paneChromeEnabled && activeTabState
    ? activeTabState.splitRatios
    : [];
  const paneGroups = useMemo(() => Object.fromEntries(Object.entries(workbenchState.tabs).flatMap(([tabKey, tab]) => {
    const panes = tab.paneKeys.flatMap(key => nativeSessionKeys.has(key) ? sessionsByKey.get(key) ?? [] : []);
    if (!panes.length) return [];
    return [[tabKey, { tabKey, title: tab.title ?? titleForSession(panes[0]), panes,
      visible: tab.explicit || panes.length > 1 }] as const];
  })), [nativeSessionKeys, sessionsByKey, titleForSession, workbenchState.tabs]);
  const activePaneLimitReached = Boolean(
    activeTabState && activeTabState.paneKeys.length >= MAX_WORKBENCH_PANES,
  );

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

  // List and preference events can arrive separately in another window.
  // A stale pin must never promote an archived pane, including in mixed tabs.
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
    () => (activeKey && !temporaryChatActive ? sessionIntelligence.byKey.get(activeKey) ?? null : null),
    [activeKey, sessionIntelligence.byKey, temporaryChatActive],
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

  const sessionsEmptyOnError =
    sessionsError !== null && !loading && !sidebarStateLoading && topicSessions.length === 0 && temporarySessionList.length === 0;

  return (
    <ThemeProvider theme={theme}>
      <ChannelPairingProvider>
      <StarPrompt ready={localActive && !managingConnections && !loading && !sidebarStateLoading} />
      <div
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
          overviewScope={overviewScope}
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
          onOpenApps={() => (!managingConnections && view === "apps" && settingsInitialSection === "apps" ? onBackToChat() : onOpenApps())}
          onOpenSkills={() => (!managingConnections && view === "apps" && settingsInitialSection === "skills" ? onBackToChat() : onOpenSettings("skills"))}
          onOpenChannels={() => (!managingConnections && view === "apps" && settingsInitialSection === "channels" ? onBackToChat() : onOpenSettings("channels"))}
          onOpenAutomations={() => (!managingConnections && view === "automations" ? onBackToChat() : onOpenAutomations())}
          onOpenSettings={() => (!managingConnections && view === "settings" ? onBackToChat() : onOpenSettings())}
          onOpenUpdates={() => onOpenSettings("about")}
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
              {view === "overview" && localActive && !managingConnections ? (
                <Suspense fallback={<StartupShell embedded surface="overview" />}>
                  <div
                    className={sessionsEmptyOnError ? "hidden" : "flex min-h-0 flex-1 flex-col"}
                    aria-hidden={sessionsEmptyOnError || undefined}
                    {...(sessionsEmptyOnError ? { inert: "" } : {})}
                  >
                    <MissionControlView
                      refreshAutomationCounts={refreshAutomationCounts}
                      intelligence={sessionIntelligence}
                      temporarySessions={sidebarStateLoading ? [] : temporarySessionList}
                      loading={sidebarStateLoading}
                      activeKey={activeKey}
                      scope={overviewScope}
                      onScopeChange={setOverviewScope}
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
                  </div>
                </Suspense>
              ) : null}
              {(renderChat || chatVisited) && <div
                className={cn(
                  "absolute inset-0 flex flex-col",
                  view !== "chat" && "hidden",
                )}
              >
                <ThreadVisibilityContext.Provider key={blankRestoreRevision} value={chatVisible}>
                  <Suspense fallback={<StartupShell embedded surface="chat" existingChat={Boolean(activeKey)} />}>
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
                              searchTarget={chatVisible && searchDestination && searchDestination.key === activeSession?.key ? searchDestination.target : undefined}
                              openingHistoryKey={openingHistoryKey}
                              onNavigationFocus={chatVisible && composerFocusTarget === activeKey ? consumeComposerFocus : undefined}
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
                                !activeKey ? onTemporaryChatEnabledChange : undefined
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
                              headerActive={chatVisible}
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
                            composerActive={context.active}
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
                  {view === "remote" ? <LazyRemoteConnectionsPage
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

        {lastTabRenameRef.current ? (
          <Suspense fallback={null}>
            <RenameDialog
              open={Boolean(pendingTabRename)}
              title={(pendingTabRename ?? lastTabRenameRef.current).label}
              returnFocusTo={(pendingTabRename ?? lastTabRenameRef.current).returnFocus}
              dialogTitle={t("workbench.renameGroupTitle")}
              description={t("workbench.renameGroupDescription")}
              placeholder={t("workbench.renameGroupPlaceholder")}
              onCancel={() => setPendingTabRename(null)}
              onConfirm={onConfirmTabRename}
            />
          </Suspense>
        ) : null}
        {lastProjectRenameRef.current ? (
          <Suspense fallback={null}>
            <RenameDialog
              open={Boolean(pendingProjectRename)}
              title={(pendingProjectRename ?? lastProjectRenameRef.current).label}
              returnFocusTo={(pendingProjectRename ?? lastProjectRenameRef.current).returnFocus}
              dialogTitle={t("chat.renameProjectTitle")}
              description={t("chat.renameProjectDescription")}
              placeholder={t("chat.renameProjectPlaceholder")}
              allowEmpty
              onCancel={() => setPendingProjectRename(null)}
              onConfirm={onConfirmProjectRename}
            />
          </Suspense>
        ) : null}
      </div>
      </ChannelPairingProvider>
    </ThemeProvider>
  );
}
