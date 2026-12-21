import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type PointerEvent as ReactPointerEvent,
} from "react";
import { useTranslation } from "react-i18next";

import { AppsIcon, ChevronRight, SearchIcon, Server, X } from "@/icons";
import { useRemoteConnections } from "@/components/remote/remote-context";
import { PluginFloatingWindow, PluginMiniGlyph } from "@/components/plugins/PluginFloatingWindow";
import {
  INITIAL_PLUGIN_WINDOW_STATE,
  clampAllPluginWindows,
  closePluginWindow,
  computePluginRailLayout,
  estimateVerticalRailHeight,
  extractAuthorizedPluginViews,
  extractBackgroundServices,
  focusPluginWindow,
  minimizePluginWindow,
  movePluginWindow,
  openOrFocusPluginWindow,
  reconcileWindowsWithCatalog,
  type AuthorizedPluginViewEntry,
  type BackgroundServiceEntry,
  type PluginRailLayout,
  type PluginStageSize,
  type PluginWindowManagerState,
  type StageRect,
} from "@/components/plugins/plugin-window-model";
import { LocalToastViewport, ToastProvider } from "@/components/ui/toast";
import { isRuntimeServiceActive, runtimeServiceStatusMeta } from "@/lib/plugin-status";
import { getToolsCatalog } from "@/lib/tools-catalog-cache";
import { useClient } from "@/providers/ClientProvider";
import { cn } from "@/lib/utils";

const MAX_RAIL_SHORTCUTS = 6;
const SWIPE_THRESHOLD_PX = 20;

export function ChatPluginDock({
  theme,
  visible,
  layoutKey,
}: {
  theme: "light" | "dark";
  visible: boolean;
  layoutKey?: string;
}) {
  return (
    <ToastProvider scopeKey="chat-plugin-dock">
      <ChatPluginDockInner theme={theme} visible={visible} layoutKey={layoutKey} />
    </ToastProvider>
  );
}

