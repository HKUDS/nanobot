import { Suspense, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { PlugZapLargeIcon } from "@/icons";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { LoadingRing } from "@/components/ui/loading-ring";
import { ThemeProvider } from "@/hooks/useTheme";
import { NOTIFICATION_OPEN_EVENT } from "@/lib/browser-notifications";
import { lazyWithPreload } from "@/lib/lazy-with-preload";
import { groupRemoteProfiles, isCompatibilityError, needsRemoteSetup } from "@/lib/remote-instances";
import { readPairReturn, subscribePairReturn } from "@/lib/remote-pair-return";
import { HostNavigationContext, type HostPicker } from "./host-navigation";
import { LazyHostSwitcher, LazyRemoteHostMenu } from "./LazyHostSwitcher";
import { LazyRemoteConnectionsPage } from "./LazyRemoteConnectionsPage";
import { RemoteContext, type HostConnectionState } from "./remote-context";
import { useHostSessions } from "./useHostSessions";
import { useSidebarHostBridge } from "./useSidebarHostBridge";
const HostCompatibilityDialog = lazyWithPreload(() =>
  import("./HostCompatibilityDialog").then(({ HostCompatibilityDialog: component }) => ({ default: component })),
);
export function preloadHostCompatibilityDialog(): Promise<void> { return HostCompatibilityDialog.preload(); }
const hostViewProps = (visible: boolean, hidden: boolean) => ({
  "aria-hidden": hidden, ...(hidden ? { inert: "" } : {}),
  style: { visibility: visible ? "visible" : "hidden" } as const,
  className: `absolute inset-0 transition-opacity duration-150 motion-reduce:transition-none ${visible ? "visible opacity-100" : "invisible pointer-events-none opacity-0"}`,
});
const COMPAT_TITLE: Record<string, string> = {
  host_update_required: "remote.compatibility.update_host",
  client_update_required: "remote.compatibility.update_client",
};
export function RemoteInstances({ children }: { children: ReactNode }) {
  const { t } = useTranslation();
  const hosts = useHostSessions();
  const [managing, setManaging] = useState(false);
  const [switchFailure, setSwitchFailure] = useState<{ id: string; attempt: number } | null>(null);
  const [versionOpen, setVersionOpen] = useState<boolean>(); // Keep mounted after first open for exit motion.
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
  const restoreLocalFocus = () => { if (lastLocalFocus.current?.isConnected) lastLocalFocus.current.focus({ preventScroll: true }); };
  const describeError = (code: string) => t(`remote.errors.${code}`, { defaultValue: t("remote.errors.unknown") });
  const message = error && describeError(error);
  const changeManagement = (open: boolean) => { managementOpen.current = open; if (!open && managementConnect.current) hosts.cancel(); setManaging(open); };
  const closeManagement = () => changeManagement(false);
  const bridge = useSidebarHostBridge(frames, selected?.id, frameNodes, restoreLocalFocus, { pendingName: pending?.name, error: message },
    managing, changeManagement, id => { if (hosts.reveal(id)) closeManagement(); });
  useEffect(() => {
    const revealLocal = () => { if (window.parent === window) { returnLocal(); setManaging(false); } };
    window.addEventListener(NOTIFICATION_OPEN_EVENT, revealLocal);
    return () => window.removeEventListener(NOTIFICATION_OPEN_EVENT, revealLocal);
  }, [returnLocal]);
  useEffect(() => {
    if (!managing || !selected || !bridge.surface?.theme) return;
    const { classList } = document.documentElement;
    const wasDark = classList.contains("dark");
    classList.toggle("dark", bridge.surface.theme === "dark");
    return () => { classList.toggle("dark", wasDark); };
  }, [managing, selected?.id, bridge.surface?.theme]);
  useEffect(() => { for (const id of bridge.readyIds) hosts.loaded(id); }, [bridge.readyIds, hosts.loaded]);
  const restoreFocus = () => {
    const fallback = legacyFooter.current?.querySelector<HTMLElement>("[data-host-switcher]");
    if (activeHostId.current && fallback) fallback.focus({ preventScroll: true });
    else if (activeHostId.current) { frameNodes.current.get(activeHostId.current)?.focus({ preventScroll: true }); bridge.focus(activeHostId.current); }
    else restoreLocalFocus();
  };
  const available = directory?.available === true || hosts.directoryError;
  const activeFrame = frames.find(f => f.connection.id === selected?.id);
  const offline = !!selected && (activeFrame?.offline || (!activeFrame && pending?.id !== selected.id));
  const recoveryCode = (hosts.errorId === selected?.id ? error : "") || activeFrame?.error || "";
  const compatibilityFailure = isCompatibilityError(recoveryCode);
  const recoveryTitle = compatibilityFailure ? (COMPAT_TITLE[recoveryCode] || "remote.compatibility.unknown") : "remote.offline";
  const manage = () => { bridge.close(); changeManagement(true); };
  const selectLocal = () => { returnLocal(); closeManagement(); };
  const connect = async (id: string, stillWanted: () => boolean = () => true) => {
    const wanted = () => stillWanted() && (!managing || managementOpen.current);
    if (!wanted()) return;
    managementConnect.current = managing;
    try { await hosts.connect(id, wanted); } finally { managementConnect.current = false; }
    if (wanted()) closeManagement();
  };
  const hostStates: Record<string, HostConnectionState> = Object.fromEntries((directory?.profiles || []).map(profile => {
    const frame = frames.find(i => i.connection.id === profile.id);
    const state: HostConnectionState = pending?.id === profile.id ? "connecting"
      : hosts.directoryError || frame?.offline || hosts.errorId === profile.id || (profile.connection_error && profile.connection_error !== "disconnected") ? "error"
      : profile.connected || (frame?.loaded && !frame.offline) ? "open" : "closed";
    return [profile.id, state];
  }));
  const switchHost = (id: string) => {
    setSwitchFailure(null);
    void hosts.connect(id).catch(() => setSwitchFailure(c => ({ id, attempt: (c?.attempt ?? 0) + 1 })));
  };
  const localName = directory?.machine_name || "nanobot";
  const currentId = selected?.id || null;
  const picker: HostPicker = {
    kind: "shell", name: selected?.name || t("remote.localShort"), hostname: selected?.hostname || localName,
    localName, currentId, recentIds: hosts.recentIds,
    profiles: groupRemoteProfiles(directory?.profiles || [], currentId).map(({ profile: { id, name, host } }) => ({ id, name, host, state: hostStates[id] })),
    pending, error: message, errorId: hosts.errorId,
    switchFailure: switchFailure && error && hosts.errorId === switchFailure.id ? switchFailure : null,
    managing, offline: !!offline, offlineLabel: compatibilityFailure ? t(recoveryTitle) : undefined,
    select: id => { if (!id) selectLocal(); else if (managing) void connect(id).catch(() => {}); else switchHost(id); },
    manage, watchDirectory: hosts.watchDirectory, cancel: hosts.cancel,
    clearError: () => { setSwitchFailure(null); hosts.clearError(); },
    restoreFocus: () => { if (!managementOpen.current) restoreFocus(); },
  };
  useEffect(() => { if (selected) document.title = selected.name; }, [selected]);
  useEffect(() => {
    const rememberFocus = ({ target }: FocusEvent) => {
      if (!managementOpen.current && target instanceof HTMLElement && localPanel.current?.contains(target) && !target.closest("[data-host-switcher]")) lastLocalFocus.current = target;
    };
    document.addEventListener("focusin", rememberFocus);
    return () => document.removeEventListener("focusin", rememberFocus);
  }, []);
  useLayoutEffect(() => { if (!managing) restoreFocus(); }, [selected, managing]);
  useEffect(() => {
    if (!selected) return;
    const stop = (e: KeyboardEvent) => e.stopPropagation();
    document.addEventListener("keydown", stop); document.addEventListener("keyup", stop);
    return () => { document.removeEventListener("keydown", stop); document.removeEventListener("keyup", stop); };
  }, [selected]);
  return <RemoteContext.Provider value={{
    available, localActive: !selected, directory, activeHostId: currentId, hostStates,
    managing: bridge.embedded ? bridge.hostedManagement : managing, embeddedManagement: !!bridge.embedded,
    reportManagementSurface: bridge.embedded ? bridge.reportSurface : undefined,
    closeManagement: bridge.embedded ? bridge.leaveManagement : closeManagement, selectLocal,
    openHostIds: frames.map(f => f.connection.id), directoryError: hosts.directoryError,
    refresh: hosts.refresh, watchDirectory: hosts.watchDirectory, rename: hosts.rename,
    connect, disconnect: hosts.disconnect, remove: hosts.remove, cancel: hosts.cancel,
  }}>
    <HostNavigationContext.Provider value={bridge.embedded || (available || selected ? picker : null)}>
      <div data-theme-surface className="flex h-full min-h-0 flex-col bg-background">
        <div className="relative min-h-0 flex-1 overflow-hidden">
          <div ref={localPanel} data-host-view="local" {...hostViewProps(!selected, !!selected)}>{children}</div>
          {frames.map(({ connection: c }) => {
            const active = (!managing || !!bridge.surface) && selected?.id === c.id;
            return <div key={`${c.id}:${c.gateway_id}:${c.view_id || ""}`} data-host-view={c.id} {...hostViewProps(active, !active || offline)}>
              <iframe ref={node => { if (node) frameNodes.current.set(c.id, node); else frameNodes.current.delete(c.id); }}
                src={c.url} title={t("remote.frameTitle", { name: c.name })} className="h-full w-full border-0" referrerPolicy="no-referrer"
                sandbox="allow-scripts allow-same-origin allow-forms allow-downloads allow-popups allow-popups-to-escape-sandbox"
                onLoad={() => { bridge.initialize(c.id); hosts.loaded(c.id); }} />
            </div>;
          })}
          {managing && selected && <main data-testid="remote-management-surface" className="absolute bottom-0 right-0 flex min-h-0 flex-col bg-background"
            style={{ left: offline ? 0 : Math.min(bridge.surface?.left || 0, Math.max(0, window.innerWidth - 280)), top: offline ? 0 : Math.min(bridge.surface?.top || 0, Math.max(0, window.innerHeight - 280)) }}>
            <ThemeProvider theme={bridge.surface?.theme || "light"}>
              <LazyRemoteConnectionsPage onBackToChat={closeManagement} showBackButton={offline} />
            </ThemeProvider>
          </main>}
          {!managing && selected && (offline || !activeFrame?.loaded) && <div role="region" aria-label={t(offline ? recoveryTitle : "remote.opening")} className="absolute inset-0 overflow-y-auto bg-background p-6 text-center">
              <div className="flex min-h-full flex-col items-center justify-center gap-3">
                {offline ? <PlugZapLargeIcon className="h-7 w-7 text-muted-foreground" /> : <LoadingRing className="h-6 w-6 text-muted-foreground" />}
                <p className="max-w-full text-pretty text-xs text-muted-foreground [overflow-wrap:anywhere]">
                  <span className="block font-medium">{selected.name}</span>{" "}
                  {selected.hostname !== selected.name ? <span className="block">{selected.hostname}</span> : null}
                </p>
                <p className="font-medium">{t(offline ? recoveryTitle : "remote.opening")}</p>
                <p className="max-w-sm text-pretty text-sm text-muted-foreground">{recoveryCode ? describeError(recoveryCode) : t("remote.noFallback")}</p>
                <div className="flex max-w-full flex-wrap items-stretch justify-center gap-2 [&>button]:h-auto [&>button]:min-h-10 [&>button]:min-w-0 [&>button]:max-w-full [&>button]:whitespace-normal">
                  {offline && compatibilityFailure && <Button onClick={() => setVersionOpen(true)}>{t("remote.compatibility.title")}</Button>}
                  {offline && (needsRemoteSetup(recoveryCode) && !compatibilityFailure
                    ? <Button onClick={manage}>{t("remote.manageConnections")}</Button>
                    : <Button variant={compatibilityFailure ? "ghost" : "default"} disabled={!!pending} aria-busy={!!pending} onClick={() => switchHost(selected.id)}>
                        {pending && <LoadingRing className="mr-2 h-4 w-4" />}{t(pending ? "remote.connecting" : "remote.reconnect")}
                      </Button>)}
                  <Button variant="ghost" onClick={hosts.local}>{t("remote.returnLocal")}</Button>
                </div>
              </div>
            </div>}
        </div>
        {!managing && selected && (!bridge.readyIds.includes(selected.id) || offline) && <div ref={legacyFooter} data-testid="legacy-host-footer" className="flex shrink-0 items-center border-t border-border/50 bg-sidebar px-2.5 py-1">
            <div className="flex w-52 min-w-0"><LazyHostSwitcher /></div>
          </div>}
        <LazyRemoteHostMenu picker={picker} anchor={bridge.anchor} onClose={bridge.close} />
        {versionOpen !== undefined ? <Suspense fallback={null}>
          <HostCompatibilityDialog profile={versionOpen ? directory?.profiles.find(p => p.id === selected?.id) : undefined}
            clientVersion={directory?.client_version} onClose={() => setVersionOpen(false)} />
        </Suspense> : null}
      </div>
    </HostNavigationContext.Provider>
  </RemoteContext.Provider>;
}
