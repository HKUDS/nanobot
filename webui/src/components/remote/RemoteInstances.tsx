import { Suspense, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { LoadingRing } from "@/components/ui/loading-ring";
import { PlugZapLargeIcon } from "@/icons";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  compactAlert,
} from "@/components/ui/alert-dialog";
import { groupRemoteProfiles, isCompatibilityError, needsRemoteSetup } from "@/lib/remote-instances";
import { LazyRemoteConnectionsPage } from "./LazyRemoteConnectionsPage";
import { ThemeProvider } from "@/hooks/useTheme";
import { MAX_HOST_VIEWS, useHostSessions } from "./useHostSessions";
import { HostNavigationContext, type HostPicker } from "./host-navigation";
import { LazyHostSwitcher, LazyRemoteHostMenu } from "./LazyHostSwitcher";
import { useSidebarHostBridge } from "./useSidebarHostBridge";
import { readPairReturn, subscribePairReturn } from "@/lib/remote-pair-return";
import { RemoteContext, type HostConnectionState } from "./remote-context";
import { lazyWithPreload } from "@/lib/lazy-with-preload";
import { NOTIFICATION_OPEN_EVENT } from "@/lib/browser-notifications";

const HostCompatibilityDialog = lazyWithPreload(() =>
  import("./HostCompatibilityDialog").then(({ HostCompatibilityDialog: component }) => ({ default: component })),
);

export function preloadHostCompatibilityDialog(): Promise<void> {
  return HostCompatibilityDialog.preload();
}

interface ViewLimitPrompt {
  target: { id: string; name: string };
  evict: { id: string; name: string };
  open: boolean;
}

