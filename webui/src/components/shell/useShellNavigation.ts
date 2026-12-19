import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { useTooltipGroup } from "@/components/ui/tooltip-primitives";
import type { useRemoteConnections } from "@/components/remote/remote-context";
import type { SettingsSectionKey } from "@/components/settings/SettingsView";
import { type SettingsExitGuard, type SettingsFocusTarget } from "@/components/settings/contracts";
import {
  changesSettingsSurface, readShellRoute, shellRouteKey, shellViewForSettingsSection,
  writeShellRoute, type ShellPluginViewTarget, type ShellRoute, type ShellView,
} from "@/shell-route";
import { transitionSession, type ShellTransitionKind } from "@/components/thread/session-transition";
import { workbenchTabForPane, type WorkbenchState } from "@/components/workbench/workbench-model";
import type { useDialogueFeed } from "@/hooks/use-active-dialogues";
import type { ChatSummary, WorkspaceScopePayload } from "@/lib/types";
import type { SearchMessageTarget } from "@/lib/history-search";
import { lazyWithPreload } from "@/lib/lazy-with-preload";

let settingsViewLoaded = false;
const loadSettingsView = () => import("@/components/settings/SettingsView").then((module) => {
  settingsViewLoaded = true;
  return { default: module.SettingsView };
});
export const SettingsView = lazyWithPreload(loadSettingsView);

interface NavigationOptions {
  replace?: boolean;
  animate?: boolean;
  preserveTransition?: boolean;
  viewed?: boolean;
  focusComposer?: boolean;
  searchTarget?: SearchMessageTarget;
}

export type Navigate = (route: ShellRoute, options?: NavigationOptions) => void;

interface ShellLocationOptions {
  localActive: boolean;
  managingConnections: boolean;
  initialRoute: ShellRoute;
  temporarySessions: Record<string, ChatSummary>;
}

export function useShellLocation({
  localActive, managingConnections, initialRoute, temporarySessions,
}: ShellLocationOptions) {
  const [activeKey, setActiveKey] = useState<string | null>(
    initialRoute.activeKey,
  );
  const [view, setView] = useState<ShellView>(initialRoute.view);
  const [pendingLanding, setPendingLanding] = useState(Boolean(initialRoute.landing));
  const [chatVisited, setChatVisited] = useState(false);
  const [blankRestoreRevision, setBlankRestoreRevision] = useState(0);
  const renderChat = view === "chat" && !pendingLanding;
  const renderWorkspace = (view === "chat" || view === "overview") && !pendingLanding;
  useEffect(() => {
    if (renderWorkspace) setChatVisited(true);
  }, [renderWorkspace]);
  useEffect(() => {
    if (new URLSearchParams(window.location.hash.split("?")[1]).has("chat")) {
      writeShellRoute(initialRoute, true);
    }
  }, []);
  const [settingsInitialSection, setSettingsInitialSection] =
    useState<SettingsSectionKey>(initialRoute.settingsSection);
  const hints = useTooltipGroup()?.hints;
  useLayoutEffect(() => {
    hints?.reset();
  }, [hints, view, activeKey, settingsInitialSection, managingConnections, localActive]);
  const [settingsFocus, setSettingsFocus] = useState<SettingsFocusTarget | undefined>(initialRoute.settingsFocus);
  const [pluginView, setPluginView] = useState<ShellPluginViewTarget | null>(initialRoute.pluginView ?? null);
  const [sessionSearchOpen, setSessionSearchOpen] = useState(false);
  const [sessionSearchPresent, setSessionSearchPresent] = useState(false);
  const creationNavigation = useRef(0);
  useEffect(() => () => { creationNavigation.current++; }, [localActive, managingConnections]);
  const settingsExitGuardRef = useRef<SettingsExitGuard | null>(null);
  const currentShellRouteRef = useRef<ShellRoute>({ view, activeKey, settingsSection: settingsInitialSection });
  currentShellRouteRef.current = {
    view, activeKey, settingsSection: settingsInitialSection,
    settingsFocus,
    pluginView,
    temporary: Boolean(activeKey && temporarySessions[activeKey]),
  };
  const registerSettingsExitGuard = useCallback((guard: SettingsExitGuard | null) => {
    settingsExitGuardRef.current = guard;
  }, []);
  const [workspaceError, setWorkspaceError] = useState<string | null>(null);
  const [draftWorkspaceScope, setDraftWorkspaceScope] =
    useState<WorkspaceScopePayload | null>(null);
  const temporarySessionsRef = useRef<Record<string, ChatSummary>>({});

  return {
    activeKey, setActiveKey, view, setView, pendingLanding, setPendingLanding, chatVisited,
    blankRestoreRevision, setBlankRestoreRevision, renderChat,
    settingsInitialSection, setSettingsInitialSection, settingsFocus, setSettingsFocus,
    pluginView, setPluginView,
    sessionSearchOpen, setSessionSearchOpen, sessionSearchPresent, setSessionSearchPresent,
    creationNavigation, settingsExitGuardRef, currentShellRouteRef, registerSettingsExitGuard,
    workspaceError, setWorkspaceError, draftWorkspaceScope, setDraftWorkspaceScope,
    temporarySessionsRef,
  };
}

interface ShellNavigationOptions {
  location: ReturnType<typeof useShellLocation>;
  remoteConnections: ReturnType<typeof useRemoteConnections>;
  initialRoute: ShellRoute;
  mobileWorkbench: boolean;
  workbenchState: WorkbenchState;
  archivedPaneKeys: Set<string>;
  recordView: ReturnType<typeof useDialogueFeed>["recordView"];
  preloadRoute?: (route: ShellRoute) => void;
}