function ChatPluginDockInner({
  theme,
  visible,
  layoutKey,
}: {
  theme: "light" | "dark";
  visible: boolean;
  layoutKey?: string;
}) {
  const { t } = useTranslation();
  const tx = (key: string, fallback: string) => t(key, { defaultValue: fallback });
  const { client, token } = useClient();
  const remote = useRemoteConnections();
  const hostKey = remote?.activeHostId ?? "local";
  const connectionKey = `${hostKey}:${token}`;

  const catalog = useMemo(() => getToolsCatalog(client, token), [client, token]);
  const snapshot = useSyncExternalStore(catalog.subscribe, catalog.getSnapshot, catalog.getSnapshot);

  // One-shot read from shared TTL cache when chat becomes visible or after explicit invalidation.
  // Never polls on an interval.
  useEffect(() => {
    if (!visible) return;
    if (snapshot.mcpPresets !== null && catalog.mcpFresh()) return;
    void catalog.requestMcpPresets(false).catch(() => {
      // Keep chat undisturbed when catalog cannot be fetched.
    });
  }, [catalog, snapshot.invalidation, snapshot.mcpPresets, visible]);

  const authorizedViews = useMemo(
    () => extractAuthorizedPluginViews(snapshot.mcpPresets?.presets),
    [snapshot.mcpPresets?.presets],
  );
  const backgroundServices = useMemo(
    () => extractBackgroundServices(snapshot.mcpPresets?.presets),
    [snapshot.mcpPresets?.presets],
  );

  const [windowState, setWindowState] = useState<PluginWindowManagerState>(INITIAL_PLUGIN_WINDOW_STATE);
  const [collapsed, setCollapsed] = useState(false);
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState("");
  const [railLayout, setRailLayout] = useState<PluginRailLayout>(() =>
    computePluginRailLayout({ width: 960, height: 680 }, { width: 60, height: 98 }, []),
  );

  const stageRef = useRef<HTMLDivElement | null>(null);
  const railRef = useRef<HTMLElement | null>(null);
  const verticalRailHeightRef = useRef<{ count: number; height: number } | null>(null);
  const swipeStartXRef = useRef<number | null>(null);
  const prevConnectionRef = useRef<{ client: object; key: string }>({ client, key: connectionKey });

  const readStageSize = useCallback((): PluginStageSize => {
    const el = stageRef.current;
    if (el && el.clientWidth > 0 && el.clientHeight > 0) {
      return { width: el.clientWidth, height: el.clientHeight };
    }
    return {
      width: typeof window !== "undefined" ? window.innerWidth : 960,
      height: typeof window !== "undefined" ? window.innerHeight : 680,
    };
  }, []);

  // Host, client, or token switch: immediately tear down all open and minimized windows & bridges.
  useEffect(() => {
    if (prevConnectionRef.current.client === client && prevConnectionRef.current.key === connectionKey) {
      return;
    }
    prevConnectionRef.current = { client, key: connectionKey };
    setWindowState(INITIAL_PLUGIN_WINDOW_STATE);
    setDrawerOpen(false);
    setSearchQuery("");
  }, [client, connectionKey]);

  // Live catalog reconciliation: revocation or package modification invalidates open & minimized windows.
  useEffect(() => {
    if (snapshot.mcpPresets === null) return;
    setWindowState((prev) => reconcileWindowsWithCatalog(prev, authorizedViews));
  }, [authorizedViews, snapshot.mcpPresets]);

  // Keep floating windows clamped inside the viewport on resize / orientation changes.
  useEffect(() => {
    if (!windowState.windows.length) return;
    const handleResize = () => {
      const size = readStageSize();
      setWindowState((prev) => clampAllPluginWindows(prev, size));
    };
    window.addEventListener("resize", handleResize);
    let observer: ResizeObserver | null = null;
    if (typeof ResizeObserver !== "undefined" && stageRef.current) {
      observer = new ResizeObserver(handleResize);
      observer.observe(stageRef.current);
    }
    return () => {
      window.removeEventListener("resize", handleResize);
      observer?.disconnect();
    };
  }, [readStageSize, windowState.windows.length]);

  // Escape closes the All/Search drawer.
  useEffect(() => {
    if (!visible || !drawerOpen) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        setDrawerOpen(false);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [drawerOpen, visible]);

  const handleOpenOrFocus = useCallback(
    (entry: AuthorizedPluginViewEntry) => {
      const size = readStageSize();
      setWindowState((prev) => openOrFocusPluginWindow(prev, entry, size));
      setDrawerOpen(false);
    },
    [readStageSize],
  );

  const handleFocusWindow = useCallback((key: string) => {
    setWindowState((prev) => focusPluginWindow(prev, key));
  }, []);

  const handleMoveWindow = useCallback(
    (key: string, x: number, y: number) => {
      const size = readStageSize();
      setWindowState((prev) => movePluginWindow(prev, key, x, y, size));
    },
    [readStageSize],
  );

  const handleMinimizeWindow = useCallback((key: string) => {
    setWindowState((prev) => minimizePluginWindow(prev, key));
  }, []);

  const handleCloseWindow = useCallback((key: string) => {
    setWindowState((prev) => closePluginWindow(prev, key));
  }, []);

  const handleAuthorizationChanged = useCallback(() => {
    catalog.invalidateMcpPresets();
    void catalog.requestMcpPresets(true).catch(() => {
      // Best-effort refresh; failed fetch leaves invalidated state cleanly.
    });
  }, [catalog]);

  const handleSwipeStart = (event: ReactPointerEvent<HTMLElement>) => {
    swipeStartXRef.current = event.clientX;
  };

  const handleHandleSwipeMove = (event: ReactPointerEvent<HTMLElement>) => {
    if (swipeStartXRef.current === null) return;
    const dx = event.clientX - swipeStartXRef.current;
    if (dx <= -SWIPE_THRESHOLD_PX) {
      swipeStartXRef.current = null;
      setCollapsed(false);
    }
  };

  const handleRailSwipeMove = (event: ReactPointerEvent<HTMLElement>) => {
    if (swipeStartXRef.current === null) return;
    const dx = event.clientX - swipeStartXRef.current;
    if (dx >= SWIPE_THRESHOLD_PX) {
      swipeStartXRef.current = null;
      setDrawerOpen(false);
      setCollapsed(true);
    }
  };

  const clearSwipe = () => {
    swipeStartXRef.current = null;
  };

  const windowByKey = useMemo(
    () => new Map(windowState.windows.map((win) => [win.key, win])),
    [windowState.windows],
  );
  const frontKey = windowState.zOrder[windowState.zOrder.length - 1] ?? null;

  const normalizedQuery = searchQuery.trim().toLowerCase();
  const filteredViews = useMemo(() => {
    if (!normalizedQuery) return authorizedViews;
    return authorizedViews.filter((entry) =>
      `${entry.viewTitle} ${entry.displayName} ${entry.plugin} ${entry.viewId}`
        .toLowerCase()
        .includes(normalizedQuery),
    );
  }, [authorizedViews, normalizedQuery]);

  const filteredServices = useMemo(() => {
    if (!normalizedQuery) return backgroundServices;
    return backgroundServices.filter((entry) =>
      `${entry.displayName} ${entry.plugin} ${entry.description} ${entry.service.status}`
        .toLowerCase()
        .includes(normalizedQuery),
    );
  }, [backgroundServices, normalizedQuery]);

  const hasAnyPluginEntry =
    authorizedViews.length > 0
    || backgroundServices.length > 0
    || windowState.windows.length > 0;
  const railShortcutCount = Math.min(authorizedViews.length, MAX_RAIL_SHORTCUTS);
  const hasOpenWindow = windowState.windows.some((win) => win.mode === "open");

  const measureRailLayout = useCallback(() => {
    const stageEl = stageRef.current;
    if (!stageEl) return;
    const stageRect = stageEl.getBoundingClientRect();
    const stageWidth = stageRect.width > 0 ? stageRect.width : stageEl.clientWidth;
    const stageHeight = stageRect.height > 0 ? stageRect.height : stageEl.clientHeight;
    if (stageWidth <= 0 || stageHeight <= 0) return;

    const estimatedH = estimateVerticalRailHeight(railShortcutCount);
    const railEl = railRef.current;
    if (railEl && railEl.dataset.orientation === "vertical" && railEl.scrollHeight > 0) {
      verticalRailHeightRef.current = {
        count: railShortcutCount,
        height: Math.max(estimatedH, Math.ceil(railEl.scrollHeight)),
      };
    }
    const verticalHeight = verticalRailHeightRef.current?.count === railShortcutCount
      ? verticalRailHeightRef.current.height
      : estimatedH;
    const verticalWidth = stageWidth >= 640 ? 62 : 58;

    const obstacles: StageRect[] = [];
    const container = stageEl.parentElement;
    if (container) {
      const nodes = container.querySelectorAll(".thread-composer-surface, .composer-primary-action");
      nodes.forEach((node) => {
        const rect = node.getBoundingClientRect();
        if (rect.width <= 0 || rect.height <= 0) return;
        obstacles.push({
          left: rect.left - stageRect.left,
          top: rect.top - stageRect.top,
          right: rect.right - stageRect.left,
          bottom: rect.bottom - stageRect.top,
        });
      });
    }

    const next = computePluginRailLayout(
      { width: stageWidth, height: stageHeight },
      { width: verticalWidth, height: verticalHeight },
      obstacles,
      { hasOpenWindow },
    );
    setRailLayout((prev) =>
      prev.orientation === next.orientation
      && prev.top === next.top
      && prev.maxHeight === next.maxHeight
      && prev.handleTop === next.handleTop
        ? prev
        : next,
    );
  }, [hasOpenWindow, railShortcutCount]);

  // Event-driven composer avoidance: observe only the stage and active composer surface(s),
  // plus viewport resize and shell layout transitions (zero polling, zero global MutationObserver).
  useLayoutEffect(() => {
    if (!visible || !hasAnyPluginEntry) return;
    let rafId: number | null = null;
    let settleTimer: number | null = null;
    const observedComposers = new Set<Element>();
    const observer = typeof ResizeObserver !== "undefined" ? new ResizeObserver(() => scheduleMeasure()) : null;

    const syncObservedNodes = () => {
      if (!observer) return;
      const stageEl = stageRef.current;
      const container = stageEl?.parentElement;
      if (!container) return;
      const current = new Set<Element>(container.querySelectorAll(".thread-composer-surface"));
      for (const el of observedComposers) {
        if (!current.has(el)) {
          observer.unobserve(el);
          observedComposers.delete(el);
        }
      }
      for (const el of current) {
        if (!observedComposers.has(el)) {
          observer.observe(el);
          observedComposers.add(el);
        }
      }
    };

    const runMeasure = () => {
      syncObservedNodes();
      measureRailLayout();
    };

    const scheduleMeasure = () => {
      runMeasure();
      if (rafId !== null) window.cancelAnimationFrame(rafId);
      rafId = window.requestAnimationFrame(() => {
        rafId = null;
        runMeasure();
      });
      if (settleTimer !== null) window.clearTimeout(settleTimer);
      // One-shot settle recheck after resize/layout transitions (e.g. media-query breakpoint commit).
      settleTimer = window.setTimeout(() => {
        settleTimer = null;
        runMeasure();
      }, 100);
    };

    if (observer && stageRef.current) {
      observer.observe(stageRef.current);
    }
    scheduleMeasure();
    window.addEventListener("resize", scheduleMeasure);

    return () => {
      if (rafId !== null) window.cancelAnimationFrame(rafId);
      if (settleTimer !== null) window.clearTimeout(settleTimer);
      window.removeEventListener("resize", scheduleMeasure);
      observer?.disconnect();
    };
  }, [collapsed, hasAnyPluginEntry, layoutKey, measureRailLayout, visible]);

  // Zero-plugin zero-noise guarantee: render nothing at all when no plugins exist.
  if (!hasAnyPluginEntry) {
    return null;
  }

  const railShortcuts = authorizedViews.slice(0, MAX_RAIL_SHORTCUTS);
  const runningServicesCount = backgroundServices.filter((entry) => isRuntimeServiceActive(entry.service)).length;
  const minimizedCount = windowState.windows.filter((win) => win.mode === "minimized").length;
  const isHorizontalRail = railLayout.orientation === "horizontal";

  return (
    <div
      ref={stageRef}
      data-testid="chat-plugin-dock-layer"
      className="pointer-events-none absolute inset-0 z-30 overflow-hidden"
    >
      <LocalToastViewport surface="catalog" />

      {/* Truly independent floating plugin windows in stable DOM order */}
      {windowState.windows.map((win) => {
        const orderIndex = windowState.zOrder.indexOf(win.key);
        const zIndex = 40 + (orderIndex >= 0 ? orderIndex : 0);
        return (
          <PluginFloatingWindow
            key={win.key}
            win={win}
            zIndex={zIndex}
            focused={win.mode === "open" && win.key === frontKey}
            theme={theme}
            onFocus={handleFocusWindow}
            onMove={handleMoveWindow}
            onMinimize={handleMinimizeWindow}
            onClose={handleCloseWindow}
            onAuthorizationChanged={handleAuthorizationChanged}
          />
        );
      })}

      {/* All / Search popover drawer */}
      {drawerOpen && !collapsed ? (
        <aside
          role="dialog"
          aria-modal="false"
          aria-label={tx("pluginDock.allPluginsTitle", "Plugins")}
          data-testid="chat-plugin-drawer"
          style={
            isHorizontalRail
              ? {
                  right: "max(8px, env(safe-area-inset-right, 0px))",
                  top: "56px",
                }
              : {
                  right: "calc(max(8px, env(safe-area-inset-right, 0px)) + 68px)",
                }
          }
          className={cn(
            "pointer-events-auto absolute z-[70] flex max-h-[min(calc(100%-84px),460px)] w-[min(300px,calc(100vw-84px))] flex-col overflow-hidden rounded-[20px] border border-foreground/[0.1] bg-background/92 shadow-[0_18px_48px_hsl(var(--foreground)/0.14)] backdrop-blur-xl dark:border-white/[0.12] dark:bg-card/92 dark:shadow-[0_22px_54px_rgba(0,0,0,0.45)]",
            !isHorizontalRail && "top-1/2 -translate-y-1/2",
          )}
        >
          <div className="flex shrink-0 items-center gap-2 border-b border-foreground/[0.07] px-3 py-2.5 dark:border-white/[0.08]">
            <SearchIcon className="h-3.5 w-3.5 shrink-0 text-muted-foreground" aria-hidden />
            <input
              type="search"
              value={searchQuery}
              onChange={(event) => setSearchQuery(event.target.value)}
              placeholder={tx("pluginDock.searchPlaceholder", "Search plugins")}
              aria-label={tx("pluginDock.searchPlaceholder", "Search plugins")}
              data-testid="chat-plugin-drawer-search"
              className="min-w-0 flex-1 bg-transparent text-[13px] text-foreground placeholder:text-muted-foreground focus:outline-none"
            />
            {searchQuery ? (
              <button
                type="button"
                aria-label={tx("common.clearSearch", "Clear search")}
                onClick={() => setSearchQuery("")}
                className="grid h-6 w-6 shrink-0 place-items-center rounded-full text-muted-foreground hover:bg-foreground/[0.06] hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              >
                <X className="h-3 w-3" aria-hidden />
              </button>
            ) : null}
            <button
              type="button"
              aria-label={tx("common.close", "Close")}
              onClick={() => setDrawerOpen(false)}
              className="grid h-6 w-6 shrink-0 place-items-center rounded-full text-muted-foreground hover:bg-foreground/[0.06] hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            >
              <X className="h-3.5 w-3.5" aria-hidden />
            </button>
          </div>

          <div className="min-h-0 flex-1 space-y-3 overflow-y-auto overscroll-contain p-3">
            {filteredViews.length > 0 ? (
              <section data-testid="chat-plugin-drawer-windows" className="space-y-1.5">
                <h2 className="px-1 text-[11px] font-semibold uppercase tracking-wide text-muted-foreground">
                  {tx("pluginDock.windowsHeading", "Plugin windows")}
                </h2>
                <div className="space-y-1">
                  {filteredViews.map((entry) => {
                    const win = windowByKey.get(entry.key);
                    return (
                      <button
                        key={entry.key}
                        type="button"
                        data-testid={`drawer-open-view:${entry.plugin}:${entry.viewId}`}
                        onClick={() => handleOpenOrFocus(entry)}
                        className="flex w-full items-center gap-2.5 rounded-[12px] px-2.5 py-2 text-left transition-colors hover:bg-foreground/[0.05] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring dark:hover:bg-white/[0.06]"
                      >
                        <PluginMiniGlyph
                          displayName={entry.displayName}
                          plugin={entry.plugin}
                          logoUrl={entry.logoUrl}
                          brandColor={entry.brandColor}
                          size="md"
                        />
                        <div className="min-w-0 flex-1">
                          <div className="truncate text-[13px] font-medium text-foreground">
                            {entry.viewTitle}
                          </div>
                          <div className="truncate text-[11.5px] text-muted-foreground">
                            {entry.displayName}
                          </div>
                        </div>
                        {win ? (
                          <span
                            className={cn(
                              "shrink-0 rounded-full px-2 py-0.5 text-[10.5px] font-medium",
                              win.mode === "open"
                                ? "bg-emerald-500/12 text-emerald-700 dark:text-emerald-300"
                                : "bg-foreground/[0.07] text-muted-foreground dark:bg-white/[0.1]",
                            )}
                          >
                            {win.mode === "open"
                              ? tx("pluginDock.stateOpen", "Open")
                              : tx("pluginDock.stateMinimized", "Minimized")}
                          </span>
                        ) : null}
                      </button>
                    );
                  })}
                </div>
              </section>
            ) : null}

            {filteredServices.length > 0 ? (
              <section data-testid="chat-plugin-drawer-services" className="space-y-1.5">
                <h2 className="flex items-center gap-1.5 px-1 text-[11px] font-semibold uppercase tracking-wide text-muted-foreground">
                  <Server className="h-3 w-3" aria-hidden />
                  <span>{tx("pluginDock.servicesHeading", "Background services")}</span>
                </h2>
                <div className="space-y-1">
                  {filteredServices.map((entry) => (
                    <BackgroundServiceRow key={entry.plugin} entry={entry} />
                  ))}
                </div>
              </section>
            ) : null}

            {filteredViews.length === 0 && filteredServices.length === 0 ? (
              <p className="px-2 py-6 text-center text-[12.5px] text-muted-foreground">
                {tx("pluginDock.noMatchingPlugins", "No matching plugins")}
              </p>
            ) : null}
          </div>
        </aside>
      ) : null}

      {/* Right-edge floating glass rail OR collapsed slim pull handle */}
      {collapsed ? (
        <button
          type="button"
          data-testid="chat-plugin-rail-handle"
          aria-label={tx("pluginDock.expandRail", "Show plugins")}
          title={tx("pluginDock.expandRail", "Show plugins")}
          onClick={() => setCollapsed(false)}
          onPointerDown={handleSwipeStart}
          onPointerMove={handleHandleSwipeMove}
          onPointerUp={clearSwipe}
          onPointerCancel={clearSwipe}
          style={{
            right: "env(safe-area-inset-right, 0px)",
            top: `${railLayout.handleTop}px`,
            touchAction: "pan-y",
          }}
          className="pointer-events-auto absolute z-[65] flex h-20 w-6 flex-col items-center justify-center gap-1.5 rounded-l-[14px] border border-r-0 border-foreground/[0.12] bg-background/80 shadow-md backdrop-blur-xl transition-all hover:w-7 hover:bg-background/95 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring motion-reduce:transition-none dark:border-white/[0.14] dark:bg-card/80"
        >
          <span className="h-7 w-1 rounded-full bg-foreground/30 dark:bg-white/35" aria-hidden />
          {minimizedCount > 0 || runningServicesCount > 0 ? (
            <span
              className="h-1.5 w-1.5 rounded-full bg-emerald-500 dark:bg-emerald-400"
              aria-hidden
            />
          ) : null}
        </button>
      ) : (
        <nav
          ref={railRef}
          aria-label={tx("pluginDock.railLabel", "Plugins")}
          data-testid="chat-plugin-rail"
          data-orientation={railLayout.orientation}
          onPointerDown={handleSwipeStart}
          onPointerMove={handleRailSwipeMove}
          onPointerUp={clearSwipe}
          onPointerCancel={clearSwipe}
          style={{
            right: "max(8px, env(safe-area-inset-right, 0px))",
            top: `${railLayout.top}px`,
            maxHeight: `${railLayout.maxHeight}px`,
            touchAction: isHorizontalRail ? "pan-x" : "pan-y",
          }}
          className={cn(
            "pointer-events-auto absolute z-[65] flex items-center gap-1 overscroll-contain rounded-[22px] border border-foreground/[0.1] bg-background/84 shadow-[0_12px_36px_hsl(var(--foreground)/0.12)] backdrop-blur-xl dark:border-white/[0.12] dark:bg-card/84 dark:shadow-[0_14px_40px_rgba(0,0,0,0.42)]",
            isHorizontalRail
              ? "max-w-[calc(100%-16px)] flex-row overflow-x-auto px-1.5 py-1"
              : "w-[58px] flex-col overflow-y-auto px-1 py-1.5 sm:w-[62px]",
          )}
        >
          {railShortcuts.map((entry) => {
            const win = windowByKey.get(entry.key);
            const isOpen = win?.mode === "open";
            const isMinimized = win?.mode === "minimized";
            return (
              <button
                key={entry.key}
                type="button"
                data-testid={`rail-open-view:${entry.plugin}:${entry.viewId}`}
                aria-label={`${entry.viewTitle} (${entry.displayName})`}
                aria-pressed={isOpen || undefined}
                title={`${entry.viewTitle} (${entry.displayName})`}
                onClick={() => handleOpenOrFocus(entry)}
                className={cn(
                  "relative flex flex-col items-center gap-0.5 rounded-[14px] px-1 py-1.5 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                  isHorizontalRail ? "w-[52px] shrink-0" : "w-full",
                  isOpen
                    ? "bg-foreground/[0.09] dark:bg-white/[0.14]"
                    : "hover:bg-foreground/[0.06] dark:hover:bg-white/[0.08]",
                )}
              >
                <PluginMiniGlyph
                  displayName={entry.displayName}
                  plugin={entry.plugin}
                  logoUrl={entry.logoUrl}
                  brandColor={entry.brandColor}
                  size="sm"
                />
                <span className="max-w-full truncate text-[10px] font-medium leading-tight text-foreground/85">
                  {entry.viewTitle}
                </span>
                {isOpen ? (
                  <span
                    aria-hidden
                    className={cn(
                      "absolute rounded-full bg-foreground dark:bg-white",
                      isHorizontalRail
                        ? "bottom-0 left-1/2 h-[3px] w-4 -translate-x-1/2"
                        : "-right-0.5 top-1/2 h-4 w-[3px] -translate-y-1/2",
                    )}
                  />
                ) : isMinimized ? (
                  <span
                    aria-hidden
                    className={cn(
                      "absolute h-1.5 w-1.5 rounded-full bg-foreground/50 dark:bg-white/55",
                      isHorizontalRail
                        ? "bottom-0.5 left-1/2 -translate-x-1/2"
                        : "-right-0.5 top-1/2 -translate-y-1/2",
                    )}
                  />
                ) : null}
              </button>
            );
          })}

          {railShortcuts.length > 0 ? (
            <span
              className={cn(
                "shrink-0 bg-foreground/[0.09] dark:bg-white/[0.1]",
                isHorizontalRail ? "mx-0.5 h-6 w-px" : "my-0.5 h-px w-6",
              )}
              aria-hidden
            />
          ) : null}

          <button
            type="button"
            data-testid="chat-plugin-rail-all"
            aria-label={tx("pluginDock.allPlugins", "All plugins")}
            aria-expanded={drawerOpen}
            title={tx("pluginDock.allPlugins", "All plugins")}
            onClick={() => setDrawerOpen((prev) => !prev)}
            className={cn(
              "relative flex flex-col items-center gap-0.5 rounded-[14px] px-1 py-1.5 text-muted-foreground transition-colors hover:bg-foreground/[0.06] hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring dark:hover:bg-white/[0.08]",
              isHorizontalRail ? "w-[48px] shrink-0" : "w-full",
              drawerOpen && "bg-foreground/[0.09] text-foreground dark:bg-white/[0.14]",
            )}
          >
            <AppsIcon className="h-4 w-4 shrink-0" aria-hidden />
            <span className="max-w-full truncate text-[10px] font-medium leading-tight">
              {tx("settings.apps.allTypes", "All")}
            </span>
            {runningServicesCount > 0 ? (
              <span
                aria-hidden
                className="absolute right-1.5 top-1.5 h-1.5 w-1.5 rounded-full bg-emerald-500 dark:bg-emerald-400"
              />
            ) : null}
          </button>

          <button
            type="button"
            data-testid="chat-plugin-rail-fold"
            aria-label={tx("pluginDock.collapseRail", "Collapse rail")}
            title={tx("pluginDock.collapseRail", "Collapse rail")}
            onClick={() => {
              setDrawerOpen(false);
              setCollapsed(true);
            }}
            className={cn(
              "grid shrink-0 place-items-center rounded-[11px] text-muted-foreground transition-colors hover:bg-foreground/[0.06] hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring dark:hover:bg-white/[0.08]",
              isHorizontalRail ? "h-8 w-7" : "h-7 w-full",
            )}
          >
            <ChevronRight className="h-3.5 w-3.5" aria-hidden />
          </button>
        </nav>
      )}
    </div>
  );
}

function BackgroundServiceRow({ entry }: { entry: BackgroundServiceEntry }) {
  const { t } = useTranslation();
  const tx = (key: string, fallback: string) => t(key, { defaultValue: fallback });
  const meta = runtimeServiceStatusMeta(entry.service);
  return (
    <details
      data-testid={`drawer-service:${entry.plugin}`}
      className="group rounded-[12px] border border-foreground/[0.06] bg-foreground/[0.02] px-2.5 py-2 dark:border-white/[0.07] dark:bg-white/[0.025]"
    >
      <summary className="flex cursor-pointer list-none items-center gap-2.5 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">
        <PluginMiniGlyph
          displayName={entry.displayName}
          plugin={entry.plugin}
          logoUrl={entry.logoUrl}
          brandColor={entry.brandColor}
          size="sm"
        />
        <span className="min-w-0 flex-1 truncate text-[12.5px] font-medium text-foreground">
          {entry.displayName}
        </span>
        <span
          data-testid={`drawer-service-status:${entry.plugin}`}
          className={cn(
            "inline-flex shrink-0 items-center gap-1 rounded-full px-2 py-0.5 text-[10.5px] font-medium",
            meta.tone === "success" && "bg-emerald-500/12 text-emerald-700 dark:text-emerald-300",
            meta.tone === "warning" && "bg-amber-500/12 text-amber-700 dark:text-amber-300",
            meta.tone === "neutral" && "bg-foreground/[0.06] text-muted-foreground dark:bg-white/[0.09]",
          )}
        >
          <span className="h-1.5 w-1.5 rounded-full bg-current" aria-hidden />
          {tx(meta.labelKey, meta.fallback)}
        </span>
      </summary>
      <div className="mt-2 space-y-1 border-t border-foreground/[0.06] pt-2 text-[11.5px] leading-4 text-muted-foreground dark:border-white/[0.07]">
        {entry.description ? <p>{entry.description}</p> : null}
        <p className="text-[11px] opacity-85">
          {entry.service.status === "fingerprint_changed"
            ? tx("settings.apps.runtimeServiceChangedHint", "Package files changed. Review and re-authorize in gateway configuration.")
            : entry.service.status === "authorized"
              ? tx("settings.apps.runtimeServiceAuthorizedHint", "Authorized in gateway configuration. Restart the gateway to start this service.")
              : tx("settings.apps.runtimeServiceHint", "Runs as a background gateway service managed in configuration.")}
        </p>
      </div>
    </details>
  );
}
