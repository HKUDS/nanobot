import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { workbenchTabForPane, type WorkbenchState } from "@/application/shell/workbench-model";
import type { useRemoteConnections } from "@/components/remote/remote-context";
import type { SettingsExitGuard, SettingsFocusTarget, SettingsSectionKey } from "@/components/settings/contracts";
import { transitionSession, type ShellTransitionKind } from "@/components/thread/session-transition";
import { useTooltipGroup } from "@/components/ui/tooltip-primitives";
import type { useDialogueFeed } from "@/hooks/use-active-dialogues";
import { useMediaQuery } from "@/hooks/useMediaQuery";
import type { SearchMessageTarget } from "@/lib/history-search";
import { lazyWithPreload } from "@/lib/lazy-with-preload";
import type { WorkspaceScopePayload } from "@/lib/types";
import type { SearchMode } from "@/lib/shortcuts";
import {
  changesSettingsSurface, defaultShellRoute, overviewShellRoute, readShellRoute, shellRouteKey,
  shellViewForSettingsSection, writeShellRoute, type ShellRoute,
} from "@/shell-route";
import type { ShellCatalog } from "./useShellCatalog";
import type { TemporaryChats } from "./useTemporaryChats";

let settingsViewLoaded = false;
export const SettingsView = lazyWithPreload(async () => {
  const { SettingsView } = await import("@/components/settings/SettingsView");
  settingsViewLoaded = true;
  return { default: SettingsView };
});

interface NavigationOptions {
  replace?: boolean;
  animate?: boolean;
  preserveTransition?: boolean;
  viewed?: boolean;
  focusComposer?: boolean;
  searchTarget?: SearchMessageTarget;
}

type Navigate = (route: ShellRoute, options?: NavigationOptions) => void;
export type ShellNavigation = ReturnType<typeof useShellNavigation>;
export const chatRoute = (activeKey: string | null): ShellRoute => ({ ...defaultShellRoute(), activeKey });
const workspace = ({ view }: ShellRoute) => view === "chat" || view === "overview";
const threadKey = (route: ShellRoute) => route.view === "overview" ? null : route.activeKey;

function transitionFor(from: ShellRoute, to: ShellRoute, mobile: boolean, tabs: WorkbenchState): ShellTransitionKind | null {
  if (workspace(from) && workspace(to)) {
    const a = threadKey(from);
    const b = threadKey(to);
    if (a === b) return null;
    if (!a || !b) return "session-hero";
    if (!mobile && workbenchTabForPane(tabs, a).tabKey === workbenchTabForPane(tabs, b).tabKey) return null;
    return "session";
  }
  if (from.view === to.view || (!settingsViewLoaded && !workspace(to) && to.view !== "remote")) return null;
  if (to.view === "settings") return "enter-settings";
  if (from.view === "settings") return "exit-settings";
  return "switch-view";
}