export function useShellNavigation({
  location, remoteConnections, initialRoute, mobileWorkbench, workbenchState, archivedPaneKeys,
  recordView, preloadRoute,
}: ShellNavigationOptions) {
  const {
    activeKey, setActiveKey, setView, setPendingLanding, setSettingsInitialSection,
    setSettingsFocus, setPluginView, setSessionSearchOpen, creationNavigation, settingsExitGuardRef,
    currentShellRouteRef, setWorkspaceError, setDraftWorkspaceScope, temporarySessionsRef,
  } = location;
  const remoteConnectionsRef = useRef(remoteConnections);
  remoteConnectionsRef.current = remoteConnections;
  const lastAppliedRouteKeyRef = useRef(shellRouteKey(initialRoute));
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
    if (remoteConnectionsRef.current?.managing) remoteConnectionsRef.current.closeManagement();
    setActiveKey(route.activeKey);
    setView(route.view);
    setSettingsInitialSection(route.settingsSection);
    setSettingsFocus(route.settingsFocus);
    setPluginView(route.pluginView ?? null);
    const normalizedRoute: ShellRoute = {
      ...route,
      temporary: route.temporary || Boolean(route.activeKey && temporarySessionsRef.current[route.activeKey]),
    };
    lastAppliedRouteKeyRef.current = shellRouteKey(normalizedRoute);
    writeShellRoute(normalizedRoute, options?.replace);
  }, [recordRouteView]);
  const isUnifiedHeroRoute = (route: ShellRoute) => (
    route.view === "overview" || (route.view === "chat" && !route.activeKey)
  );
  const isWorkspaceSurfaceRoute = (route: ShellRoute) => (
    route.view === "chat" || route.view === "overview"
  );
  const changesVisibleSession = useCallback((current: ShellRoute, next: ShellRoute) => {
    if (!isWorkspaceSurfaceRoute(current) || !isWorkspaceSurfaceRoute(next)) return false;
    const currentHero = isUnifiedHeroRoute(current);
    const nextHero = isUnifiedHeroRoute(next);
    if (currentHero && nextHero) return false;
    if (currentHero || nextHero) return true;
    if (current.activeKey === next.activeKey) return false;
    if (mobileWorkbench || !current.activeKey || !next.activeKey) return true;
    return workbenchTabForPane(workbenchState, current.activeKey).tabKey
      !== workbenchTabForPane(workbenchState, next.activeKey).tabKey;
  }, [mobileWorkbench, workbenchState]);
  const shellTransitionFor = useCallback((current: ShellRoute, next: ShellRoute): ShellTransitionKind | null => {
    if (changesVisibleSession(current, next)) {
      return isUnifiedHeroRoute(current) || isUnifiedHeroRoute(next) ? "session-hero" : "session";
    }
    if (isUnifiedHeroRoute(current) && isUnifiedHeroRoute(next)) return null;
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
      const leave = () => {
        preloadRoute?.(route);
        if (options?.preserveTransition) {
          commitNavigation(route, options);
          return;
        }
        transitionSession(
          () => commitNavigation(route, options),
          options?.animate !== false && transitionKind !== null,
          transitionKind ?? "session",
        );
      };
      if (changesSettingsSurface(current, route) && settingsExitGuardRef.current) {
        settingsExitGuardRef.current(leave, { promptRestart: current.view !== route.view });
      } else leave();
    },
    [commitNavigation, preloadRoute, shellTransitionFor],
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
          preloadRoute?.(route);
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
          setPluginView(route.pluginView ?? null);
          writeShellRoute(route, true);
          setWorkspaceError(null);
          if (route.view === "chat" && !route.activeKey) setDraftWorkspaceScope(null);
        }, { promptRestart: current.view !== route.view });
        return;
      }
      preloadRoute?.(route);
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
        setPluginView(route.pluginView ?? null);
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
  }, [preloadRoute, recordRouteView, shellTransitionFor]);

  const onOpenSettings = useCallback((section: SettingsSectionKey = "overview") => {
    setSessionSearchOpen(false);
    navigate({ view: shellViewForSettingsSection(section), activeKey, settingsSection: section });
  }, [activeKey, navigate]);

  const onSettingsIntent = useCallback(() => {
    void SettingsView.preload();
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
    navigate({ view: "apps", activeKey, settingsSection: "apps", pluginView: null });
  }, [activeKey, navigate]);

  const onOpenPluginView = useCallback((plugin: string, viewId: string) => {
    setSessionSearchOpen(false);
    navigate({
      view: "apps",
      activeKey,
      settingsSection: "apps",
      pluginView: { plugin, view: viewId },
    });
  }, [activeKey, navigate]);

  const onClosePluginView = useCallback(() => {
    setSessionSearchOpen(false);
    navigate({ view: "apps", activeKey, settingsSection: "apps", pluginView: null });
  }, [activeKey, navigate]);

  const onOpenAutomations = useCallback(() => {
    setSessionSearchOpen(false);
    navigate({ view: "automations", activeKey, settingsSection: "automations" });
  }, [activeKey, navigate]);

  const onSettingsSectionChange = useCallback(
    (section: SettingsSectionKey) => {
      const route = { view: shellViewForSettingsSection(section), activeKey, settingsSection: section };
      if (currentShellRouteRef.current.view === route.view) commitNavigation(route);
      else navigate(route);
    },
    [activeKey, commitNavigation, navigate],
  );

  return {
    searchDestination, composerFocusTarget, consumeComposerFocus, commitNavigation, navigate,
    onOpenSettings, onSettingsIntent, onOpenModelSettings, onInspectImagePreset,
    onOpenSandboxSettings, onOpenApps, onOpenPluginView, onClosePluginView,
    onOpenAutomations, onSettingsSectionChange,
  };
}
