import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Archive,
  ArchiveRestore,
  ArrowLeft,
  Check,
  Columns2,
  ListChecks,
  MoreHorizontal,
  PanelsTopLeft,
  Pencil,
  Pin,
  PinOff,
  Plus,
  Search,
  Trash2,
  Ungroup,
  X,
} from "lucide-react";
import { useTranslation } from "react-i18next";

import type { SidebarDeleteItem } from "@/components/ChatList";
import { SidebarTopicRename } from "@/components/SidebarTopicRename";
import {
  AutomationProtectedBadge,
  LiveElapsedBadge,
  SessionStatusDot,
  SplitGroupBadge,
  SubtlePinMark,
  useLiveClock,
} from "@/components/session/SessionVisuals";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { HoverHint } from "@/components/ui/hover-hint";
import { MAX_WORKBENCH_PANES } from "@/components/workbench/workbench-model";
import { hasAnyOverlayMounted } from "@/lib/dom-overlays";
import {
  formatCompactRelativeTime,
  type DecoupledWorkbenchGroup,
  type EnrichedSession,
  type ProjectWorkspaceGroup,
  type SessionIntelligenceSnapshot,
} from "@/lib/session-intelligence";
import { deriveTitle } from "@/lib/format";
import type { ChatSummary } from "@/lib/types";
import { cn } from "@/lib/utils";
import "./session-zen.css";

export type MissionControlTab = "open" | "done";

export interface MissionControlViewProps {
  intelligence: SessionIntelligenceSnapshot;
  temporarySessions?: ChatSummary[];
  loading?: boolean;
  activeKey: string | null;
  initialTab?: "open" | "done";
  selectedProjectId?: string | null;
  onSelectedProjectChange?: (projectId: string | null) => void;
  onSelectSession: (key: string) => void;
  onCloseTemporaryChat?: (key: string) => void;
  onSelectWorkbenchGroup: (tabKey: string) => void;
  onNewChat: () => void;
  onNewChatInProject: (projectPath: string, projectName: string) => void;
  onTogglePin: (key: string) => void;
  onArchiveMany: (keys: string[], archive: boolean) => void;
  onRequestDeleteMany: (items: SidebarDeleteItem[]) => void;
  onRequestRename: (key: string, title: string) => Promise<void>;
  onRequestRenameProject: (projectKey: string, label: string) => void;
  onRequestRenameTab?: (tabKey: string, label: string) => void;
  onCreateTab?: (paneKey: string) => void;
  onCreateGroup?: (paneKeys: string[]) => void;
  onAttachPanesToTab?: (tabKey: string, paneKeys: string[]) => void;
  onDetachPaneFromTab?: (tabKey: string, paneKey: string) => void;
  onDissolveTab?: (tabKey: string) => void;
}