export function useShellNavigation(initial: ShellRoute, remote: ReturnType<typeof useRemoteConnections>,
  catalog: ShellCatalog, temporary: TemporaryChats, recordView: ReturnType<typeof useDialogueFeed>["recordView"],
  preload: (route: ShellRoute) => void) {
  const localActive = remote?.localActive !== false;
  const managing = remote?.managing === true && !remote.activeHostId;
  const localVisible = localActive && !managing;
  const mobile = useMediaQuery("(max-width: 767px)");
  const { archivedPaneKeys, workbenchState, sessionsByKey, catalogLoaded, source } = catalog;
  const { sessions, loading, error } = source;
  const { get, sessions: temporarySessions } = temporary;
  const [route, setRoute] = useState(initial);
  const { activeKey, view, settingsSection } = route;
  const [pendingLanding, setPendingLanding] = useState(Boolean(initial.landing));
  const renderWorkspace = workspace(route) && !pendingLanding;
  const [visited, setVisited] = useState(renderWorkspace);
  const workspaceVisible = renderWorkspace && localVisible;
  const chatVisible = view === "chat" && workspaceVisible;
  const [searchOpen, setSearchOpen] = useState(false);
  const [searchMode, setSearchMode] = useState<SearchMode>("sessions");
  const openSearch = useCallback((mode: SearchMode) => {
    setSearchMode(mode);
    setSearchOpen(true);
  }, []);
  const [destination, setDestination] = useState<{ key: string; target: SearchMessageTarget } | null>(null);
  const [focus, setFocus] = useState<string | null>();
  const consumeFocus = useCallback(() => setFocus(undefined), []);
  const [draft, setDraft] = useState<WorkspaceScopePayload | null>(null);
  const [workspaceError, setWorkspaceError] = useState<string | null>(null);
  const [temporaryEnabled, setTemporaryEnabled] = useState(false);
  const visit = useRef(0);
  const beginCreation = useCallback(() => {
    const owner = ++visit.current;
    return () => visit.current === owner;
  }, []);
  const pendingCreated = useRef<string | null>(null);
  const expectSession = useCallback((key: string) => { pendingCreated.current = key; }, []);
  const exitGuard = useRef<SettingsExitGuard | null>(null);
  const registerExitGuard = useCallback((guard: SettingsExitGuard | null) => { exitGuard.current = guard; }, []);
  const current = useRef({ route, remote });
  current.current = { route, remote };
  const applied = useRef(shellRouteKey(initial));
  const hints = useTooltipGroup()?.hints;
  useLayoutEffect(() => hints?.reset(), [hints, view, activeKey, settingsSection, managing, localActive]);
  useEffect(() => () => { visit.current++; }, [localActive, managing]);
  useEffect(() => {
    if (renderWorkspace) setVisited(true);
  }, [renderWorkspace]);
  useEffect(() => {
    if (activeKey) setTemporaryEnabled(false);
  }, [activeKey]);
  useEffect(() => {
    if (new URLSearchParams(window.location.hash.split("?")[1]).has("chat")) writeShellRoute(initial, true);
  }, [initial]);

  const commit = useCallback((next: ShellRoute, options: NavigationOptions = {}, history = false) => {
    const key = next.activeKey;
    const temporary = Boolean(next.temporary || (key && get(key)));
    if (options.viewed && next.view === "chat" && key && !archivedPaneKeys.has(key)) recordView(key, temporary);
    setRoute(next);
    if (history) {
      setWorkspaceError(null);
      if (next.view === "chat" && !key) setDraft(null);
      if (options.replace) writeShellRoute(next, true);
      return;
    }
    visit.current++;
    setDestination(key && options.searchTarget ? { key, target: { ...options.searchTarget } } : null);
    setFocus(options.focusComposer ? key : undefined);
    if (current.current.remote?.managing) current.current.remote.closeManagement();
    const normalized = { ...next, temporary };
    applied.current = shellRouteKey(normalized);
    writeShellRoute(normalized, options.replace);
  }, [archivedPaneKeys, get, recordView]);

  // Browser navigation has already changed the URL. Roll it back while a settings
  // guard is open, then replace it only when the guard accepts the destination.
  const go = useCallback((next: ShellRoute, options: NavigationOptions = {}, history = false) => {
    const from = current.current.route;
    const guard = changesSettingsSurface(from, next) && exitGuard.current;
    if (!history) {
      visit.current++;
      setPendingLanding(false);
    } else if (guard) {
      writeShellRoute({ ...from, temporary: Boolean(from.activeKey && get(from.activeKey)) });
    }
    const leave = () => {
      preload(next);
      if (history) {
        applied.current = shellRouteKey(next);
        setDestination(null);
        visit.current++;
        setPendingLanding(Boolean(next.landing));
        if (next.view === "remote") setSearchOpen(false);
      }
      if (history && guard) return commit(next, { viewed: true, replace: true }, true);
      if (options.preserveTransition) return commit(next, options);
      const kind = transitionFor(from, next, mobile, workbenchState);
      transitionSession(() => commit(next, options, history), options.animate !== false && kind !== null, kind ?? "session");
    };
    if (guard) guard(leave, { promptRestart: true });
    else leave();
  }, [commit, get, mobile, preload, workbenchState]);
  useEffect(() => {
    function apply() {
      const next = readShellRoute();
      if (shellRouteKey(next) !== applied.current) go(next, { viewed: true }, true);
    }
    window.addEventListener("hashchange", apply);
    window.addEventListener("popstate", apply);
    return () => {
      window.removeEventListener("hashchange", apply);
      window.removeEventListener("popstate", apply);
    };
  }, [go]);

  useEffect(() => {
    if (loading) return;
    const pending = pendingCreated.current;
    if (pending && sessions.some(row => row.key === pending)) pendingCreated.current = null;
    if (!activeKey || get(activeKey)) return;
    const route = readShellRoute();
    // WebKit can commit the new chat route before the optimistic catalog insert.
    if (!route.temporary && (sessionsByKey.has(activeKey) || pending === activeKey || !catalogLoaded)) return;
    go(route.view === "chat" ? defaultShellRoute() : { ...route, activeKey: null, temporary: false }, { replace: true });
  }, [activeKey, catalogLoaded, get, go, loading, sessions, sessionsByKey, temporarySessions]);
  useEffect(() => {
    if (!pendingLanding || loading) return;
    if (sessions.length || temporarySessions.length) go(overviewShellRoute(), { replace: true, animate: false });
    else if (error === null) setPendingLanding(false);
  }, [error, go, loading, pendingLanding, sessions.length, temporarySessions.length]);

  const openSettings = useCallback((section: SettingsSectionKey = "overview", settingsFocus?: SettingsFocusTarget) => {
    setSearchOpen(false);
    go({ view: shellViewForSettingsSection(section), activeKey, settingsSection: section, settingsFocus });
  }, [activeKey, go]);
  const onSectionChange = useCallback((section: SettingsSectionKey) => {
    const next = { view: shellViewForSettingsSection(section), activeKey, settingsSection: section };
    if (current.current.route.view === next.view) commit(next);
    else go(next);
  }, [activeKey, commit, go]);
  const onBackToChat = useCallback(() => {
    const key = activeKey && (get(activeKey) || sessionsByKey.has(activeKey)) ? activeKey : null;
    if (!key && sessionsByKey.size && !temporaryEnabled) go(overviewShellRoute());
    else go(chatRoute(key), { viewed: true });
  }, [activeKey, get, go, sessionsByKey, temporaryEnabled]);
  const replaceChat = useCallback((key: string | null, animate = false) => {
    const previous = readShellRoute();
    go(chatRoute(key), { replace: true, animate });
    const fallback = window.location.hash;
    return () => {
      if (window.location.hash === fallback) go(previous, { replace: true, animate: false });
    };
  }, [go]);

  const navigate: Navigate = go;
  return {
    route, chatKey: threadKey(route), workspace: workspace(route), mounted: renderWorkspace || visited,
    remote, localActive, managing, localVisible, mobile, pendingLanding, workspaceVisible, chatVisible,
    searchOpen, setSearchOpen, searchMode, openSearch, destination, focus, consumeFocus, draft, setDraft, workspaceError, setWorkspaceError,
    temporaryEnabled, setTemporaryEnabled, beginCreation, expectSession, navigate,
    commit, openSettings, onBackToChat, replaceChat, settings: { registerExitGuard, onSectionChange },
  };
}