export function RemoteInstances({ children }: { children: ReactNode }) {
  const { t } = useTranslation();
  const hosts = useHostSessions();
  const [managing, setManaging] = useState(false);
  const [switchFailure, setSwitchFailure] = useState<{ id: string; attempt: number } | null>(null);
  const [versionOpen, setVersionOpen] = useState<boolean>(); // Keep mounted after first open for exit motion.
  const [viewLimitPrompt, setViewLimitPrompt] = useState<ViewLimitPrompt | null>(null);
  const managementOpen = useRef(false);
  const managementConnect = useRef(false);
  const viewLimitOpen = useRef(false);
  const viewLimitResolver = useRef<((evictId: string | null) => void) | null>(null);
  const legacyFooter = useRef<HTMLDivElement>(null);
  const returnedPair = useSyncExternalStore(subscribePairReturn, readPairReturn);
  const returnLocal = hosts.local;
  useEffect(() => { if (returnedPair) returnLocal(); }, [returnedPair, returnLocal]);
  const { selected, pending, frames, directory, error } = hosts;
  const localPanel = useRef<HTMLDivElement>(null);
  const lastLocalFocus = useRef<HTMLElement | null>(null);
  const frameNodes = useRef(new Map<string, HTMLIFrameElement>());
  const activeHostId = useRef(selected?.id);
  activeHostId.current = selected?.id;
  const restoreLocalFocus = () => {
    if (lastLocalFocus.current?.isConnected) lastLocalFocus.current.focus({ preventScroll: true });
  };
  const describeError = (code: string) => t(`remote.errors.${code}`, { defaultValue: t("remote.errors.unknown") });
  const message = error && describeError(error);
  const changeManagement = (open: boolean) => {
    managementOpen.current = open;
    if (!open && managementConnect.current) hosts.cancel();
    setManaging(open);
  };
  const closeManagement = () => changeManagement(false);
  const bridge = useSidebarHostBridge(frames, selected?.id, frameNodes, restoreLocalFocus, { pendingName: pending?.name, error: message }, managing, changeManagement, (id) => {
    if (hosts.reveal(id)) closeManagement();
  });
  useEffect(() => {
    const revealLocal = () => {
      if (window.parent === window) { returnLocal(); setManaging(false); }
    };
    window.addEventListener(NOTIFICATION_OPEN_EVENT, revealLocal);
    return () => window.removeEventListener(NOTIFICATION_OPEN_EVENT, revealLocal);
  }, [returnLocal]);
  useEffect(() => {
    if ((!managing && !viewLimitPrompt?.open) || !selected || !bridge.surface?.theme) return;
    const root = document.documentElement;
    const wasDark = root.classList.contains("dark");
    root.classList.toggle("dark", bridge.surface.theme === "dark");
    return () => { root.classList.toggle("dark", wasDark); };
  }, [managing, viewLimitPrompt?.open, selected?.id, bridge.surface?.theme]);
  useEffect(() => () => {
    viewLimitOpen.current = false;
    viewLimitResolver.current?.(null);
    viewLimitResolver.current = null;
  }, []);
  useEffect(() => {
    for (const id of bridge.readyIds) hosts.loaded(id);
  }, [bridge.readyIds, hosts.loaded]);
  const restoreFocus = () => {
    const fallback = legacyFooter.current?.querySelector<HTMLElement>("[data-host-switcher]");
    if (activeHostId.current && fallback) fallback.focus({ preventScroll: true });
    else if (activeHostId.current) {
      frameNodes.current.get(activeHostId.current)?.focus({ preventScroll: true });
      bridge.focus(activeHostId.current);
    }
    else restoreLocalFocus();
  };
  const available = directory?.available === true || hosts.directoryError;
  const activeFrame = frames.find((frame) => frame.connection.id === selected?.id);
  const offline = !!selected && (activeFrame?.offline || (!activeFrame && pending?.id !== selected.id));
  const recoveryCode = (hosts.errorId === selected?.id ? error : "") || activeFrame?.error || "";
  const compatibilityFailure = isCompatibilityError(recoveryCode);
  const recoveryTitle = compatibilityFailure
    ? `remote.compatibility.${recoveryCode === "host_update_required" ? "update_host" : recoveryCode === "client_update_required" ? "update_client" : "unknown"}`
    : "remote.offline";
  const recoveryMessage = recoveryCode ? describeError(recoveryCode) : t("remote.noFallback");
  const settleViewLimit = (evictId: string | null) => {
    viewLimitOpen.current = false;
    setViewLimitPrompt((current) => current ? { ...current, open: false } : null);
    const resolve = viewLimitResolver.current;
    viewLimitResolver.current = null;
    resolve?.(evictId);
  };
  const requestViewReplacement = (targetId: string, evict: { id: string; name: string }) => {
    if (viewLimitResolver.current) {
      viewLimitResolver.current(null);
      viewLimitResolver.current = null;
    }
    const targetName = directory?.profiles.find((item) => item.id === targetId)?.name || targetId;
    bridge.close();
    viewLimitOpen.current = true;
    setViewLimitPrompt({ target: { id: targetId, name: targetName }, evict, open: true });
    return new Promise<string | null>((resolve) => {
      viewLimitResolver.current = resolve;
    });
  };
  const manage = () => { bridge.close(); changeManagement(true); };
  const selectLocal = () => { settleViewLimit(null); returnLocal(); closeManagement(); };
  const connect = async (id: string, stillWanted: () => boolean = () => true) => {
    const wanted = () => stillWanted() && (!managing || managementOpen.current);
    if (!wanted()) return;
    const evicted = hosts.lruViewFor(id);
    let replaceViewId: string | undefined;
    if (evicted) {
      const approved = await requestViewReplacement(id, evicted);
      if (!approved || !wanted()) return;
      replaceViewId = approved;
    }
    managementConnect.current = managing;
    try { await hosts.connect(id, wanted, replaceViewId ? { replaceViewId } : undefined); }
    finally { managementConnect.current = false; }
    if (wanted()) closeManagement();
  };
  const hostStates: Record<string, HostConnectionState> = {};
  for (const profile of directory?.profiles || []) {
    const frame = frames.find((item) => item.connection.id === profile.id);
    hostStates[profile.id] = pending?.id === profile.id ? "connecting"
      : hosts.directoryError || frame?.offline || hosts.errorId === profile.id || (profile.connection_error && profile.connection_error !== "disconnected") ? "error"
      : profile.connected || (frame?.loaded && !frame.offline) ? "open" : "closed";
  }
  const clearError = () => {
    setSwitchFailure(null);
    hosts.clearError();
  };
  const switchHost = (id: string) => {
    setSwitchFailure(null);
    const evicted = hosts.lruViewFor(id);
    if (evicted) {
      void requestViewReplacement(id, evicted).then((approved) => {
        if (!approved) return;
        void hosts.connect(id, undefined, { replaceViewId: approved }).catch(() => {
          setSwitchFailure((current) => ({ id, attempt: (current?.attempt ?? 0) + 1 }));
        });
      });
      return;
    }
    void hosts.connect(id).catch(() => {
      setSwitchFailure((current) => ({ id, attempt: (current?.attempt ?? 0) + 1 }));
    });
  };
  const activeSwitchFailure = switchFailure && error && hosts.errorId === switchFailure.id ? switchFailure : null;
  const localName = directory?.machine_name || "nanobot";
  const currentId = selected?.id || null;
  const picker: HostPicker = {
    kind: "shell", name: selected?.name || t("remote.localShort"), hostname: selected?.hostname || localName,
    localName, currentId, recentIds: hosts.recentIds,
    profiles: groupRemoteProfiles(directory?.profiles || [], currentId)
      .map(({ profile: { id, name, host } }) => ({ id, name, host, state: hostStates[id] })),
    pending, error: message, errorId: hosts.errorId, switchFailure: activeSwitchFailure, managing, offline: !!offline, offlineLabel: compatibilityFailure ? t(recoveryTitle) : undefined,
    select: (id) => {
      if (!id) selectLocal();
      else if (managing) void connect(id).catch(() => {});
      else switchHost(id);
    },
    manage, watchDirectory: hosts.watchDirectory,
    cancel: hosts.cancel, clearError, restoreFocus: () => { if (!managementOpen.current && !viewLimitOpen.current) restoreFocus(); },
  };
  useEffect(() => { if (selected) document.title = selected.name; }, [selected]);
  useEffect(() => {
    const rememberFocus = (event: FocusEvent) => {
      if (!managementOpen.current && event.target instanceof HTMLElement && localPanel.current?.contains(event.target)
        && !event.target.closest("[data-host-switcher]")) lastLocalFocus.current = event.target;
    };
    document.addEventListener("focusin", rememberFocus);
    return () => document.removeEventListener("focusin", rememberFocus);
  }, []);
  useLayoutEffect(() => {
    if (!managing) restoreFocus();
  }, [selected, managing]);
  useEffect(() => {
    if (!selected) return;
    const stop = (event: KeyboardEvent) => event.stopPropagation();
    document.addEventListener("keydown", stop);
    document.addEventListener("keyup", stop);
    return () => { document.removeEventListener("keydown", stop); document.removeEventListener("keyup", stop); };
  }, [selected]);

  return <RemoteContext.Provider value={{ available, localActive: !selected, directory,
    activeHostId: currentId, hostStates, managing: bridge.embedded ? bridge.hostedManagement : managing,
    viewLimitOpen: !!viewLimitPrompt?.open,
    embeddedManagement: !!bridge.embedded, reportManagementSurface: bridge.embedded ? bridge.reportSurface : undefined,
    closeManagement: bridge.embedded ? bridge.leaveManagement : closeManagement, selectLocal,
    openHostIds: frames.map((frame) => frame.connection.id),
    directoryError: hosts.directoryError, refresh: hosts.refresh, watchDirectory: hosts.watchDirectory, rename: hosts.rename, connect, disconnect: hosts.disconnect, remove: hosts.remove, cancel: hosts.cancel }}>
    <HostNavigationContext.Provider value={bridge.embedded || (available || selected ? picker : null)}>
      <div data-theme-surface className="flex h-full min-h-0 flex-col bg-background">
        <div className="relative min-h-0 flex-1 overflow-hidden">
          <div ref={localPanel} data-host-view="local" aria-hidden={!!selected} {...(selected ? { inert: "" } : {})}
            style={{ visibility: selected ? "hidden" : "visible" }}
            className={`absolute inset-0 transition-opacity duration-150 motion-reduce:transition-none ${selected ? "invisible pointer-events-none opacity-0" : "visible opacity-100"}`}>
            {children}
          </div>
          {frames.map((frame) => {
            const active = (!managing || !!bridge.surface) && selected?.id === frame.connection.id;
            return <div key={`${frame.connection.id}:${frame.connection.gateway_id}:${frame.connection.view_id || ""}`}
              data-host-view={frame.connection.id}
              data-remote-frame-boundary=""
              data-remote-frame-state={frame.offline ? "offline" : "connected"}
              aria-hidden={!active || offline}
              {...(!active || offline ? { inert: "" } : {})} style={{ visibility: active ? "visible" : "hidden" }}
              className={`remote-host-frame-boundary absolute inset-0 transition-opacity duration-150 motion-reduce:transition-none ${active ? "visible opacity-100" : "invisible pointer-events-none opacity-0"}`}>
              <iframe ref={(node) => { if (node) frameNodes.current.set(frame.connection.id, node); else frameNodes.current.delete(frame.connection.id); }}
                src={frame.connection.url} title={t("remote.frameTitle", { name: frame.connection.name })}
                className="h-full w-full border-0" referrerPolicy="no-referrer"
                sandbox="allow-scripts allow-same-origin allow-forms allow-downloads allow-popups allow-popups-to-escape-sandbox"
                onLoad={() => { bridge.initialize(frame.connection.id); hosts.loaded(frame.connection.id); }} />
            </div>;
          })}
          {managing && selected && <main data-testid="remote-management-surface"
            className="absolute bottom-0 right-0 flex min-h-0 flex-col bg-background"
            style={{ left: offline ? 0 : Math.min(bridge.surface?.left || 0, Math.max(0, window.innerWidth - 280)), top: offline ? 0 : Math.min(bridge.surface?.top || 0, Math.max(0, window.innerHeight - 280)) }}>
            <ThemeProvider theme={bridge.surface?.theme || "light"}>
              <LazyRemoteConnectionsPage onBackToChat={closeManagement} showBackButton={offline} />
            </ThemeProvider>
          </main>}
          {!managing && selected && (offline || !activeFrame?.loaded) && <div role="region" aria-label={t(offline ? recoveryTitle : "remote.opening")} className="absolute inset-0 overflow-y-auto bg-background p-6 text-center"><div className="flex min-h-full flex-col items-center justify-center gap-3">
            {offline ? <PlugZapLargeIcon className="h-7 w-7 text-muted-foreground" /> : <LoadingRing className="h-6 w-6 text-muted-foreground" />}
            <p className="max-w-full text-pretty text-xs text-muted-foreground [overflow-wrap:anywhere]"><span className="block font-medium">{selected.name}</span>{" "}
              {selected.hostname !== selected.name ? <span className="block">{selected.hostname}</span> : null}</p>
            <p className="font-medium">{t(offline ? recoveryTitle : "remote.opening")}</p>
            <p className="max-w-sm text-pretty text-sm text-muted-foreground">{recoveryMessage}</p>
            <div className="flex max-w-full flex-wrap items-stretch justify-center gap-2 [&>button]:h-auto [&>button]:min-h-10 [&>button]:min-w-0 [&>button]:max-w-full [&>button]:whitespace-normal">
              {offline && compatibilityFailure && <Button onClick={() => setVersionOpen(true)}>{t("remote.compatibility.title")}</Button>}
              {offline && (needsRemoteSetup(recoveryCode) && !compatibilityFailure ? <Button onClick={manage}>{t("remote.manageConnections")}</Button> : <Button variant={compatibilityFailure ? "ghost" : "default"} disabled={!!pending} aria-busy={!!pending} onClick={() => switchHost(selected.id)}>
                {pending && <LoadingRing className="mr-2 h-4 w-4" />}{t(pending ? "remote.connecting" : "remote.reconnect")}
              </Button>)}
              <Button variant="ghost" onClick={hosts.local}>{t("remote.returnLocal")}</Button>
            </div>
          </div></div>}
        </div>
        {!managing && selected && (!bridge.readyIds.includes(selected.id) || offline) && <div ref={legacyFooter} data-testid="legacy-host-footer" className="flex shrink-0 items-center border-t border-border/50 bg-sidebar px-2.5 py-1">
          <div className="flex w-52 min-w-0"><LazyHostSwitcher /></div>
        </div>}
        <LazyRemoteHostMenu picker={picker} anchor={bridge.anchor} onClose={bridge.close} />
        <AlertDialog open={!!viewLimitPrompt?.open} onOpenChange={(open) => { if (!open) settleViewLimit(null); }}>
          <AlertDialogContent
            className={compactAlert.content}
            onCloseAutoFocus={(event) => {
              event.preventDefault();
              if (!managementOpen.current) restoreFocus();
            }}
          >
            <AlertDialogHeader className={compactAlert.header}>
              <AlertDialogTitle className={compactAlert.title}>
                {t("remote.viewLimit.title", { limit: MAX_HOST_VIEWS })}
              </AlertDialogTitle>
              <AlertDialogDescription className="text-ui">
                {viewLimitPrompt ? t("remote.viewLimit.description", {
                  evict: viewLimitPrompt.evict.name,
                  target: viewLimitPrompt.target.name,
                }) : ""}
              </AlertDialogDescription>
            </AlertDialogHeader>
            <AlertDialogFooter className={compactAlert.footer}>
              <AlertDialogCancel className={compactAlert.cancel} onClick={() => settleViewLimit(null)}>
                {t("common.cancel")}
              </AlertDialogCancel>
              <AlertDialogAction onClick={() => {
                if (viewLimitPrompt?.open) settleViewLimit(viewLimitPrompt.evict.id);
              }}>
                {t("remote.viewLimit.confirm")}
              </AlertDialogAction>
            </AlertDialogFooter>
          </AlertDialogContent>
        </AlertDialog>
        {versionOpen !== undefined ? (
          <Suspense fallback={null}>
            <HostCompatibilityDialog profile={versionOpen ? directory?.profiles.find((profile) => profile.id === selected?.id) : undefined}
              clientVersion={directory?.client_version} onClose={() => setVersionOpen(false)} />
          </Suspense>
        ) : null}
      </div>
    </HostNavigationContext.Provider>
  </RemoteContext.Provider>;
}
