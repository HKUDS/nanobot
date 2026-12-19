import { Suspense, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { LoadingRing } from "@/components/ui/loading-ring";
import { PlugZapLargeIcon } from "@/icons";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { groupRemoteProfiles, isCompatibilityError, needsRemoteSetup } from "@/lib/remote-instances";
import { LazyRemoteConnectionsPage } from "./LazyRemoteConnectionsPage";
import { ThemeProvider } from "@/hooks/useTheme";
import { useHostSessions } from "./useHostSessions";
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

/** Keep host views alive; navigation belongs in each view's sidebar, not a second header. */
export function RemoteInstances({ children }: { children: ReactNode }) {
  const { t } = useTranslation();
  const hosts = useHostSessions();
  const [managing, setManaging] = useState(false);
  const [switchFailure, setSwitchFailure] = useState<{ id: string; attempt: number } | null>(null);
  const [versionOpen, setVersionOpen] = useState(false);
  const [versionMounted, setVersionMounted] = useState(false);
  if (versionOpen && !versionMounted) setVersionMounted(true);
  const managementOpen = useRef(false);
  const managementConnect = useRef(false);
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
  const message = error ? t(`remote.errors.${error}`, { defaultValue: t("remote.errors.unknown") }) : "";
  const bridge = useSidebarHostBridge(frames, selected?.id, frameNodes, restoreLocalFocus, { pendingName: pending?.name, error: message }, managing, (open) => changeManagement(open), (id) => {
    if (hosts.reveal(id)) changeManagement(false);
  });
  useEffect(() => {
    const revealLocal = () => {
      if (window.parent === window) { returnLocal(); setManaging(false); }
    };
    window.addEventListener(NOTIFICATION_OPEN_EVENT, revealLocal);
    return () => window.removeEventListener(NOTIFICATION_OPEN_EVENT, revealLocal);
  }, [returnLocal]);
  useEffect(() => {
    if (!managing || !selected || !bridge.surface?.theme) return;
    // Management is drawn by the local shell, beside this host's sidebar.
    // Match its appearance temporarily without changing either saved preference.
    const root = document.documentElement;
    const wasDark = root.classList.contains("dark");
    root.classList.toggle("dark", bridge.surface.theme === "dark");
    return () => { root.classList.toggle("dark", wasDark); };
  }, [managing, selected?.id, bridge.surface?.theme]);
  useEffect(() => {
    // A verified remote app can be interactive before optional images/fonts
    // finish loading. Older bundles still use the iframe load fallback.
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
  const recoveryMessage = recoveryCode ? t(`remote.errors.${recoveryCode}`, { defaultValue: t("remote.errors.unknown") }) : t("remote.noFallback");
  const changeManagement = (open: boolean) => {
    managementOpen.current = open;
    // Dismissing management cancels only work started there, not an existing
    // switch or session restoration that happens to be running behind it.
    if (!open && managementConnect.current) hosts.cancel();
    setManaging(open);
  };
  const manage = () => { bridge.close(); changeManagement(true); };
  const selectLocal = () => { hosts.local(); changeManagement(false); };
  const connect = async (id: string, stillWanted: () => boolean = () => true) => {
    const wanted = () => stillWanted() && (!managing || managementOpen.current);
    if (!wanted()) return;
    managementConnect.current = managing;
    try {
      await hosts.connect(id, wanted);
      managementConnect.current = false;
      if (wanted()) changeManagement(false);
    } finally { managementConnect.current = false; }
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
    // The session module owns attempt-scoped errors, including cancelled work.
    void hosts.connect(id).catch(() => {
      setSwitchFailure((current) => ({ id, attempt: (current?.attempt ?? 0) + 1 }));
    });
  };
  const activeSwitchFailure = switchFailure && error && hosts.errorId === switchFailure.id ? switchFailure : null;
  const picker: HostPicker = {
    kind: "shell", name: selected?.name || t("remote.localShort"), hostname: selected?.hostname || directory?.machine_name || "nanobot",
    localName: directory?.machine_name || "nanobot", currentId: selected?.id || null, recentIds: hosts.recentIds,
    profiles: groupRemoteProfiles(directory?.profiles || [], selected?.id || null)
      .map(({ profile: { id, name, host } }) => ({ id, name, host, state: hostStates[id] })),
    pending, error: message, errorId: hosts.errorId, switchFailure: activeSwitchFailure, managing, offline: !!offline, offlineLabel: compatibilityFailure ? t(recoveryTitle) : undefined,
    select: (id) => {
      if (!id) selectLocal();
      else if (managing) void connect(id).catch(() => {});
      else switchHost(id);
    },
    manage, watchDirectory: hosts.watchDirectory,
    cancel: hosts.cancel, clearError, restoreFocus: () => { if (!managementOpen.current) restoreFocus(); },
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
    if (managing) return;
    if (selected) restoreFocus();
    else restoreLocalFocus();
  // Focus only on view changes, not on directory refreshes.
  }, [selected, managing]);
  useEffect(() => {
    if (!selected) return;
    const stop = (event: KeyboardEvent) => event.stopPropagation();
    document.addEventListener("keydown", stop);
    document.addEventListener("keyup", stop);
    return () => { document.removeEventListener("keydown", stop); document.removeEventListener("keyup", stop); };
  }, [selected]);

  return <RemoteContext.Provider value={{ available, localActive: !selected, directory,
    activeHostId: selected?.id || null, hostStates, managing: bridge.embedded ? bridge.hostedManagement : managing,
    embeddedManagement: !!bridge.embedded, reportManagementSurface: bridge.embedded ? bridge.reportSurface : undefined,
    closeManagement: bridge.embedded ? bridge.leaveManagement : () => changeManagement(false), selectLocal,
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
            return <div key={`${frame.connection.id}:${frame.connection.gateway_id}:${frame.connection.view_id || ""}`} data-host-view={frame.connection.id} aria-hidden={!active || offline}
              {...(!active || offline ? { inert: "" } : {})} style={{ visibility: active ? "visible" : "hidden" }}
              className={`absolute inset-0 transition-opacity duration-150 motion-reduce:transition-none ${active ? "visible opacity-100" : "invisible pointer-events-none opacity-0"}`}>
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
              <LazyRemoteConnectionsPage onBackToChat={() => changeManagement(false)} showBackButton={offline} />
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
        {/* Older remote bundles cannot host the control. Keep an explicit exit
            in a compact bottom strip, never cover their sidebar controls. */}
        {!managing && selected && (!bridge.readyIds.includes(selected.id) || offline) && <div ref={legacyFooter} data-testid="legacy-host-footer" className="flex shrink-0 items-center border-t border-border/50 bg-sidebar px-2.5 py-1">
          <div className="flex w-52 min-w-0"><LazyHostSwitcher /></div>
        </div>}
        <LazyRemoteHostMenu picker={picker} anchor={bridge.anchor} onClose={bridge.close} />
        {versionMounted ? (
          <Suspense fallback={null}>
            <HostCompatibilityDialog profile={versionOpen ? directory?.profiles.find((profile) => profile.id === selected?.id) : undefined}
              clientVersion={directory?.client_version} onClose={() => setVersionOpen(false)} />
          </Suspense>
        ) : null}
      </div>
    </HostNavigationContext.Provider>
  </RemoteContext.Provider>;
}