export function MissionControlView({
  intelligence,
  temporarySessions = [],
  loading = false,
  activeKey,
  initialTab = "open",
  selectedProjectId = null,
  onSelectedProjectChange,
  onSelectSession,
  onCloseTemporaryChat,
  onSelectWorkbenchGroup,
  onNewChat,
  onNewChatInProject,
  onTogglePin,
  onArchiveMany,
  onRequestDeleteMany,
  onRequestRename,
  onRequestRenameProject,
  onRequestRenameTab,
  onCreateTab,
  onCreateGroup,
  onAttachPanesToTab,
  onDetachPaneFromTab,
  onDissolveTab,
}: MissionControlViewProps) {
  const { t, i18n } = useTranslation();
  const isZh = Boolean(i18n.resolvedLanguage?.startsWith("zh"));
  const [tab, setTab] = useState<MissionControlTab>(initialTab);
  const [localProjectFilter, setLocalProjectFilter] = useState<string | null>(selectedProjectId);
  const [selectedKeys, setSelectedKeys] = useState<Set<string>>(() => new Set());
  const [recentlyGroupedKeys, setRecentlyGroupedKeys] = useState<Set<string>>(() => new Set());
  const [recentlyUpdatedGroupKey, setRecentlyUpdatedGroupKey] = useState<string | null>(null);
  const [recentlyCreatedGroupKeys, setRecentlyCreatedGroupKeys] = useState<Set<string>>(() => new Set());
  const prevGroupKeysRef = useRef<Set<string> | null>(null);
  const groupFeedbackTimersRef = useRef<number[]>([]);
  const hasSelection = selectedKeys.size > 0;
  const [doneFilter, setDoneFilter] = useState("");
  const [renamingKey, setRenamingKey] = useState<string | null>(null);
  const [completingKeys, setCompletingKeys] = useState<Set<string>>(() => new Set());
  const [focusedKey, setFocusedKey] = useState<string | null>(null);
  const containerRef = useRef<HTMLDivElement | null>(null);
  const completionTimersRef = useRef<number[]>([]);

  useEffect(() => () => {
    for (const id of completionTimersRef.current) window.clearTimeout(id);
  }, []);

  useEffect(() => {
    setTab(initialTab);
  }, [initialTab]);

  useEffect(() => {
    setLocalProjectFilter(selectedProjectId);
  }, [selectedProjectId]);

  const projectFilter = onSelectedProjectChange ? selectedProjectId : localProjectFilter;
  const setProjectFilter = useCallback((next: string | null) => {
    setLocalProjectFilter(next);
    onSelectedProjectChange?.(next);
  }, [onSelectedProjectChange]);

  const selectedProject = useMemo(
    () => (projectFilter ? intelligence.projects.find((group) => group.project.id === projectFilter) ?? null : null),
    [intelligence.projects, projectFilter],
  );

  useEffect(() => {
    if (projectFilter && !selectedProject) {
      setProjectFilter(null);
    }
  }, [projectFilter, selectedProject, setProjectFilter]);

  const nowMs = useLiveClock(intelligence.running.length > 0, 1000);

  // Live items (recovery + running) get the quiet top grid ONLY in "All projects" view.
  // They are excluded from the project list below so NO session ever renders twice!
  const liveNowItems = useMemo(() => {
    if (projectFilter) return [];
    return [...intelligence.recovery, ...intelligence.running];
  }, [intelligence.recovery, intelligence.running, projectFilter]);

  const liveNowKeySet = useMemo(
    () => new Set(liveNowItems.map((item) => item.session.key)),
    [liveNowItems],
  );

  const visibleProjects = useMemo(() => {
    const base = projectFilter
      ? intelligence.projects.filter((group) => group.project.id === projectFilter)
      : intelligence.projects;
    return base
      .map((group) => ({
        ...group,
        openSessions: projectFilter
          ? group.openSessions
          : group.openSessions.filter((item) => !liveNowKeySet.has(item.session.key)),
      }))
      .filter((group) => group.openSessions.length > 0);
  }, [intelligence.projects, liveNowKeySet, projectFilter]);

  const filteredCleanup = useMemo(() => {
    if (!projectFilter) return intelligence.cleanupCandidates;
    return intelligence.cleanupCandidates.filter((item) => item.project.id === projectFilter);
  }, [intelligence.cleanupCandidates, projectFilter]);

  const filteredWorkbenchGroups = useMemo(() => {
    if (!projectFilter) return intelligence.workbenchGroups;
    return intelligence.workbenchGroups.filter((group) =>
      group.panes.some((pane) => pane.project.id === projectFilter),
    );
  }, [intelligence.workbenchGroups, projectFilter]);

  const projectScopedArchived = useMemo(() => {
    if (!projectFilter) return intelligence.archived;
    return intelligence.archived.filter((item) => item.project.id === projectFilter);
  }, [intelligence.archived, projectFilter]);

  const filteredArchived = useMemo(() => {
    const needle = doneFilter.trim().toLowerCase();
    if (!needle) return projectScopedArchived;
    return projectScopedArchived.filter((item) => (
      item.title.toLowerCase().includes(needle)
      || item.project.name.toLowerCase().includes(needle)
      || (item.session.handle?.name.toLowerCase().includes(needle) ?? false)
    ));
  }, [doneFilter, projectScopedArchived]);

  const selectableSessions = useMemo(
    () => visibleProjects.flatMap((group) => group.openSessions),
    [visibleProjects],
  );
  const selectableKeySet = useMemo(
    () => new Set(selectableSessions.map((item) => item.session.key)),
    [selectableSessions],
  );

  const joinableGroups = useMemo(
    () => intelligence.workbenchGroups.filter((group) => group.panes.length < MAX_WORKBENCH_PANES),
    [intelligence.workbenchGroups],
  );
  const selectedKeysList = useMemo(
    () => Array.from(selectedKeys),
    [selectedKeys],
  );
  const selectedCanCreateGroup = Boolean(
    onCreateGroup && selectedKeysList.length > 0 && selectedKeysList.length <= MAX_WORKBENCH_PANES,
  );
  const selectedJoinableGroups = useMemo(
    () => (onAttachPanesToTab
      ? joinableGroups.filter((group) => {
          const existingKeys = new Set(group.panes.map((pane) => pane.session.key));
          const additions = selectedKeysList.filter((key) => !existingKeys.has(key));
          return additions.length > 0 && group.panes.length + additions.length <= MAX_WORKBENCH_PANES;
        })
      : []),
    [joinableGroups, onAttachPanesToTab, selectedKeysList],
  );

  // Prune selection when items leave the visible list; clear selection on tab change or empty list.
  useEffect(() => {
    if (tab !== "open" || selectableSessions.length === 0) {
      setSelectedKeys(new Set());
      return;
    }
    setSelectedKeys((current) => {
      if (current.size === 0) return current;
      const next = new Set(Array.from(current).filter((key) => selectableKeySet.has(key)));
      return next.size === current.size ? current : next;
    });
  }, [selectableKeySet, selectableSessions.length, tab]);

  const navigableKeys = useMemo(
    () => [
      ...liveNowItems.map((item) => item.session.key),
      ...visibleProjects.flatMap((group) => group.openSessions.map((item) => item.session.key)),
    ],
    [liveNowItems, visibleProjects],
  );

  useEffect(() => {
    if (tab !== "open") {
      setFocusedKey(null);
      return;
    }
    setFocusedKey((current) => (current && navigableKeys.includes(current) ? current : null));
  }, [navigableKeys, tab]);

  useEffect(() => {
    if (!focusedKey || !containerRef.current) return;
    const rows = containerRef.current.querySelectorAll<HTMLElement>("[data-mission-session-row]");
    for (const row of rows) {
      if (row.getAttribute("data-mission-session-row") === focusedKey) {
        if (typeof row.scrollIntoView === "function") {
          const reducedMotion = typeof window !== "undefined"
            && typeof window.matchMedia === "function"
            && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
          row.scrollIntoView({ block: "nearest", behavior: reducedMotion ? "auto" : "smooth" });
        }
        break;
      }
    }
  }, [focusedKey]);

  const completeSessionWithRitual = useCallback((key: string) => {
    if (completingKeys.has(key)) return;
    if (focusedKey === key) {
      const idx = navigableKeys.indexOf(key);
      if (idx !== -1) {
        const nextKey = navigableKeys[idx + 1] ?? navigableKeys[idx - 1] ?? null;
        setFocusedKey(nextKey === key ? null : nextKey);
      }
    }
    setCompletingKeys((current) => new Set(current).add(key));
    const timer = window.setTimeout(() => {
      onArchiveMany([key], true);
      setCompletingKeys((current) => {
        const next = new Set(current);
        next.delete(key);
        return next;
      });
    }, 180);
    completionTimersRef.current.push(timer);
  }, [completingKeys, focusedKey, navigableKeys, onArchiveMany]);

  useEffect(() => {
    if (tab !== "open" || renamingKey !== null) return;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.metaKey || event.ctrlKey || event.altKey) return;
      if (hasAnyOverlayMounted()) return;
      const target = event.target as HTMLElement | null;
      if (
        target
        && (
          target.tagName === "INPUT"
          || target.tagName === "TEXTAREA"
          || target.tagName === "SELECT"
          || target.isContentEditable
        )
      ) {
        return;
      }
      if (event.key === "Escape") {
        if (hasSelection) {
          event.preventDefault();
          setSelectedKeys(new Set());
          return;
        }
        if (focusedKey !== null) {
          event.preventDefault();
          setFocusedKey(null);
        }
        return;
      }
      if (navigableKeys.length === 0) return;

      if (event.key === "ArrowDown" || event.key === "j") {
        event.preventDefault();
        setFocusedKey((current) => {
          const idx = current ? navigableKeys.indexOf(current) : -1;
          return navigableKeys[(idx + 1) % navigableKeys.length];
        });
      } else if (event.key === "ArrowUp" || event.key === "k") {
        event.preventDefault();
        setFocusedKey((current) => {
          const idx = current ? navigableKeys.indexOf(current) : 0;
          return navigableKeys[(idx - 1 + navigableKeys.length) % navigableKeys.length];
        });
      } else if (event.key === "Enter" && focusedKey && navigableKeys.includes(focusedKey)) {
        event.preventDefault();
        onSelectSession(focusedKey);
      } else if (event.key === "e" && focusedKey && navigableKeys.includes(focusedKey)) {
        const item = intelligence.byKey.get(focusedKey);
        if (
          item
          && item.session.projectLocked !== false
          && item.attention !== "running"
          && item.attention !== "recovery"
        ) {
          event.preventDefault();
          completeSessionWithRitual(focusedKey);
        }
      }
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [completeSessionWithRitual, focusedKey, hasSelection, intelligence.byKey, navigableKeys, onSelectSession, renamingKey, tab]);

  const projectTabs = useMemo(
    () => intelligence.projects.filter((group) => {
      if (group.project.id === projectFilter) return true;
      if (tab === "done") return group.archivedSessions.length > 0;
      return group.openSessions.length > 0;
    }),
    [intelligence.projects, projectFilter, tab],
  );

  const beginInlineRename = (item: EnrichedSession) => {
    setRenamingKey(item.session.key);
  };

  const toggleSelectKey = useCallback((key: string) => {
    setSelectedKeys((current) => {
      const next = new Set(current);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  }, []);

  const allSelectableSelected = selectableSessions.length > 0 && selectedKeys.size === selectableSessions.length;
  const selectedArchivableKeys = useMemo(
    () => selectableSessions
      .filter((item) => selectedKeys.has(item.session.key) && item.session.projectLocked !== false)
      .map((item) => item.session.key),
    [selectableSessions, selectedKeys],
  );
  const selectedDeleteItems = useMemo<SidebarDeleteItem[]>(
    () => selectableSessions
      .filter((item) => selectedKeys.has(item.session.key))
      .map((item) => ({ key: item.session.key, label: item.title })),
    [selectableSessions, selectedKeys],
  );

  const tabRailRef = useRef<HTMLDivElement | null>(null);
  const [tabRailFade, setTabRailFade] = useState<"none" | "left" | "right" | "both">("none");

  const centerTabInRail = useCallback((button: HTMLElement | null) => {
    const rail = tabRailRef.current;
    if (!rail || !button || rail.scrollWidth <= rail.clientWidth) return;
    const targetLeft = button.offsetLeft + button.offsetWidth / 2 - rail.clientWidth / 2;
    const clamped = Math.max(0, Math.min(targetLeft, rail.scrollWidth - rail.clientWidth));
    rail.scrollTo?.({ left: clamped, behavior: "smooth" });
  }, []);

  useEffect(() => {
    const rail = tabRailRef.current;
    if (!rail) return;
    const updateFade = () => {
      const canLeft = rail.scrollLeft > 2;
      const canRight = rail.scrollLeft + rail.clientWidth < rail.scrollWidth - 2;
      setTabRailFade(canLeft && canRight ? "both" : canLeft ? "left" : canRight ? "right" : "none");
    };
    const onWheel = (event: WheelEvent) => {
      if (rail.scrollWidth <= rail.clientWidth) return;
      if (Math.abs(event.deltaY) <= Math.abs(event.deltaX)) return;
      event.preventDefault();
      rail.scrollLeft += event.deltaY;
    };
    updateFade();
    rail.addEventListener("scroll", updateFade, { passive: true });
    rail.addEventListener("wheel", onWheel, { passive: false });
    const observer = typeof ResizeObserver !== "undefined" ? new ResizeObserver(updateFade) : null;
    observer?.observe(rail);
    return () => {
      rail.removeEventListener("scroll", updateFade);
      rail.removeEventListener("wheel", onWheel);
      observer?.disconnect();
    };
  }, [projectTabs.length]);

  useEffect(() => {
    const rail = tabRailRef.current;
    if (!rail) return;
    const selected = rail.querySelector<HTMLElement>('[role="tab"][aria-selected="true"]');
    if (selected) centerTabInRail(selected);
  }, [projectFilter, centerTabInRail]);

  useEffect(() => () => {
    for (const timer of groupFeedbackTimersRef.current) {
      window.clearTimeout(timer);
    }
    groupFeedbackTimersRef.current = [];
  }, []);

  // Detect newly created groups so their row animates in smoothly.
  useEffect(() => {
    const nextKeys = new Set(intelligence.workbenchGroups.map((group) => group.tabKey));
    const prevKeys = prevGroupKeysRef.current;
    prevGroupKeysRef.current = nextKeys;
    if (!prevKeys) return;
    const added = [...nextKeys].filter((key) => !prevKeys.has(key));
    if (added.length === 0) return;
    setRecentlyCreatedGroupKeys((current) => {
      const next = new Set(current);
      for (const key of added) next.add(key);
      return next;
    });
    const timer = window.setTimeout(() => {
      setRecentlyCreatedGroupKeys((current) => {
        const next = new Set(current);
        for (const key of added) next.delete(key);
        return next;
      });
    }, 800);
    groupFeedbackTimersRef.current.push(timer);
  }, [intelligence.workbenchGroups]);

  const pulseGroupedFeedback = useCallback((paneKeys: string[], targetTabKey?: string) => {
    if (paneKeys.length > 0) {
      setRecentlyGroupedKeys((current) => {
        const next = new Set(current);
        for (const key of paneKeys) next.add(key);
        return next;
      });
      const rowTimer = window.setTimeout(() => {
        setRecentlyGroupedKeys((current) => {
          const next = new Set(current);
          for (const key of paneKeys) next.delete(key);
          return next;
        });
      }, 760);
      groupFeedbackTimersRef.current.push(rowTimer);
    }
    if (targetTabKey) {
      setRecentlyUpdatedGroupKey(null);
      const frameTimer = window.setTimeout(() => {
        setRecentlyUpdatedGroupKey(targetTabKey);
      }, 16);
      const clearTimer = window.setTimeout(() => {
        setRecentlyUpdatedGroupKey((current) => (current === targetTabKey ? null : current));
      }, 820);
      groupFeedbackTimersRef.current.push(frameTimer, clearTimer);
    }
  }, []);

  const attachPanesWithFeedback = useCallback(
    (tabKey: string, paneKeys: string[]) => {
      if (!onAttachPanesToTab) return;
      onAttachPanesToTab(tabKey, paneKeys);
      pulseGroupedFeedback(paneKeys, tabKey);
    },
    [onAttachPanesToTab, pulseGroupedFeedback],
  );

  const createGroupWithFeedback = useCallback(
    (paneKeys: string[]) => {
      if (!onCreateGroup) return;
      onCreateGroup(paneKeys);
      pulseGroupedFeedback(paneKeys);
    },
    [onCreateGroup, pulseGroupedFeedback],
  );

  const createTabWithFeedback = useCallback(
    (paneKey: string) => {
      if (!onCreateTab) return;
      onCreateTab(paneKey);
      pulseGroupedFeedback([paneKey]);
    },
    [onCreateTab, pulseGroupedFeedback],
  );

  const handleEmptyNewChat = () => {
    if (selectedProject && !selectedProject.project.isGeneral && selectedProject.project.path) {
      onNewChatInProject(selectedProject.project.path, selectedProject.project.name);
      return;
    }
    onNewChat();
  };

  return (
    <div
      ref={containerRef}
      data-testid="mission-control-view"
      className="zen-surface-enter relative h-full min-h-0 w-full overflow-y-auto overscroll-contain bg-background [scrollbar-gutter:stable] sm:[scrollbar-gutter:stable_both-edges]"
    >
      <div className="mx-auto flex w-full max-w-[780px] flex-col gap-8 px-5 pb-16 sm:gap-9 sm:px-10">
        {/* Single Quiet Navigation Row: Full-width Projects + compact overflow menu */}
        <header className="sticky top-0 z-20 flex items-end justify-between gap-2 border-b border-border/40 bg-background pt-6 sm:pt-8">
          <div
            ref={tabRailRef}
            role="tablist"
            aria-label={isZh ? "项目" : "Projects"}
            className={cn(
              "zen-no-scrollbar relative flex min-w-0 flex-1 items-center gap-4 overflow-x-auto text-[13.5px] leading-5 sm:gap-5",
              tabRailFade === "right" && "zen-scroll-fade-right pr-6",
              tabRailFade === "left" && "zen-scroll-fade-left",
              tabRailFade === "both" && "zen-scroll-fade-both pr-6",
            )}
          >
            <button
              type="button"
              role="tab"
              aria-selected={projectFilter === null}
              onClick={(event) => {
                setProjectFilter(null);
                centerTabInRail(event.currentTarget);
              }}
              className={cn(
                "relative shrink-0 pb-2.5 transition-colors sm:pb-3",
                projectFilter === null
                  ? "font-medium text-foreground after:absolute after:inset-x-0 after:bottom-0 after:h-[1.5px] after:rounded-full after:bg-foreground"
                  : "text-muted-foreground/65 hover:text-foreground",
              )}
            >
              {isZh ? "全部" : "All"}
            </button>
            {projectTabs.map((group) => {
              const selected = projectFilter === group.project.id;
              return (
                <button
                  key={group.project.id}
                  type="button"
                  role="tab"
                  aria-selected={selected}
                  onClick={(event) => {
                    setProjectFilter(selected ? null : group.project.id);
                    centerTabInRail(event.currentTarget);
                  }}
                  className={cn(
                    "relative inline-flex shrink-0 items-center pb-2.5 transition-colors sm:pb-3",
                    selected
                      ? "font-medium text-foreground after:absolute after:inset-x-0 after:bottom-0 after:h-[1.5px] after:rounded-full after:bg-foreground"
                      : "text-muted-foreground/65 hover:text-foreground",
                  )}
                >
                  <span className="max-w-[9.5rem] truncate">{group.project.name}</span>
                </button>
              );
            })}
          </div>

          <div className="shrink-0 pb-2">
            <DropdownMenu modal={false}>
              <DropdownMenuTrigger asChild>
                <button
                  type="button"
                  data-testid="mission-control-more-menu"
                  aria-label={isZh ? "更多操作" : "More actions"}
                  className="inline-flex h-7 w-7 items-center justify-center rounded-md text-muted-foreground/65 transition-colors hover:bg-foreground/[0.05] hover:text-foreground data-[state=open]:bg-foreground/[0.06] data-[state=open]:text-foreground"
                >
                  <MoreHorizontal className="h-4 w-4" aria-hidden />
                </button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end" className="w-40">
                {tab === "open" && filteredCleanup.length > 0 ? (
                  <DropdownMenuItem
                    data-testid="mission-control-select-stale-menu"
                    onSelect={() => {
                      setSelectedKeys(new Set(
                        filteredCleanup
                          .map((item) => item.session.key)
                          .filter((key) => selectableKeySet.has(key)),
                      ));
                    }}
                  >
                    <ListChecks className="h-3.5 w-3.5" aria-hidden />
                    {isZh ? "选中 7 天未活跃" : "Select stale 7d"}
                  </DropdownMenuItem>
                ) : null}
                <DropdownMenuItem
                  data-testid="mission-control-archived-toggle"
                  onSelect={() => setTab((current) => (current === "done" ? "open" : "done"))}
                >
                  {tab === "done" ? (
                    <>
                      <ArrowLeft className="h-3.5 w-3.5" aria-hidden />
                      {isZh ? "当前会话" : "Active"}
                    </>
                  ) : (
                    <>
                      <Archive className="h-3.5 w-3.5" aria-hidden />
                      {isZh ? "已归档" : "Archived"}
                    </>
                  )}
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
          </div>
        </header>

        {tab === "open" ? (
          <div key="tab-open" className={cn("zen-tab-enter flex flex-col gap-9 sm:gap-10", hasSelection && "pb-16")}>
            {/* Running / Waiting — same serene flat editorial list as projects */}
            {liveNowItems.length > 0 ? (
              <section aria-label={isZh ? "进行中" : "Active"} className="space-y-1">
                <div className="mb-0.5 flex items-center justify-between gap-2 border-b border-border/30 pb-1.5 dark:border-white/[0.06]">
                  <h2 className="truncate text-[12px] font-medium tracking-[0.02em] text-muted-foreground/80">
                    {isZh ? "进行中" : "Active"}
                  </h2>
                </div>
                <ul>
                  {liveNowItems.map((item) => (
                    <LiveSessionRow
                      key={item.session.key}
                      item={item}
                      showProject={projectFilter === null}
                      isFocused={item.session.key === focusedKey}
                      isZh={isZh}
                      nowMs={nowMs}
                      locale={i18n.resolvedLanguage}
                      onOpen={() => onSelectSession(item.session.key)}
                    />
                  ))}
                </ul>
              </section>
            ) : null}

            {/* Split Workspace Groups — same serene flat editorial list as projects (desktop only) */}
            {filteredWorkbenchGroups.length > 0 ? (
              <section aria-label={isZh ? "分组" : "Groups"} className="hidden space-y-1 md:block">
                <div className="mb-0.5 flex items-center justify-between gap-2 border-b border-border/30 pb-1.5 dark:border-white/[0.06]">
                  <h2 className="truncate text-[12px] font-medium tracking-[0.02em] text-muted-foreground/80">
                    {isZh ? "分组" : "Groups"}
                  </h2>
                </div>
                <ul>
                  {filteredWorkbenchGroups.map((group) => (
                    <GroupSessionRow
                      key={group.tabKey}
                      group={group}
                      isZh={isZh}
                      isNewlyCreated={recentlyCreatedGroupKeys.has(group.tabKey)}
                      isRecentlyUpdated={recentlyUpdatedGroupKey === group.tabKey}
                      onOpen={() => onSelectWorkbenchGroup(group.tabKey)}
                      onDetachPane={onDetachPaneFromTab ? (paneKey) => onDetachPaneFromTab(group.tabKey, paneKey) : undefined}
                      onRename={onRequestRenameTab ? () => onRequestRenameTab(group.tabKey, group.title) : undefined}
                      onDissolve={onDissolveTab ? () => onDissolveTab(group.tabKey) : undefined}
                    />
                  ))}
                </ul>
              </section>
            ) : null}

            {/* Temporary Chats (ephemeral, unpersisted) */}
            {temporarySessions.length > 0 && projectFilter === null ? (
              <section
                aria-label={t("chat.groups.temporary", { defaultValue: "Temporary chats" })}
                className="space-y-2"
              >
                <div className="flex items-center gap-2 text-[12px] text-muted-foreground/75">
                  <span className="font-medium text-foreground/80">
                    {t("chat.groups.temporary", { defaultValue: "Temporary chats" })}
                  </span>
                </div>
                <div className="divide-y divide-border/30 border-t border-border/35 dark:divide-white/[0.05] dark:border-white/[0.06]">
                  {temporarySessions.map((session) => {
                    const label = session.title?.trim() || deriveTitle(session.preview, t("chat.temporaryChat", { defaultValue: "Temporary chat" }));
                    const isActive = session.key === activeKey;
                    return (
                      <div
                        key={session.key}
                        className={cn(
                          "group/row flex items-center gap-2.5 py-2.5 transition-colors",
                          isActive && "text-foreground",
                        )}
                      >
                        <button
                          type="button"
                          onClick={() => onSelectSession(session.key)}
                          className="flex min-w-0 flex-1 items-center gap-2.5 text-left"
                        >
                          <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-amber-500/75" aria-hidden />
                          <span className={cn("truncate text-[13.5px]", isActive ? "font-medium text-foreground" : "text-foreground/85 group-hover/row:text-foreground")}>
                            {label}
                          </span>
                        </button>
                        {onCloseTemporaryChat ? (
                          <button
                            type="button"
                            aria-label={t("chat.temporary.closeAction", { title: label, defaultValue: `Close temporary chat: ${label}` })}
                            onClick={() => onCloseTemporaryChat(session.key)}
                            className="inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-md text-muted-foreground/60 transition-colors hover:bg-foreground/[0.06] hover:text-foreground"
                          >
                            <X className="h-3.5 w-3.5" aria-hidden />
                          </button>
                        ) : null}
                      </div>
                    );
                  })}
                </div>
              </section>
            ) : null}

            {/* Borderless Single-Line Project Lists (Zero duplication with Live tiles above!) */}
            {loading && visibleProjects.length === 0 && liveNowItems.length === 0 && temporarySessions.length === 0 ? (
              <div className="flex flex-col items-center justify-center py-24 text-center">
                <p className="text-[13px] text-muted-foreground/75">
                  {t("common.loading", { defaultValue: "Loading" })}
                </p>
              </div>
            ) : visibleProjects.length === 0 && liveNowItems.length === 0 && temporarySessions.length === 0 ? (
              <div className="flex flex-col items-center justify-center gap-3 py-24 text-center">
                <p className="text-[14px] text-muted-foreground/80">
                  {isZh ? "暂无会话" : "No active sessions"}
                </p>
                <button
                  type="button"
                  onClick={handleEmptyNewChat}
                  className="inline-flex h-8 items-center gap-1.5 rounded-full bg-foreground/[0.06] px-3.5 text-[12.5px] font-medium text-foreground transition-colors hover:bg-foreground/[0.1]"
                >
                  <Plus className="h-3.5 w-3.5" aria-hidden />
                  <span>
                    {selectedProject && !selectedProject.project.isGeneral
                      ? (isZh ? `在 ${selectedProject.project.name} 新建` : `New in ${selectedProject.project.name}`)
                      : t("sidebar.newChat")}
                  </span>
                </button>
              </div>
            ) : (
              <div className="space-y-8">
                {visibleProjects.map((group) => (
                  <ProjectSection
                    key={group.project.id}
                    group={group}
                    isFilteredProject={projectFilter !== null}
                    focusedKey={focusedKey}
                    completingKeys={completingKeys}
                    nowMs={nowMs}
                    isZh={isZh}
                    locale={i18n.resolvedLanguage}
                    renamingKey={renamingKey}
                    onBeginRename={beginInlineRename}
                    onCommitRename={onRequestRename}
                    onCancelRename={() => setRenamingKey(null)}
                    selectedKeys={selectedKeys}
                    onToggleSelect={toggleSelectKey}
                    onOpenArchived={() => {
                      setProjectFilter(group.project.id);
                      setTab("done");
                    }}
                    onSelectSession={onSelectSession}
                    onNewChatInProject={onNewChatInProject}
                    onNewChat={onNewChat}
                    onTogglePin={onTogglePin}
                    onCompleteSession={completeSessionWithRitual}
                    onRequestDeleteMany={onRequestDeleteMany}
                    onRequestRenameProject={onRequestRenameProject}
                    onCreateTab={onCreateTab ? createTabWithFeedback : undefined}
                    joinableGroups={joinableGroups}
                    onAttachPaneToTab={onAttachPanesToTab ? (tabKey, paneKey) => attachPanesWithFeedback(tabKey, [paneKey]) : undefined}
                    onDetachPaneFromTab={onDetachPaneFromTab}
                    recentlyGroupedKeys={recentlyGroupedKeys}
                  />
                ))}
              </div>
            )}
          </div>
        ) : (
          /* Serene Done View */
          <section key="tab-done" className="zen-tab-enter space-y-5">
            <div className="flex items-center justify-between gap-3">
              <div className="flex min-w-0 flex-1 items-center gap-2.5">
                <button
                  type="button"
                  onClick={() => setTab("open")}
                  className="inline-flex h-8 shrink-0 items-center gap-1 rounded-lg px-2 text-[12.5px] text-muted-foreground transition-colors hover:bg-foreground/[0.05] hover:text-foreground"
                >
                  <ArrowLeft className="h-3.5 w-3.5" aria-hidden />
                  <span>{isZh ? "返回" : "Back"}</span>
                </button>
                <div className="relative max-w-xs flex-1">
                  <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted-foreground/55" aria-hidden />
                  <input
                    value={doneFilter}
                    onChange={(event) => setDoneFilter(event.target.value)}
                    onKeyDown={(event) => {
                      if (event.key === "Escape" && doneFilter) {
                        event.preventDefault();
                        setDoneFilter("");
                      }
                    }}
                    placeholder={isZh ? "筛选已归档" : "Filter archived"}
                    className="h-8 w-full rounded-lg border border-border/50 bg-foreground/[0.025] pl-8 pr-7 text-[13px] text-foreground outline-none transition-colors placeholder:text-muted-foreground/55 focus:border-foreground/30 focus:bg-background dark:border-white/[0.08] dark:bg-white/[0.03] dark:focus:border-white/25 dark:focus:bg-background"
                  />
                  {doneFilter ? (
                    <button
                      type="button"
                      aria-label={isZh ? "清除筛选" : "Clear filter"}
                      onClick={() => setDoneFilter("")}
                      className="absolute right-1.5 top-1/2 inline-flex h-5 w-5 -translate-y-1/2 items-center justify-center rounded-full text-muted-foreground/55 transition-colors hover:bg-foreground/[0.06] hover:text-foreground"
                    >
                      <X className="h-3 w-3" aria-hidden />
                    </button>
                  ) : null}
                </div>
              </div>
              {filteredArchived.length > 0 ? (
                <button
                  type="button"
                  onClick={() => onArchiveMany(filteredArchived.map((item) => item.session.key), false)}
                  className="inline-flex shrink-0 items-center gap-1.5 rounded-md px-2 py-1 text-[12px] text-muted-foreground/70 transition-colors hover:bg-foreground/[0.04] hover:text-foreground"
                >
                  <ArchiveRestore className="h-3.5 w-3.5" aria-hidden />
                  <span>{isZh ? "全部恢复" : "Restore all"}</span>
                </button>
              ) : null}
            </div>

            {filteredArchived.length === 0 ? (
              <div className="py-16 text-center text-[13.5px] text-muted-foreground/70">
                {doneFilter.trim()
                  ? (isZh ? "没有匹配结果" : "No matches")
                  : (isZh ? "暂无已归档" : "No archived sessions")}
              </div>
            ) : (
              <ul className="space-y-0.5">
                {filteredArchived.map((item) => (
                  <li
                    key={item.session.key}
                    className="group -mx-3 flex items-center gap-3 rounded-xl px-3 py-2.5 transition-colors hover:bg-foreground/[0.032] dark:hover:bg-white/[0.035]"
                  >
                    <button
                      type="button"
                      onClick={() => onSelectSession(item.session.key)}
                      className="flex min-w-0 flex-1 items-baseline gap-2.5 text-left"
                    >
                      <span className="min-w-0 flex-1 truncate text-[13.5px] text-foreground/75 transition-colors group-hover:text-foreground">
                        {item.title}
                      </span>
                      <span className="shrink-0 text-[12px] text-muted-foreground/50">{item.project.name}</span>
                      {item.automationCount > 0 ? (
                        <span className="inline-flex shrink-0 self-center">
                          <AutomationProtectedBadge count={item.automationCount} />
                        </span>
                      ) : null}
                    </button>

                    <div className="relative flex shrink-0 items-center gap-1">
                      <span className="text-[12px] tabular-nums text-muted-foreground/55 transition-opacity duration-150 media-hover:group-hover:opacity-0 media-hover:group-focus-within:opacity-0">
                        {formatCompactRelativeTime(item.updatedMs, i18n.resolvedLanguage, nowMs)}
                      </span>
                      <div className="flex items-center gap-0.5 transition-all duration-150 media-hover:pointer-events-none media-hover:absolute media-hover:right-0 media-hover:translate-x-1 media-hover:opacity-0 media-hover:group-hover:pointer-events-auto media-hover:group-hover:translate-x-0 media-hover:group-hover:opacity-100 media-hover:group-focus-within:pointer-events-auto media-hover:group-focus-within:translate-x-0 media-hover:group-focus-within:opacity-100">
                        <button
                          type="button"
                          aria-label={isZh ? `恢复：${item.title}` : `Restore: ${item.title}`}
                          onClick={() => onArchiveMany([item.session.key], false)}
                          className="inline-flex h-7 items-center gap-1 rounded-lg px-1.5 text-[12px] text-muted-foreground hover:bg-foreground/[0.05] hover:text-foreground media-hover:px-2"
                        >
                          <ArchiveRestore className="h-3.5 w-3.5" aria-hidden />
                          <span className="hidden media-hover:inline">{isZh ? "恢复" : "Restore"}</span>
                        </button>
                        <button
                          type="button"
                          aria-label={t("chat.delete")}
                          onClick={() => onRequestDeleteMany([{ key: item.session.key, label: item.title }])}
                          className="inline-flex h-7 w-7 items-center justify-center rounded-lg text-muted-foreground hover:bg-destructive/10 hover:text-destructive"
                        >
                          <Trash2 className="h-3.5 w-3.5" aria-hidden />
                        </button>
                      </div>
                    </div>
                  </li>
                ))}
              </ul>
            )}
          </section>
        )}
      </div>

      {/* Floating Concentric Pill Bar for Batch Selection */}
      {tab === "open" && hasSelection ? (
        <div
          data-testid="mission-control-batch-bar"
          className="fixed bottom-6 left-1/2 z-30 inline-flex max-w-[calc(100vw-2rem)] -translate-x-1/2 items-center gap-1 rounded-full bg-background/95 p-1.5 pl-4 text-caption shadow-[0_12px_36px_-8px_rgba(15,23,42,0.18),0_0_0_1px_rgba(15,23,42,0.06)] backdrop-blur-xl dark:bg-popover/95 dark:shadow-[0_12px_36px_-8px_rgba(0,0,0,0.6),0_0_0_1px_rgba(255,255,255,0.08)]"
        >
          <span className="shrink-0 font-medium tabular-nums text-foreground">
            {isZh ? `已选 ${selectedKeys.size} 项` : `${selectedKeys.size} selected`}
          </span>

          <button
            type="button"
            onClick={() => {
              if (allSelectableSelected) {
                setSelectedKeys(new Set());
              } else {
                setSelectedKeys(new Set(selectableSessions.map((item) => item.session.key)));
              }
            }}
            className="h-8 shrink-0 rounded-full px-2.5 text-muted-foreground transition-colors hover:bg-foreground/[0.06] hover:text-foreground"
          >
            {allSelectableSelected
              ? (isZh ? "清空" : "Clear")
              : (isZh ? "全选" : "Select all")}
          </button>

          {filteredCleanup.length > 0 ? (
            <button
              type="button"
              data-testid="mission-control-select-stale"
              onClick={() => {
                setSelectedKeys(new Set(
                  filteredCleanup
                    .map((item) => item.session.key)
                    .filter((key) => selectableKeySet.has(key)),
                ));
              }}
              className="hidden h-8 shrink-0 rounded-full px-2.5 text-muted-foreground transition-colors hover:bg-foreground/[0.06] hover:text-foreground sm:inline-flex sm:items-center"
            >
              {isZh ? "7 天未活跃" : "Stale 7d"}
            </button>
          ) : null}

          {selectedCanCreateGroup ? (
            <button
              type="button"
              onClick={() => {
                createGroupWithFeedback(selectedKeysList);
                setSelectedKeys(new Set());
              }}
              className="hidden h-8 shrink-0 items-center gap-1.5 rounded-full px-3 font-medium text-foreground transition-colors hover:bg-foreground/[0.06] md:inline-flex"
            >
              <PanelsTopLeft className="h-3.5 w-3.5" strokeWidth={1.9} aria-hidden />
              <span>{t("workbench.createGroup")}</span>
            </button>
          ) : null}

          {selectedJoinableGroups.length > 0 ? (
            <DropdownMenu modal={false}>
              <DropdownMenuTrigger asChild>
                <button
                  type="button"
                  className="hidden h-8 shrink-0 items-center gap-1.5 rounded-full px-3 font-medium text-foreground transition-colors hover:bg-foreground/[0.06] md:inline-flex"
                >
                  <Columns2 className="h-3.5 w-3.5" strokeWidth={1.9} aria-hidden />
                  <span>{isZh ? "加入分组" : "Add to group"}</span>
                </button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="center" side="top" className="w-48">
                {selectedJoinableGroups.map((group) => (
                  <DropdownMenuItem
                    key={group.tabKey}
                    onSelect={() => {
                      attachPanesWithFeedback(group.tabKey, selectedKeysList);
                      setSelectedKeys(new Set());
                    }}
                  >
                    <span className="min-w-0 flex-1 truncate">{group.title}</span>
                  </DropdownMenuItem>
                ))}
              </DropdownMenuContent>
            </DropdownMenu>
          ) : null}

          <button
            type="button"
            disabled={selectedArchivableKeys.length === 0}
            onClick={() => {
              onArchiveMany(selectedArchivableKeys, true);
              setSelectedKeys(new Set());
            }}
            className="inline-flex h-8 shrink-0 items-center gap-1.5 rounded-full px-3 font-medium text-foreground transition-colors hover:bg-foreground/[0.06] disabled:pointer-events-none disabled:opacity-35"
          >
            <Archive className="h-3.5 w-3.5" strokeWidth={1.9} aria-hidden />
            <span>{isZh ? "归档" : "Archive"}</span>
          </button>

          <button
            type="button"
            disabled={selectedDeleteItems.length === 0}
            onClick={() => {
              onRequestDeleteMany(selectedDeleteItems);
              setSelectedKeys(new Set());
            }}
            className="inline-flex h-8 shrink-0 items-center gap-1.5 rounded-full px-3 font-medium text-destructive transition-colors hover:bg-destructive/10 disabled:pointer-events-none disabled:opacity-35"
          >
            <Trash2 className="h-3.5 w-3.5" strokeWidth={1.9} aria-hidden />
            <span>{t("chat.delete")}</span>
          </button>

          <button
            type="button"
            aria-label={isZh ? "取消选择" : "Clear selection"}
            onClick={() => setSelectedKeys(new Set())}
            className="inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-full text-muted-foreground transition-colors hover:bg-foreground/[0.06] hover:text-foreground"
          >
            <X className="h-3.5 w-3.5" aria-hidden />
          </button>
        </div>
      ) : null}
    </div>
  );
}

/** Flat editorial single-line row for actively running or waiting sessions, aligned 1:1 with project rows. */
function LiveSessionRow({
  item,
  showProject,
  isFocused,
  isZh,
  nowMs,
  locale,
  onOpen,
}: {
  item: EnrichedSession;
  showProject: boolean;
  isFocused: boolean;
  isZh: boolean;
  nowMs: number;
  locale?: string;
  onOpen: () => void;
}) {
  const relativeTime = formatCompactRelativeTime(item.updatedMs, locale, nowMs);
  return (
    <li data-mission-session-row={item.session.key}>
      <button
        type="button"
        onClick={onOpen}
        className={cn(
          "group -mx-3 flex h-11 w-[calc(100%+1.5rem)] items-center justify-between gap-4 rounded-xl px-3 text-left transition-colors duration-150 hover:bg-foreground/[0.032] focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-foreground/20 dark:hover:bg-white/[0.035]",
          isFocused && "bg-foreground/[0.045] ring-1 ring-inset ring-foreground/15 dark:bg-white/[0.06] dark:ring-white/15",
        )}
      >
        <div className="flex min-w-0 flex-1 items-center gap-3">
          <span className="inline-flex h-4 w-4 shrink-0 items-center justify-center">
            <SessionStatusDot state={item.attention} size="md" />
          </span>
          <span className="flex min-w-0 flex-1 items-baseline gap-2.5">
            <span className="min-w-0 truncate text-[13.5px] font-medium leading-[1.3] text-foreground">
              {item.title}
            </span>
            {showProject ? (
              <span className="max-w-[8rem] shrink-0 truncate text-[12px] text-muted-foreground/55">
                {item.project.name}
              </span>
            ) : null}
          </span>
        </div>
        {item.attention === "running" ? (
          <LiveElapsedBadge startedAtSec={item.session.runStartedAt} nowMs={nowMs} />
        ) : (
          <span className="inline-flex shrink-0 items-center gap-1.5 text-[12px] tabular-nums text-amber-600/90 dark:text-amber-400/90">
            <span className="font-medium">{isZh ? "待确认" : "Waiting"}</span>
            {relativeTime ? <span className="opacity-75">{relativeTime}</span> : null}
          </span>
        )}
      </button>
    </li>
  );
}

/** Flat editorial single-line row for split workspace groups, aligned 1:1 with project rows. */
function GroupSessionRow({
  group,
  isZh,
  isNewlyCreated,
  isRecentlyUpdated,
  onOpen,
  onDetachPane,
  onRename,
  onDissolve,
}: {
  group: DecoupledWorkbenchGroup;
  isZh: boolean;
  isNewlyCreated: boolean;
  isRecentlyUpdated: boolean;
  onOpen: () => void;
  onDetachPane?: (paneKey: string) => void;
  onRename?: () => void;
  onDissolve?: () => void;
}) {
  const { t } = useTranslation();
  const paneCountLabel = isZh ? `${group.panes.length} 窗格` : `${group.panes.length} ${group.panes.length === 1 ? "pane" : "panes"}`;
  return (
    <li>
      <div
        className={cn(
          "group -mx-3 flex h-11 items-center justify-between gap-4 rounded-xl px-3 transition-colors duration-150 hover:bg-foreground/[0.032] dark:hover:bg-white/[0.035]",
          isNewlyCreated && "zen-group-enter",
          !isNewlyCreated && isRecentlyUpdated && "zen-group-receive",
        )}
      >
        <button
          type="button"
          onClick={onOpen}
          className="flex min-w-0 flex-1 items-center gap-3 text-left focus-visible:outline-none"
        >
          <span
            className={cn(
              "inline-flex h-4 w-4 shrink-0 items-center justify-center text-muted-foreground/60 transition-colors group-hover:text-foreground/80",
              (isNewlyCreated || isRecentlyUpdated) && "zen-done-pop text-foreground/85",
            )}
          >
            <Columns2 className="h-3.5 w-3.5" strokeWidth={1.75} aria-hidden />
          </span>
          <span className="min-w-0 truncate text-[14px] leading-[1.3] text-foreground/90 transition-colors group-hover:text-foreground">
            {group.title}
          </span>
        </button>

        <div className="relative flex h-7 shrink-0 items-center gap-1">
          <span className="text-[12px] tabular-nums text-muted-foreground/50 transition-opacity duration-150 media-hover:group-hover:opacity-0 media-hover:group-focus-within:opacity-0 media-hover:group-has-[[data-state=open]]:opacity-0">
            <span key={group.panes.length} className={cn(isRecentlyUpdated && "zen-count-bump text-foreground/80")}>
              {paneCountLabel}
            </span>
          </span>
          {onDetachPane || onRename || onDissolve ? (
            <div className="flex items-center transition-all duration-150 media-hover:pointer-events-none media-hover:absolute media-hover:right-0 media-hover:translate-x-1 media-hover:opacity-0 media-hover:group-hover:pointer-events-auto media-hover:group-hover:translate-x-0 media-hover:group-hover:opacity-100 media-hover:group-focus-within:pointer-events-auto media-hover:group-focus-within:translate-x-0 media-hover:group-focus-within:opacity-100 media-hover:group-has-[[data-state=open]]:pointer-events-auto media-hover:group-has-[[data-state=open]]:translate-x-0 media-hover:group-has-[[data-state=open]]:opacity-100">
              <DropdownMenu modal={false}>
                <DropdownMenuTrigger asChild>
                  <button
                    type="button"
                    aria-label={t("chat.actions", { title: group.title })}
                    className="inline-flex h-6 w-6 items-center justify-center rounded-md text-muted-foreground/65 hover:bg-foreground/[0.06] hover:text-foreground"
                  >
                    <MoreHorizontal className="h-3.5 w-3.5" aria-hidden />
                  </button>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="end" className="w-56">
                  {onDetachPane && group.panes.length > 0 ? (
                    <>
                      {group.panes.map((pane) => (
                        <DropdownMenuItem
                          key={pane.session.key}
                          onSelect={() => onDetachPane(pane.session.key)}
                          className="justify-between gap-2"
                        >
                          <span className="min-w-0 flex-1 truncate">{pane.title}</span>
                          <span className="shrink-0 text-[11px] text-muted-foreground">
                            {isZh ? "移出" : "Remove"}
                          </span>
                        </DropdownMenuItem>
                      ))}
                      {onRename || onDissolve ? <DropdownMenuSeparator /> : null}
                    </>
                  ) : null}
                  {onRename ? (
                    <DropdownMenuItem onSelect={onRename}>
                      {t("chat.rename")}
                    </DropdownMenuItem>
                  ) : null}
                  {onDissolve ? (
                    <DropdownMenuItem onSelect={onDissolve}>
                      {t("workbench.dissolveTab")}
                    </DropdownMenuItem>
                  ) : null}
                </DropdownMenuContent>
              </DropdownMenu>
            </div>
          ) : null}
        </div>
      </div>
    </li>
  );
}

function ProjectSection({
  group,
  isFilteredProject,
  focusedKey,
  completingKeys,
  nowMs,
  isZh,
  locale,
  renamingKey,
  onBeginRename,
  onCommitRename,
  onCancelRename,
  selectedKeys,
  onToggleSelect,
  onOpenArchived,
  onSelectSession,
  onNewChatInProject,
  onNewChat,
  onTogglePin,
  onCompleteSession,
  onRequestDeleteMany,
  onRequestRenameProject,
  onCreateTab,
  joinableGroups,
  onAttachPaneToTab,
  onDetachPaneFromTab,
  recentlyGroupedKeys,
}: {
  group: ProjectWorkspaceGroup;
  isFilteredProject: boolean;
  focusedKey: string | null;
  completingKeys: ReadonlySet<string>;
  nowMs: number;
  isZh: boolean;
  locale?: string;
  renamingKey: string | null;
  onBeginRename: (item: EnrichedSession) => void;
  onCommitRename: (key: string, title: string) => Promise<void>;
  onCancelRename: () => void;
  selectedKeys: ReadonlySet<string>;
  onToggleSelect: (key: string) => void;
  onOpenArchived: () => void;
  onSelectSession: (key: string) => void;
  onNewChatInProject: (projectPath: string, projectName: string) => void;
  onNewChat: () => void;
  onTogglePin: (key: string) => void;
  onCompleteSession: (key: string) => void;
  onRequestDeleteMany: (items: SidebarDeleteItem[]) => void;
  onRequestRenameProject: (projectKey: string, label: string) => void;
  onCreateTab?: (paneKey: string) => void;
  joinableGroups: DecoupledWorkbenchGroup[];
  onAttachPaneToTab?: (tabKey: string, paneKey: string) => void;
  onDetachPaneFromTab?: (tabKey: string, paneKey: string) => void;
  recentlyGroupedKeys: ReadonlySet<string>;
}) {
  const { t } = useTranslation();
  const { project } = group;
  const [visibleLimit, setVisibleLimit] = useState(40);
  const visibleSessions = group.openSessions.slice(0, visibleLimit);
  const remainingCount = Math.max(0, group.openSessions.length - visibleSessions.length);

  return (
    <section aria-label={project.name} className="group/section space-y-1">
      {/* Whisper-quiet Project Header — hairline anchor, path in tooltip, calm rest opacity on touch */}
      <div className="mb-0.5 flex items-center justify-between gap-2 border-b border-border/30 pb-1.5 dark:border-white/[0.06]">
        <div className="flex min-w-0 items-center gap-2">
          <HoverHint enabled={Boolean(!project.isGeneral && project.path)} content={project.path ?? ""} side="top" align="start">
            <h2 className="truncate text-[12px] font-medium tracking-[0.02em] text-muted-foreground/80">
              {project.name}
            </h2>
          </HoverHint>
        </div>

        <div
          className={cn(
            "flex shrink-0 items-center gap-1 transition-opacity duration-150",
            isFilteredProject
              ? "opacity-75 hover:opacity-100"
              : "opacity-55 media-hover:opacity-0 media-hover:group-hover/section:opacity-100 media-hover:focus-within:opacity-100 media-hover:has-[[data-state=open]]:opacity-100",
          )}
        >
          <button
            type="button"
            aria-label={isZh ? `在 ${project.name} 新建` : `New in ${project.name}`}
            onClick={() => {
              if (!project.isGeneral && project.path) {
                onNewChatInProject(project.path, project.name);
              } else {
                onNewChat();
              }
            }}
            className="inline-flex h-6 w-6 items-center justify-center rounded-md text-muted-foreground/70 hover:bg-foreground/[0.05] hover:text-foreground"
          >
            <Plus className="h-3.5 w-3.5" aria-hidden />
          </button>
          <DropdownMenu modal={false}>
            <DropdownMenuTrigger asChild>
              <button
                type="button"
                aria-label={t("chat.actions", { title: project.name })}
                className="inline-flex h-6 w-6 items-center justify-center rounded-md text-muted-foreground/70 hover:bg-foreground/[0.05] hover:text-foreground"
              >
                <MoreHorizontal className="h-3.5 w-3.5" aria-hidden />
              </button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" className="w-40">
              <DropdownMenuItem onSelect={onOpenArchived}>
                <Archive className="h-3.5 w-3.5" aria-hidden />
                {isZh ? "已归档" : "Archived"}
              </DropdownMenuItem>
              {!project.isGeneral && project.key ? (
                <>
                  <DropdownMenuSeparator />
                  <DropdownMenuItem onSelect={() => onRequestRenameProject(project.key!, project.name)}>
                    <Pencil className="h-3.5 w-3.5" aria-hidden />
                    {t("chat.rename")}
                  </DropdownMenuItem>
                </>
              ) : null}
            </DropdownMenuContent>
          </DropdownMenu>
        </div>
      </div>

      {/* Pure Single-Line Rows — left circle directly toggles selection */}
      <ul>
        {visibleSessions.map((item) => {
          const isFocused = item.session.key === focusedKey;
          const isRenaming = renamingKey === item.session.key;
          const completing = completingKeys.has(item.session.key);
          const canArchive = item.session.projectLocked !== false;
          const isLive = item.attention === "running" || item.attention === "recovery";
          const isSelected = selectedKeys.has(item.session.key);
          const isRecentlyGrouped = recentlyGroupedKeys.has(item.session.key);
          const hasSelection = selectedKeys.size > 0;

          const selectCircle = (
            <button
              type="button"
              onClick={() => onToggleSelect(item.session.key)}
              aria-pressed={isSelected}
              aria-label={isZh ? `选择：${item.title}` : `Select: ${item.title}`}
              className="group/check relative inline-flex h-4 w-4 shrink-0 items-center justify-center before:absolute before:-inset-2 before:content-[''] focus-visible:outline-none"
            >
              <span
                aria-hidden
                className={cn(
                  "inline-flex h-4 w-4 items-center justify-center rounded-full border transition-all duration-150 group-active/check:scale-95 group-focus-visible/check:ring-2 group-focus-visible/check:ring-foreground/30 group-focus-visible/check:ring-offset-1",
                  isSelected
                    ? "border-foreground bg-foreground text-background"
                    : "border-foreground/25 bg-transparent text-transparent group-hover/check:border-foreground/55 group-hover/check:bg-foreground/[0.04] group-hover/check:text-foreground/65 dark:border-white/25 dark:group-hover/check:border-white/55",
                )}
              >
                <Check
                  className={cn(
                    "h-2.5 w-2.5 transition-transform duration-150",
                    isSelected ? "scale-100" : "scale-75 group-hover/check:scale-100",
                  )}
                  strokeWidth={2.75}
                />
              </span>
            </button>
          );

          return (
            <li key={item.session.key}>
              <div
                data-mission-session-row={item.session.key}
                className={cn(
                  "group relative -mx-3 flex h-11 items-center gap-3 rounded-xl px-3 transition-all duration-150 hover:bg-foreground/[0.032] dark:hover:bg-white/[0.035]",
                  isSelected && "bg-foreground/[0.038]",
                  isFocused && "bg-foreground/[0.04] ring-1 ring-foreground/20 dark:bg-white/[0.05] dark:ring-white/20",
                  isRecentlyGrouped && "zen-row-grouped",
                  completing && "zen-completing",
                )}
              >
                {/* Left slot: 16px box aligns SessionStatusDot and selection circle on the exact same optical axis */}
                <div className="flex h-4 w-4 shrink-0 items-center justify-center">
                  {isSelected || hasSelection ? (
                    selectCircle
                  ) : isLive || item.attention === "updated" ? (
                    <div className="relative flex h-4 w-4 items-center justify-center">
                      <span className="inline-flex h-4 w-4 items-center justify-center transition-opacity duration-150 group-hover:opacity-0 group-focus-within:opacity-0">
                        <SessionStatusDot state={item.attention} size="md" />
                      </span>
                      <div className="pointer-events-none absolute inset-0 flex items-center justify-center opacity-0 transition-opacity duration-150 group-hover:pointer-events-auto group-hover:opacity-100 group-focus-within:pointer-events-auto group-focus-within:opacity-100">
                        {selectCircle}
                      </div>
                    </div>
                  ) : (
                    selectCircle
                  )}
                </div>

                {/* Single Clean Title Line */}
                <div className="min-w-0 flex-1">
                  {isRenaming ? (
                    <SidebarTopicRename
                      title={item.title}
                      onSave={(title) => onCommitRename(item.session.key, title)}
                      onClose={onCancelRename}
                    />
                  ) : (
                    <button
                      type="button"
                      onClick={(event) => {
                        if (hasSelection || event.metaKey || event.ctrlKey) {
                          event.preventDefault();
                          onToggleSelect(item.session.key);
                        } else {
                          onSelectSession(item.session.key);
                        }
                      }}
                      onDoubleClick={(event) => {
                        if (hasSelection) return;
                        event.preventDefault();
                        onBeginRename(item);
                      }}
                      className="flex w-full min-w-0 items-center gap-2 text-left focus-visible:outline-none"
                    >
                      <span className="min-w-0 truncate text-[14px] font-normal leading-[1.3] text-foreground/90 group-hover:text-foreground">
                        {item.title}
                      </span>
                      {item.pinned ? <SubtlePinMark /> : null}
                      <AutomationProtectedBadge count={item.automationCount} compact />
                      <SplitGroupBadge title={item.workbenchTabTitle} className={cn(isRecentlyGrouped && "zen-done-pop text-foreground/80")} />
                    </button>
                  )}
                </div>

                {/* Right: Quiet time -> smooth hover actions (Archive, Pin, overflow) */}
                {!isRenaming ? (
                  <div className="relative flex h-7 shrink-0 items-center gap-1">
                    <span className="text-[12px] tabular-nums text-muted-foreground/50 transition-opacity duration-150 media-hover:group-hover:opacity-0 media-hover:group-focus-within:opacity-0 media-hover:group-has-[[data-state=open]]:opacity-0">
                      {item.attention === "running" ? (
                        <LiveElapsedBadge startedAtSec={item.session.runStartedAt} nowMs={nowMs} />
                      ) : (
                        formatCompactRelativeTime(item.updatedMs, locale, nowMs)
                      )}
                    </span>

                    <div className="flex items-center gap-0.5 transition-all duration-150 media-hover:pointer-events-none media-hover:absolute media-hover:right-0 media-hover:translate-x-1 media-hover:opacity-0 media-hover:group-hover:pointer-events-auto media-hover:group-hover:translate-x-0 media-hover:group-hover:opacity-100 media-hover:group-focus-within:pointer-events-auto media-hover:group-focus-within:translate-x-0 media-hover:group-focus-within:opacity-100 media-hover:group-has-[[data-state=open]]:pointer-events-auto media-hover:group-has-[[data-state=open]]:translate-x-0 media-hover:group-has-[[data-state=open]]:opacity-100">
                      {canArchive && !isLive ? (
                        <HoverHint content={isZh ? "归档" : "Archive"} side="top">
                          <button
                            type="button"
                            aria-label={isZh ? `归档：${item.title}` : `Archive: ${item.title}`}
                            onClick={() => onCompleteSession(item.session.key)}
                            className="hidden h-6 w-6 items-center justify-center rounded-md text-muted-foreground/65 hover:bg-foreground/[0.06] hover:text-foreground media-hover:inline-flex"
                          >
                            <Archive className="h-3.5 w-3.5" aria-hidden />
                          </button>
                        </HoverHint>
                      ) : null}
                      <HoverHint content={item.pinned ? t("chat.unpin") : t("chat.pin")} side="top">
                        <button
                          type="button"
                          aria-label={item.pinned ? t("chat.unpin") : t("chat.pin")}
                          onClick={() => onTogglePin(item.session.key)}
                          className="hidden h-6 w-6 items-center justify-center rounded-md text-muted-foreground/65 hover:bg-foreground/[0.06] hover:text-foreground media-hover:inline-flex"
                        >
                          {item.pinned ? <PinOff className="h-3.5 w-3.5" aria-hidden /> : <Pin className="h-3.5 w-3.5" aria-hidden />}
                        </button>
                      </HoverHint>
                      {item.workbenchTabKey && onDetachPaneFromTab ? (
                        <HoverHint content={isZh ? "移出分组" : "Remove from group"} side="top">
                          <button
                            type="button"
                            aria-label={isZh ? `移出分组：${item.title}` : `Remove from group: ${item.title}`}
                            onClick={() => onDetachPaneFromTab(item.workbenchTabKey!, item.session.key)}
                            className="hidden h-6 w-6 items-center justify-center rounded-md text-muted-foreground/65 hover:bg-foreground/[0.06] hover:text-foreground media-hover:inline-flex"
                          >
                            <Ungroup className="h-3.5 w-3.5" aria-hidden />
                          </button>
                        </HoverHint>
                      ) : onCreateTab && !item.workbenchTabKey ? (
                        <DropdownMenu modal={false}>
                          <HoverHint content={isZh ? "分组" : "Group"} side="top">
                            <DropdownMenuTrigger asChild>
                              <button
                                type="button"
                                aria-label={`${isZh ? "分组" : "Group"}: ${item.title}`}
                                className="hidden h-6 w-6 items-center justify-center rounded-md text-muted-foreground/65 hover:bg-foreground/[0.06] hover:text-foreground media-hover:inline-flex"
                              >
                                <PanelsTopLeft className="h-3.5 w-3.5" aria-hidden />
                              </button>
                            </DropdownMenuTrigger>
                          </HoverHint>
                          <DropdownMenuContent align="end" className="w-48">
                            <DropdownMenuItem onSelect={() => onCreateTab(item.session.key)}>
                              {t("workbench.createGroup")}
                            </DropdownMenuItem>
                            {joinableGroups.length > 0 && onAttachPaneToTab ? (
                              <>
                                <DropdownMenuSeparator />
                                {joinableGroups.map((group) => (
                                  <DropdownMenuItem
                                    key={group.tabKey}
                                    onSelect={() => onAttachPaneToTab(group.tabKey, item.session.key)}
                                  >
                                    <span className="min-w-0 flex-1 truncate">{group.title}</span>
                                  </DropdownMenuItem>
                                ))}
                              </>
                            ) : null}
                          </DropdownMenuContent>
                        </DropdownMenu>
                      ) : null}
                      <DropdownMenu modal={false}>
                        <DropdownMenuTrigger asChild>
                          <button
                            type="button"
                            aria-label={t("chat.actions", { title: item.title })}
                            className="inline-flex h-6 w-6 items-center justify-center rounded-md text-muted-foreground/65 hover:bg-foreground/[0.06] hover:text-foreground"
                          >
                            <MoreHorizontal className="h-3.5 w-3.5" aria-hidden />
                          </button>
                        </DropdownMenuTrigger>
                        <DropdownMenuContent align="end" className="w-40">
                          <DropdownMenuItem onSelect={() => onBeginRename(item)}>
                            {t("chat.rename")}
                          </DropdownMenuItem>
                          <DropdownMenuItem onSelect={() => onTogglePin(item.session.key)}>
                            {item.pinned ? t("chat.unpin") : t("chat.pin")}
                          </DropdownMenuItem>
                          {onCreateTab && !item.workbenchTabKey ? (
                            <DropdownMenuItem onSelect={() => onCreateTab(item.session.key)}>
                              {t("workbench.createGroup")}
                            </DropdownMenuItem>
                          ) : null}
                          {canArchive ? (
                            <DropdownMenuItem onSelect={() => onCompleteSession(item.session.key)}>
                              {t("chat.archive")}
                            </DropdownMenuItem>
                          ) : null}
                          <DropdownMenuSeparator />
                          <DropdownMenuItem
                            tone="destructive"
                            onSelect={() => onRequestDeleteMany([{ key: item.session.key, label: item.title }])}
                          >
                            {t("chat.delete")}
                          </DropdownMenuItem>
                        </DropdownMenuContent>
                      </DropdownMenu>
                    </div>
                  </div>
                ) : null}
              </div>
            </li>
          );
        })}
      </ul>
      {remainingCount > 0 ? (
        <div className="pt-1">
          <button
            type="button"
            onClick={() => setVisibleLimit((limit) => limit + 40)}
            className="inline-flex h-8 items-center rounded-lg px-2 text-[12px] text-muted-foreground/75 transition-colors hover:bg-foreground/[0.04] hover:text-foreground"
          >
            {isZh
              ? `显示更多（剩余 ${remainingCount}）`
              : `Show ${Math.min(40, remainingCount)} more`}
          </button>
        </div>
      ) : null}
    </section>
  );
}
