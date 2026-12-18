import { IconSearchField, SearchMark, SearchSummary, useSettledSearch } from "@/components/ui/search";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  Archive,
  ArchiveRestore,
  ArrowLeft,
  Check,
  Columns2,
  ComposeIcon,
  ListChecks,
  MoreHorizontal,
  PanelsTopLeft,
  Pencil,
  Pin,
  PinOff,
  Trash2,
  Ungroup,
  X,
} from "@/icons";
import { m } from "motion/react";
import { useTranslation } from "react-i18next";

import { OverviewRowsSkeleton } from "@/components/StartupConversation";
import { SkeletonStatus } from "@/components/settings/shared/SkeletonStatus";
import { preloadThreadShellOnIntent } from "@/components/thread/lazy-thread-shell";
import { SidebarTopicRename } from "@/components/SidebarTopicRename";
import {
  AutomationProtectedBadge,
  RunningSessionElapsed,
  SessionAge,
  SessionStatusDot,
  SplitGroupBadge,
  SubtlePinMark,
} from "@/components/session/SessionVisuals";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { HoverHint } from "@/components/ui/hover-hint";
import { LoadingRing } from "@/components/ui/loading-ring";
import { MOTION_SPRINGS } from "@/components/ui/motion-presets";
import { RollingNumber, SegmentedHighlight, useMotionAllowed } from "@/components/ui/motion-primitives";
import { useToast } from "@/components/ui/toast";
import { MAX_WORKBENCH_PANES } from "@/components/workbench/workbench-model";
import { useMediaQuery } from "@/hooks/useMediaQuery";
import { hasAnyOverlayMounted } from "@/lib/dom-overlays";
import {
  type DecoupledWorkbenchGroup,
  type EnrichedSession,
  type ProjectWorkspaceGroup,
  isChannelWorkspace,
  type OverviewScope,
  type SessionIntelligenceSnapshot,
} from "@/lib/session-intelligence";
import { deriveTitle } from "@/lib/format";
import { useLiquidGlass } from "@/lib/liquid-glass";
import type { ChatSummary, SessionDeleteItem } from "@/lib/types";
import { cn } from "@/lib/utils";
import { Scrollbar } from "@/components/ui/scrollbar";
import "@/components/conversation-placeholders.css";
import { useArchiveRowMotion } from "./useArchiveRowMotion";
import "./session-zen.css";

type MissionControlTab = "open" | "done";

function canArchiveSession(item: EnrichedSession) {
  return !item.archived && item.attention !== "running" && item.attention !== "recovery";
}

type SelectionSource = "manual" | "stale";
type Selection = Map<string, SelectionSource>;
type BatchRetrySnapshot = ReadonlyMap<string, { source: SelectionSource; updatedMs: number }>;

export interface MissionControlViewProps {
  embedded?: boolean;
  refreshAutomationCounts: () => Promise<ReadonlyMap<string, number> | null>;
  intelligence: SessionIntelligenceSnapshot;
  temporarySessions?: ChatSummary[];
  loading?: boolean;
  activeKey: string | null;
  scope: OverviewScope;
  onScopeChange: (scope: OverviewScope) => void;
  onSelectSession: (key: string) => void;
  onCloseTemporaryChat?: (key: string) => void;
  onSelectWorkbenchGroup: (tabKey: string) => void;
  onNewChat: () => void;
  onNewChatInProject: (projectPath: string, projectName: string) => void;
  onTogglePin: (key: string) => void;
  onArchiveMany: (keys: string[], archive: boolean) => void;
  onRequestDeleteMany: (items: SessionDeleteItem[]) => void;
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
  embedded = false,
  intelligence,
  refreshAutomationCounts,
  temporarySessions = [],
  loading = false,
  activeKey,
  scope,
  onScopeChange,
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
  const showToast = useToast();
  const [tab, setTab] = useState<MissionControlTab>("open");
  const projectFilter = typeof scope === "object" ? scope.projectId : null;
  const [selection, setSelection] = useState<Selection>(() => new Map());
  const [recentlyGroupedKeys, setRecentlyGroupedKeys] = useState<Set<string>>(() => new Set());
  const [recentlyUpdatedGroupKey, setRecentlyUpdatedGroupKey] = useState<string | null>(null);
  const [recentlyCreatedGroupKeys, setRecentlyCreatedGroupKeys] = useState<Set<string>>(() => new Set());
  const prevGroupKeysRef = useRef<Set<string> | null>(null);
  const groupFeedbackTimersRef = useRef<number[]>([]);
  const [doneFilter, setDoneFilter] = useState("");
  const [renamingKey, setRenamingKey] = useState<string | null>(null);
  const pendingRenameFocusRef = useRef<string | null>(null);
  const headerRef = useRef<HTMLElement>(null);
  const containerRef = useRef<HTMLDivElement | null>(null);
  const panelRef = useRef<HTMLDivElement | null>(null);
  const innerScrollRef = useRef<HTMLDivElement | null>(null);
  const suppressMoreMenuCloseFocusRef = useRef(false);
  useLiquidGlass(panelRef, { rim: "diagonal", refract: false, enabled: embedded });
  const captureArchiveRows = useArchiveRowMotion(containerRef);
  const motionAllowed = useMotionAllowed();
  const archiveRows = useCallback((keys: string[]) => {
    captureArchiveRows(keys);
    onArchiveMany(keys, true);
  }, [captureArchiveRows, onArchiveMany]);
  const restoreRows = useCallback((keys: string[]) => {
    captureArchiveRows(keys);
    onArchiveMany(keys, false);
  }, [captureArchiveRows, onArchiveMany]);

  const projectTabs = useMemo(
    () => intelligence.projects.filter(({ project, openSessions, archivedSessionCount }) => {
      if (tab === "open" && isChannelWorkspace(project.id)) return openSessions.length > 0 || project.channelPlatformEnabled;
      return project.id === projectFilter || (tab === "done" ? archivedSessionCount > 0 : openSessions.length > 0);
    }),
    [intelligence.projects, projectFilter, tab],
  );
  const selectedProject = projectTabs.find((group) => group.project.id === projectFilter);

  useEffect(() => {
    if (!loading && projectFilter && !selectedProject) {
      onScopeChange("all");
    }
  }, [loading, projectFilter, selectedProject, onScopeChange]);

  // Live items (recovery + running) get the quiet top grid ONLY in "All projects" view.
  // They are excluded from the project list below so NO session ever renders twice!
  const liveNowItems = useMemo(() => {
    if (scope !== "all") return [];
    return [...intelligence.recovery, ...intelligence.running];
  }, [intelligence.recovery, intelligence.running, scope]);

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

  const staleKeys = useMemo(() => new Set(intelligence.cleanupCandidates
    .filter((item) => item.cleanupReason === "stale" && (!projectFilter || item.project.id === projectFilter))
    .map((item) => item.session.key)), [intelligence.cleanupCandidates, projectFilter]);
  const selectStale = () => setSelection(new Map([...staleKeys].map((key) => [key, "stale"])));

  const filteredWorkbenchGroups = useMemo(() => {
    if (!projectFilter) return intelligence.workbenchGroups;
    return intelligence.workbenchGroups.filter((group) =>
      group.panes.some((pane) => pane.project.id === projectFilter),
    );
  }, [intelligence.workbenchGroups, projectFilter]);

  const projectScopedArchived = useMemo(() => {
    return projectFilter ? intelligence.archived.filter(item => item.project.id === projectFilter) : intelligence.archived;
  }, [intelligence.archived, projectFilter]);

  const archiveInput = useRef<HTMLInputElement>(null);
  const archiveSearch = useSettledSearch(doneFilter);
  const clearArchiveSearch = () => { setDoneFilter(""); archiveInput.current?.focus(); };
  const filteredArchived = useMemo(() => {
    const needle = archiveSearch.query.trim().toLowerCase();
    if (!needle) return projectScopedArchived;
    return projectScopedArchived.filter((item) => (
      item.title.toLowerCase().includes(needle)
      || item.project.name.toLowerCase().includes(needle)
      || (item.session.handle?.name.toLowerCase().includes(needle) ?? false)
    ));
  }, [archiveSearch.query, projectScopedArchived]);

  const selectableSessions = useMemo(
    () => [...liveNowItems, ...visibleProjects.flatMap((group) => group.openSessions)],
    [liveNowItems, visibleProjects],
  );
  const selectableKeySet = useMemo(
    () => new Set(selectableSessions.map((item) => item.session.key)),
    [selectableSessions],
  );

  const selectedKeys = useMemo(() => new Set([...selection]
    .filter(([key, source]) => tab === "open" && selectableKeySet.has(key) && (source === "manual" || staleKeys.has(key)))
    .map(([key]) => key)), [selection, tab, selectableKeySet, staleKeys]);
  const hasSelection = selectedKeys.size > 0;
  useEffect(() => {
    if (selectedKeys.size !== selection.size) {
      setSelection(new Map([...selection].filter(([key]) => selectedKeys.has(key))));
    }
  }, [selectedKeys, selection]);

  const joinableGroups = useMemo(
    () => intelligence.workbenchGroups.filter((group) => group.panes.length < MAX_WORKBENCH_PANES),
    [intelligence.workbenchGroups],
  );
  const selectedKeysList = useMemo(
    () => Array.from(selectedKeys),
    [selectedKeys],
  );
  const includesChannel = selectedKeysList.some(key => intelligence.byKey.get(key)?.session.kind === "channel");
  const selectedCanCreateGroup = Boolean(
    !includesChannel && onCreateGroup && selectedKeysList.length >= 2 && selectedKeysList.length <= MAX_WORKBENCH_PANES,
  );
  const selectedJoinableGroups = useMemo(
    () => (!includesChannel && onAttachPanesToTab
      ? joinableGroups.filter((group) => {
          const existingKeys = new Set(group.panes.map((pane) => pane.session.key));
          const additions = selectedKeysList.filter((key) => !existingKeys.has(key));
          return additions.length > 0 && group.panes.length + additions.length <= MAX_WORKBENCH_PANES;
        })
      : []),
    [includesChannel, joinableGroups, onAttachPanesToTab, selectedKeysList],
  );

  const latest = useRef({
    byKey: intelligence.byKey,
    selectedKeys,
    selection,
    refreshAutomationCounts,
    archiveRows,
    onRequestDeleteMany,
    showToast,
  });
  useLayoutEffect(() => {
    latest.current = {
      byKey: intelligence.byKey,
      selectedKeys,
      selection,
      refreshAutomationCounts,
      archiveRows,
      onRequestDeleteMany,
      showToast,
    };
  }, [intelligence.byKey, selectedKeys, selection, refreshAutomationCounts, archiveRows, onRequestDeleteMany, showToast]);

  const archiveSession = useCallback((key: string) => {
    const item = latest.current.byKey.get(key);
    if (item && canArchiveSession(item)) archiveRows([key]);
  }, [archiveRows]);

  useEffect(() => {
    setRenamingKey(null);
    if (embedded && innerScrollRef.current) {
      innerScrollRef.current.scrollTop = 0;
    }
  }, [embedded, scope, tab]);

  // Smooth wheel handoff in embedded Hero mode: lift Hero composer + glass panel to dock first,
  // then scroll rows inside the glass panel; reverse smoothly back to Hero vertical center.
  useEffect(() => {
    if (!embedded) return;
    const panel = panelRef.current;
    const inner = innerScrollRef.current;
    if (!panel || !inner) return;
    const onWheel = (event: WheelEvent) => {
      if (event.defaultPrevented || event.ctrlKey || event.metaKey) return;
      if (Math.abs(event.deltaX) > Math.abs(event.deltaY) || event.deltaY === 0) return;
      if (event.target instanceof Element && event.target.closest('[role="tablist"], [role="menu"]')) return;
      const outer = panel.closest<HTMLElement>(".thread-viewport-frame");
      if (!outer) return;
      const scale = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? outer.clientHeight : 1;
      const dy = event.deltaY * scale;
      const outerMax = Math.max(0, outer.scrollHeight - outer.clientHeight);
      const innerMax = Math.max(0, inner.scrollHeight - inner.clientHeight);
      const insideInner = event.target instanceof Node && inner.contains(event.target);

      if (dy > 0) {
        const outerRemain = outerMax - outer.scrollTop;
        if (outerRemain > 1) {
          event.preventDefault();
          const step = Math.min(dy, outerRemain);
          outer.scrollTop += step;
          if (dy > outerRemain && innerMax > 0) {
            inner.scrollTop += dy - outerRemain;
          }
        } else if (innerMax > 0 && !insideInner) {
          event.preventDefault();
          inner.scrollTop += dy;
        }
        return;
      }

      if (inner.scrollTop > 0) {
        const nextInner = inner.scrollTop + dy;
        if (nextInner < 0 && outer.scrollTop > 0) {
          event.preventDefault();
          inner.scrollTop = 0;
          outer.scrollTop = Math.max(0, outer.scrollTop + nextInner);
        } else if (!insideInner) {
          event.preventDefault();
          inner.scrollTop = Math.max(0, nextInner);
        }
      } else if (outer.scrollTop > 0) {
        event.preventDefault();
        outer.scrollTop = Math.max(0, outer.scrollTop + dy);
      }
    };
    panel.addEventListener("wheel", onWheel, { passive: false });
    return () => panel.removeEventListener("wheel", onWheel);
  }, [embedded]);

  useLayoutEffect(() => {
    if (renamingKey !== null || !pendingRenameFocusRef.current) return;
    const targetKey = pendingRenameFocusRef.current;
    pendingRenameFocusRef.current = null;
    const root = containerRef.current;
    if (!root) return;
    const button = Array.from(root.querySelectorAll<HTMLButtonElement>("button[data-mission-session-row]"))
      .find((node) => node.dataset.missionSessionRow === targetKey);
    button?.focus({ preventScroll: true });
  }, [renamingKey]);

  useEffect(() => {
    if (tab !== "open" || renamingKey !== null) return;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.metaKey || event.ctrlKey || event.altKey || hasAnyOverlayMounted()) return;
      const root = containerRef.current;
      if (!root || root.closest('[inert], [aria-hidden="true"], [hidden]')) return;
      const target = event.target instanceof HTMLElement ? event.target : document.activeElement;
      const row = target instanceof HTMLButtonElement && root.contains(target) && target.dataset.missionSessionRow
        ? target : null;
      const isEditable = target instanceof HTMLElement && (
        target.tagName === "INPUT"
        || target.tagName === "TEXTAREA"
        || target.tagName === "SELECT"
        || target.isContentEditable
        || Boolean(target.closest('input, textarea, select, [contenteditable="true"], [role="textbox"]'))
      );
      if (event.key === "Escape" && !isEditable) {
        if (hasSelection) {
          setSelection(new Map());
          event.preventDefault();
          return;
        }
        if (row) {
          row.blur();
          event.preventDefault();
          return;
        }
        return;
      }
      // Native controls (including Hero composer textarea and other buttons) retain their own key behavior.
      const isPassiveSurface =
        target === document.body
        || target === root
        || target === panelRef.current
        || target === innerScrollRef.current;
      if (!row && !isPassiveSurface) return;
      if (event.key === "F2" && row && !hasSelection) {
        const key = row.dataset.missionSessionRow!;
        const item = latest.current.byKey.get(key);
        if (!item || item.session.kind === "channel") return;
        event.preventDefault();
        setRenamingKey(item.session.key);
        return;
      }
      const down = event.key === "j" || event.key === "ArrowDown";
      const up = event.key === "k" || event.key === "ArrowUp";
      if (!up && !down && !(event.key === "e" && row)) return;
      const rows = Array.from(root.querySelectorAll<HTMLButtonElement>("button[data-mission-session-row]:not([disabled])"));
      if (!rows.length) return;
      const index = row ? rows.indexOf(row) : -1;
      if (up || down) {
        const next = down ? index + 1 : (index < 0 ? 0 : index) - 1;
        rows[(next + rows.length) % rows.length].focus();
      } else if (row) {
        const key = row.dataset.missionSessionRow!;
        const item = latest.current.byKey.get(key);
        if (!item || !canArchiveSession(item)) return;
        (rows[index + 1] ?? rows[index - 1])?.focus();
        archiveSession(key);
      }
      event.preventDefault();
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [archiveSession, hasSelection, renamingKey, tab]);

  const beginInlineRename = (item: EnrichedSession) => {
    setRenamingKey(item.session.key);
  };

  const closeInlineRename = useCallback((reason: "save" | "cancel" | "outside") => {
    setRenamingKey((current) => {
      if (current && reason !== "outside") pendingRenameFocusRef.current = current;
      return null;
    });
  }, []);

  const toggleSelectKey = useCallback((key: string) => {
    setSelection((current) => {
      const next = new Map(current);
      if (next.has(key)) next.delete(key);
      else next.set(key, "manual");
      return next;
    });
  }, []);

  const allSelectableSelected = selectableSessions.length > 0 && selectedKeys.size === selectableSessions.length;
  const selectedArchivableKeys = useMemo(
    () => selectableSessions
      .filter((item) => selectedKeys.has(item.session.key) && canArchiveSession(item))
      .map((item) => item.session.key),
    [selectableSessions, selectedKeys],
  );
  const applyingBatch = useRef(false);
  const [batchAction, setBatchAction] = useState<"archive" | "delete" | null>(null);
  const applyBatch = async (
    action: "archive" | "delete",
    retrySnapshot?: BatchRetrySnapshot,
  ) => {
    if (applyingBatch.current) return;
    applyingBatch.current = true;
    setBatchAction(action);
    try {
      const initial = latest.current;
      const targetEntries: BatchRetrySnapshot = retrySnapshot ?? new Map(
        Array.from(initial.selectedKeys).flatMap((key) => {
          const source = initial.selection.get(key);
          const item = initial.byKey.get(key);
          return source && item ? [[key, { source, updatedMs: item.updatedMs }]] : [];
        }),
      );
      const targetKeys = Array.from(targetEntries.keys());
      const smart = targetKeys.some((key) => targetEntries.get(key)?.source === "stale");
      const counts = smart ? await initial.refreshAutomationCounts() : null;
      if (!containerRef.current) return;
      const current = latest.current;
      if (smart && !counts) {
        current.showToast?.({
          tone: "error",
          dedupeKey: "mission-control-batch-check-failed",
          message: t("missionControl.batchCheckFailed"),
          action: { label: t("common.retry"), run: () => { void applyBatch(action, targetEntries); } },
        });
        return;
      }
      const items = targetKeys.flatMap((key) => {
        const item = current.byKey.get(key);
        const entry = targetEntries.get(key);
        if (!item || !entry) return [];
        if (!retrySnapshot && (!current.selectedKeys.has(key) || current.selection.get(key) !== entry.source)) return [];
        if (retrySnapshot && item.archived) return [];
        if (action === "archive" && !canArchiveSession(item)) return [];
        if (entry.source === "stale") {
          if (!counts || (counts.get(key) ?? 0) !== 0) return [];
          if (retrySnapshot) {
            if (
              item.session.kind === "channel"
              || item.pinned
              || item.attention !== "idle"
              || item.session.projectLocked === false
              || item.updatedMs !== entry.updatedMs
            ) {
              return [];
            }
          } else if (item.cleanupReason !== "stale") {
            return [];
          }
        }
        return [item];
      });
      if (!items.length || (action === "delete" && items.some(item => item.session.kind === "channel"))) return;
      if (action === "archive") current.archiveRows(items.map((item) => item.session.key));
      else current.onRequestDeleteMany(items.map((item) => ({ key: item.session.key, label: item.title })));
      setSelection(new Map());
    } finally {
      applyingBatch.current = false;
      setBatchAction(null);
    }
  };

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
  }, [scope, centerTabInRail]);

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

  const renderSessions = (items: EnrichedSession[], showProject = false) => (
    <SessionRows
      items={items}
      showProject={showProject}
      locale={i18n.resolvedLanguage}
      renamingKey={renamingKey}
      onBeginRename={beginInlineRename}
      onCommitRename={onRequestRename}
      onCloseRename={closeInlineRename}
      selectedKeys={selectedKeys}
      onToggleSelect={toggleSelectKey}
      onSelectSession={onSelectSession}
      onTogglePin={onTogglePin}
      onCompleteSession={archiveSession}
      onRequestDeleteMany={onRequestDeleteMany}
      onCreateTab={onCreateTab ? createTabWithFeedback : undefined}
      joinableGroups={joinableGroups}
      onAttachPaneToTab={onAttachPanesToTab ? (tabKey, paneKey) => attachPanesWithFeedback(tabKey, [paneKey]) : undefined}
      onDetachPaneFromTab={onDetachPaneFromTab}
      recentlyGroupedKeys={recentlyGroupedKeys}
    />
  );

  const showTemporary = scope === "all" && temporarySessions.length > 0;
  const empty = !visibleProjects.length && !liveNowItems.length && !showTemporary && !filteredWorkbenchGroups.length;
  const compactSingleScope = tab === "open" && projectFilter !== null && filteredWorkbenchGroups.length === 0 && !showTemporary;
  const canRenameSelectedProject = Boolean(
    projectFilter !== null && selectedProject && !selectedProject.project.isGeneral && selectedProject.project.key,
  );
  const scopeTabs: { key: string; label: string; scope: OverviewScope; path?: string; isGeneral?: boolean }[] = [
    { key: "all", label: t("common.all"), scope: "all" },
    ...projectTabs.map(({ project }) => ({
      key: project.id,
      label: project.name,
      scope: { projectId: project.id },
      path: project.path ?? undefined,
      isGeneral: project.isGeneral,
    })),
  ];
  const handleEmptyNewChat = () => {
    if (selectedProject && !selectedProject.project.isGeneral && selectedProject.project.path) {
      onNewChatInProject(selectedProject.project.path, selectedProject.project.name);
      return;
    }
    onNewChat();
  };

  const sectionDividerClass = embedded
    ? "border-foreground/[0.08] dark:border-white/[0.08]"
    : "border-border/30 dark:border-white/[0.06]";

  const headerElement = (
    <header
      ref={headerRef}
      data-mission-header={embedded ? undefined : ""}
      className={cn(
        "flex items-end justify-between gap-2 border-b",
        embedded
          ? cn(
              "shrink-0 border-foreground/[0.08] bg-transparent pt-1 dark:border-white/[0.08]",
              compactSingleScope ? "mb-2.5 sm:mb-3" : "mb-5 sm:mb-6",
            )
          : "sticky top-0 z-20 border-border/40 bg-background pt-6 sm:pt-8",
      )}
    >
      <div
        ref={tabRailRef}
        role="tablist"
        aria-label={t("chat.groups.projects")}
        className={cn(
          "zen-no-scrollbar relative flex min-w-0 flex-1 items-center gap-4 overflow-x-auto text-[13.5px] leading-5 sm:gap-5",
          tabRailFade === "right" && "zen-scroll-fade-right pr-6",
          tabRailFade === "left" && "zen-scroll-fade-left",
          tabRailFade === "both" && "zen-scroll-fade-both pr-6",
        )}
      >
        {scopeTabs.map((entry) => {
          const selected = entry.key === (projectFilter ?? scope);
          const tabButton = (
            <button
              key={entry.key}
              type="button"
              role="tab"
              aria-selected={selected}
              onClick={(event) => {
                onScopeChange(entry.scope);
                centerTabInRail(event.currentTarget);
              }}
              className={cn(
                "relative inline-flex shrink-0 items-center pb-2.5 transition-colors sm:pb-3",
                selected
                  ? "font-medium text-foreground"
                  : "text-muted-foreground/65 hover:text-foreground",
              )}
            >
              <span className="max-w-[9.5rem] truncate">{entry.label}</span>
              {selected ? (
                <SegmentedHighlight
                  layoutId="mission-project-tab"
                  className="absolute inset-x-0 bottom-0 h-[1.5px] rounded-full bg-foreground"
                />
              ) : null}
            </button>
          );
          if (!entry.isGeneral && entry.path) {
            return (
              <HoverHint key={entry.key} content={entry.path} side="top" align="start">
                {tabButton}
              </HoverHint>
            );
          }
          return tabButton;
        })}
      </div>

      <div className="shrink-0 pb-2">
        <DropdownMenu
          modal={false}
          onOpenChange={(open) => {
            if (open) suppressMoreMenuCloseFocusRef.current = false;
          }}
        >
          <DropdownMenuTrigger asChild>
            <button
              type="button"
              data-testid="mission-control-more-menu"
              aria-label={t("common.moreActions")}
              className="icon-action relative inline-flex h-7 w-7 items-center justify-center rounded-md text-muted-foreground/65 transition-[color,background-color,scale] duration-150 motion-reduce:transition-none hover:bg-foreground/[0.05] hover:text-foreground data-[state=open]:bg-foreground/[0.06] data-[state=open]:text-foreground"
            >
              <MoreHorizontal className="h-4 w-4" aria-hidden />
            </button>
          </DropdownMenuTrigger>
          <DropdownMenuContent
            align="end"
            className="w-40"
            onCloseAutoFocus={(event) => {
              if (suppressMoreMenuCloseFocusRef.current) {
                suppressMoreMenuCloseFocusRef.current = false;
                event.preventDefault();
              }
            }}
          >
            {tab === "open" && staleKeys.size > 0 ? (
              <DropdownMenuItem
                data-testid="mission-control-select-stale-menu"
                onSelect={selectStale}
              >
                <ListChecks className="h-3.5 w-3.5" aria-hidden />
                {t("missionControl.selectStale")}
              </DropdownMenuItem>
            ) : null}
            <DropdownMenuItem
              data-testid="mission-control-archived-toggle"
              onSelect={() => setTab((current) => (current === "done" ? "open" : "done"))}
            >
              {tab === "done" ? (
                <>
                  <ArrowLeft className="h-3.5 w-3.5" aria-hidden />
                  {t("missionControl.activeSessions")}
                </>
              ) : (
                <>
                  <Archive className="h-3.5 w-3.5" aria-hidden />
                  {t("chat.groups.archived")}
                </>
              )}
            </DropdownMenuItem>
            {canRenameSelectedProject && selectedProject ? (
              <>
                <DropdownMenuSeparator />
                <DropdownMenuItem
                  data-testid="mission-control-rename-project-menu"
                  onSelect={() => {
                    suppressMoreMenuCloseFocusRef.current = true;
                    onRequestRenameProject(selectedProject.project.key!, selectedProject.project.name);
                  }}
                >
                  <Pencil className="h-3.5 w-3.5" aria-hidden />
                  {t("chat.rename")}
                </DropdownMenuItem>
              </>
            ) : null}
          </DropdownMenuContent>
        </DropdownMenu>
      </div>
    </header>
  );

  const bodyElement = tab === "open" ? (
    <div
      key="tab-open"
      className={cn(
        "zen-tab-enter flex flex-col",
        embedded ? "gap-7 sm:gap-8" : "gap-9 sm:gap-10",
        hasSelection && "pb-16",
      )}
    >
      {/* Running / Waiting — same serene flat editorial list as projects */}
      {liveNowItems.length > 0 ? (
        <section aria-label={t("missionControl.liveSessions")} className="space-y-1">
          <div className={cn("mb-0.5 flex items-center justify-between gap-2 border-b pb-1.5", sectionDividerClass)}>
            <h2 className="truncate text-[12px] font-medium tracking-[0.02em] text-muted-foreground/80">
              {t("missionControl.liveSessions")}
            </h2>
          </div>
          {renderSessions(liveNowItems, true)}
        </section>
      ) : null}

      {/* Split Workspace Groups — same serene flat editorial list as projects (desktop only) */}
      {filteredWorkbenchGroups.length > 0 ? (
        <section aria-label={t("missionControl.groups")} className="hidden space-y-1 md:block">
          <div className={cn("mb-0.5 flex items-center justify-between gap-2 border-b pb-1.5", sectionDividerClass)}>
            <h2 className="truncate text-[12px] font-medium tracking-[0.02em] text-muted-foreground/80">
              {t("missionControl.groups")}
            </h2>
          </div>
          <ul>
            {filteredWorkbenchGroups.map((group) => (
              <GroupSessionRow
                key={group.tabKey}
                group={group}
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
      {showTemporary ? (
        <section
          aria-label={t("temporaryChat.sectionTitle")}
          className="space-y-2"
        >
          <div className="flex items-center gap-2 text-[12px] text-muted-foreground/75">
            <span className="font-medium text-foreground/80">
              {t("temporaryChat.sectionTitle")}
            </span>
          </div>
          <div className="divide-y divide-border/30 border-t border-border/35 dark:divide-white/[0.05] dark:border-white/[0.06]">
            {temporarySessions.map((session) => {
              const label = session.title?.trim() || deriveTitle(session.preview, t("temporaryChat.title"));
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
                    data-mission-session-row={session.key}
                    onMouseEnter={preloadThreadShellOnIntent}
                    onFocus={preloadThreadShellOnIntent}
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
                      aria-label={t("temporaryChat.closeAction", { title: label })}
                      onClick={() => onCloseTemporaryChat(session.key)}
                      className="icon-action inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-md text-muted-foreground/60 transition-[color,background-color,scale] duration-150 motion-reduce:transition-none hover:bg-foreground/[0.06] hover:text-foreground"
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
      {empty && loading ? (
        <SkeletonStatus label={t("chat.loading")} className="w-full">
          <OverviewRowsSkeleton />
        </SkeletonStatus>
      ) : empty ? (
        <div
          className={cn(
            "flex flex-col items-center justify-center gap-3 text-center",
            embedded ? "py-10" : "py-24",
          )}
        >
          <p className="text-[14px] text-muted-foreground/80">
            {t("missionControl.noActiveSessions")}
          </p>
          {isChannelWorkspace(projectFilter) ? (
            <p className="max-w-xs text-[12.5px] text-muted-foreground/65">
              {t("missionControl.channelEmptyHint")}
            </p>
          ) : embedded ? null : <button
            type="button"
            onClick={handleEmptyNewChat}
            className="inline-flex h-8 items-center gap-1.5 rounded-full bg-foreground/[0.06] ps-3 pe-3.5 text-[12.5px] font-medium text-foreground transition-colors hover:bg-foreground/[0.1]"
          >
            <ComposeIcon className="h-3.5 w-3.5" aria-hidden />
            <span>
              {selectedProject && !selectedProject.project.isGeneral
                ? t("chat.newInProject", { project: selectedProject.project.name })
                : t("sidebar.newChat")}
            </span>
          </button>}
        </div>
      ) : (
        <div className={projectFilter !== null ? "space-y-1" : "space-y-8"}>
          {visibleProjects.map((group) => (
            <ProjectSection
              key={group.project.id}
              group={group}
              isFilteredProject={projectFilter !== null}
              dividerClassName={sectionDividerClass}
              renderSessions={renderSessions}
              onOpenArchived={() => {
                onScopeChange({ projectId: group.project.id });
                setTab("done");
              }}
              onNewChatInProject={onNewChatInProject}
              onNewChat={onNewChat}
              onRequestRenameProject={onRequestRenameProject}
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
            <span>{t("common.back")}</span>
          </button>
          <div className="flex min-w-0 max-w-xs flex-1 items-center">
            <IconSearchField inputRef={archiveInput} value={doneFilter} {...archiveSearch.inputProps} placeholder={t("missionControl.filterArchived")}
              onChange={event => setDoneFilter(event.target.value)}
              onClear={clearArchiveSearch} clearLabel={t("common.clearFilter")}
              onKeyDown={event => {
                if (!event.nativeEvent.isComposing && event.key === "Escape" && doneFilter) {
                  event.preventDefault(); clearArchiveSearch();
                }
              }} className="h-8 rounded-lg text-ui-label" />
            <SearchSummary query={archiveSearch.query} pending={archiveSearch.pending} count={filteredArchived.length} />
          </div>
        </div>
        {filteredArchived.length > 0 ? (
          <button
            type="button"
            disabled={archiveSearch.pending}
            onClick={() => restoreRows(filteredArchived.map((item) => item.session.key))}
            className="icon-action inline-flex shrink-0 items-center gap-1.5 rounded-md px-2 py-1 text-[12px] text-muted-foreground/70 transition-[color,background-color,scale] duration-150 motion-reduce:transition-none hover:bg-foreground/[0.04] hover:text-foreground"
          >
            <ArchiveRestore className="h-3.5 w-3.5" aria-hidden />
            <span>{t("missionControl.restoreAll")}</span>
          </button>
        ) : null}
      </div>

      {filteredArchived.length === 0 ? (
        <div className={cn("text-center text-[13.5px] text-muted-foreground/70", embedded ? "py-10" : "py-16")}>
          {archiveSearch.query.trim()
            ? t("common.noMatches")
            : t("missionControl.noArchivedSessions")}
        </div>
      ) : (
        <ul className="space-y-0.5">
          {filteredArchived.map((item) => (
            <li
              key={item.session.key}
              data-archive-row={item.session.key}
              className="group -mx-3 flex items-center gap-3 rounded-xl px-3 py-2.5 transition-colors hover:bg-foreground/[0.032] dark:hover:bg-white/[0.035]"
            >
              <button
                type="button"
                onMouseEnter={preloadThreadShellOnIntent}
                onFocus={preloadThreadShellOnIntent}
                onClick={() => onSelectSession(item.session.key)}
                className="flex min-w-0 flex-1 items-baseline gap-2.5 text-left"
              >
                <span className="min-w-0 flex-1 truncate text-[13.5px] text-foreground/75 transition-colors group-hover:text-foreground">
                  <SearchMark text={item.title} query={archiveSearch.query} />
                </span>
                <span className="shrink-0 text-[12px] text-muted-foreground/50"><SearchMark text={item.project.name} query={archiveSearch.query} /></span>
                {item.automationCount ? (
                  <span className="inline-flex shrink-0 self-center">
                    <AutomationProtectedBadge count={item.automationCount} />
                  </span>
                ) : null}
              </button>

              <div className="relative flex shrink-0 items-center gap-1">
                <span className="text-[12px] tabular-nums text-muted-foreground/55 transition-opacity duration-150 media-hover:group-hover:opacity-0 media-hover:group-focus-within:opacity-0">
                  <SessionAge updatedMs={item.updatedMs} locale={i18n.resolvedLanguage} />
                </span>
                <div className="flex items-center gap-0.5 transition-opacity duration-150 media-hover:pointer-events-none media-hover:absolute media-hover:right-0 media-hover:opacity-0 media-hover:group-hover:pointer-events-auto media-hover:group-hover:opacity-100 media-hover:group-focus-within:pointer-events-auto media-hover:group-focus-within:opacity-100">
                  <button
                    type="button"
                    aria-label={t("missionControl.restoreNamed", { title: item.title })}
                    onClick={() => restoreRows([item.session.key])}
                    className="icon-action inline-flex h-7 items-center gap-1 rounded-lg px-1.5 text-[12px] text-muted-foreground transition-[color,background-color,scale] duration-150 motion-reduce:transition-none hover:bg-foreground/[0.05] hover:text-foreground media-hover:px-2"
                  >
                    <ArchiveRestore className="h-3.5 w-3.5" aria-hidden />
                    <span className="hidden media-hover:inline">{t("chat.unarchive")}</span>
                  </button>
                  {item.session.kind !== "channel" ? (
                    <button
                      type="button"
                      aria-label={t("chat.delete")}
                      onClick={() => onRequestDeleteMany([{ key: item.session.key, label: item.title }])}
                      className="icon-action inline-flex h-7 w-7 items-center justify-center rounded-lg text-muted-foreground transition-[color,background-color,scale] duration-150 motion-reduce:transition-none hover:bg-destructive/10 hover:text-destructive"
                    >
                      <Trash2 className="h-3.5 w-3.5" aria-hidden />
                    </button>
                  ) : null}
                </div>
              </div>
            </li>
          ))}
        </ul>
      )}
    </section>
  );

  const batchBarElement = tab === "open" && hasSelection ? (
    <div className="pointer-events-none fixed inset-x-0 bottom-6 z-30 flex justify-center px-4">
      <m.div
        data-testid="mission-control-batch-bar"
        layout={motionAllowed}
        initial={motionAllowed ? { opacity: 0, y: 14, scale: 0.96, filter: "blur(4px)" } : false}
        animate={{ opacity: 1, y: 0, scale: 1, filter: "blur(0px)" }}
        transition={MOTION_SPRINGS.smooth}
        className="pointer-events-auto inline-flex max-w-full items-center gap-1 rounded-full bg-background/95 p-1.5 ps-4 text-caption shadow-[0_12px_36px_-8px_rgba(15,23,42,0.18),0_0_0_1px_rgba(15,23,42,0.06)] backdrop-blur-xl dark:bg-popover/95 dark:shadow-[0_12px_36px_-8px_rgba(0,0,0,0.6),0_0_0_1px_rgba(255,255,255,0.08)]"
      >
        <RollingNumber
          value={t("chat.selectedCount", { count: selectedKeys.size })}
          numericValue={selectedKeys.size}
          className="sr-only shrink-0 font-medium text-foreground sm:not-sr-only"
        />
        <span aria-hidden className="min-w-5 text-center text-sm font-medium tabular-nums sm:hidden">
          {selectedKeys.size}
        </span>

        <button
          type="button"
          onClick={() => {
            if (allSelectableSelected) {
              setSelection(new Map());
            } else {
              setSelection(new Map(selectableSessions.map((item) => [item.session.key, "manual"])));
            }
          }}
          className={cn(
            "icon-action inline-flex size-10 shrink-0 items-center justify-center rounded-full text-muted-foreground transition-colors media-hover:hover:bg-foreground/[0.06] media-hover:hover:text-foreground sm:h-8 sm:w-auto sm:px-3",
            allSelectableSelected && "max-sm:text-foreground",
          )}
        >
          <ListChecks className="size-4 sm:hidden" aria-hidden />
          <span className="sr-only sm:not-sr-only">
            {allSelectableSelected ? t("common.clear") : t("common.selectAll")}
          </span>
        </button>

        {staleKeys.size > 0 ? (
          <button
            type="button"
            data-testid="mission-control-select-stale"
            onClick={selectStale}
            className="hidden h-8 shrink-0 rounded-full px-3 text-muted-foreground transition-colors hover:bg-foreground/[0.06] hover:text-foreground sm:inline-flex sm:items-center"
          >
            {t("missionControl.stale")}
          </button>
        ) : null}

        {selectedCanCreateGroup ? (
          <button
            type="button"
            onClick={() => {
              createGroupWithFeedback(selectedKeysList);
              setSelection(new Map());
            }}
            className="icon-action hidden h-8 shrink-0 items-center gap-1.5 rounded-full ps-2.5 pe-3.5 font-medium text-foreground transition-[color,background-color,scale] duration-150 motion-reduce:transition-none hover:bg-foreground/[0.06] md:inline-flex"
          >
            <PanelsTopLeft className="h-3.5 w-3.5" aria-hidden />
            <span>{t("workbench.createGroup")}</span>
          </button>
        ) : null}

        {selectedJoinableGroups.length > 0 ? (
          <DropdownMenu modal={false}>
            <DropdownMenuTrigger asChild>
              <button
                type="button"
                className="hidden h-8 shrink-0 items-center gap-1.5 rounded-full ps-2.5 pe-3.5 font-medium text-foreground transition-colors hover:bg-foreground/[0.06] md:inline-flex"
              >
                <Columns2 className="h-3.5 w-3.5" aria-hidden />
                <span>{t("missionControl.addToGroup")}</span>
              </button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="center" side="top" className="w-48">
              {selectedJoinableGroups.map((group) => (
                <DropdownMenuItem
                  key={group.tabKey}
                  onSelect={() => {
                    attachPanesWithFeedback(group.tabKey, selectedKeysList);
                    setSelection(new Map());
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
          disabled={batchAction !== null || selectedArchivableKeys.length === 0}
          aria-busy={batchAction === "archive"}
          onClick={() => void applyBatch("archive")}
          className="icon-action inline-flex size-10 shrink-0 items-center justify-center gap-1.5 rounded-full font-medium text-foreground transition-[color,background-color,scale] duration-150 motion-reduce:transition-none hover:bg-foreground/[0.06] disabled:pointer-events-none disabled:opacity-35 sm:h-8 sm:w-auto sm:ps-2.5 sm:pe-3.5"
        >
          {batchAction === "archive"
            ? <LoadingRing className="size-4 sm:size-3.5" />
            : <Archive className="size-4 sm:size-3.5" aria-hidden />}
          <span className="sr-only sm:not-sr-only">{t("chat.archive")}</span>
        </button>

        {!includesChannel && <button
          type="button"
          disabled={batchAction !== null}
          aria-busy={batchAction === "delete"}
          onClick={() => void applyBatch("delete")}
          className="icon-action inline-flex size-10 shrink-0 items-center justify-center gap-1.5 rounded-full font-medium text-destructive transition-[color,background-color,scale] duration-150 motion-reduce:transition-none hover:bg-destructive/10 disabled:pointer-events-none disabled:opacity-35 sm:h-8 sm:w-auto sm:ps-2.5 sm:pe-3.5"
        >
          {batchAction === "delete"
            ? <LoadingRing className="size-4 sm:size-3.5" />
            : <Trash2 className="size-4 sm:size-3.5" aria-hidden />}
          <span className="sr-only sm:not-sr-only">{t("chat.delete")}</span>
        </button>}

        <button
          type="button"
          aria-label={t("common.clearSelection")}
          onClick={() => setSelection(new Map())}
          className="icon-action inline-flex size-10 shrink-0 items-center justify-center rounded-full text-muted-foreground transition-[color,background-color,scale] duration-150 motion-reduce:transition-none hover:bg-foreground/[0.06] hover:text-foreground sm:size-8"
        >
          <X className="size-4 sm:size-3.5" aria-hidden />
        </button>
      </m.div>
    </div>
  ) : null;

  if (embedded) {
    return (
      <div
        ref={containerRef}
        data-testid="mission-control-view"
        data-embedded=""
        className="zen-surface-enter mx-auto mt-2 w-full max-w-[58rem]"
      >
        <div
          ref={panelRef}
          data-testid="mission-control-glass-panel"
          className="thread-composer-surface liquid-glass-surface relative flex max-h-[var(--hero-below-max-height,calc(100dvh-14rem))] w-full flex-col overflow-clip rounded-prominent px-6 pb-6 pt-4 sm:px-7 sm:pb-7 sm:pt-5"
        >
          {headerElement}
          <div
            ref={innerScrollRef}
            data-testid="mission-control-scrollport"
            className="relative -mx-6 min-h-0 flex-1 overflow-y-auto overscroll-y-auto px-6 sm:-mx-7 sm:px-7"
          >
            <Scrollbar />
            {bodyElement}
          </div>
        </div>
        {batchBarElement}
      </div>
    );
  }

  return (
    <div
      ref={containerRef}
      data-testid="mission-control-view"
      data-theme-surface
      onScroll={(event) => headerRef.current?.toggleAttribute("data-scrolled", event.currentTarget.scrollTop > 4)}
      className="zen-surface-enter relative h-full min-h-0 w-full overflow-y-auto overscroll-contain bg-background"
    >
      <Scrollbar />
      <div
        className={cn(
          "mx-auto flex w-full max-w-[780px] flex-col px-5 pb-16 sm:px-10",
          compactSingleScope ? "gap-3 sm:gap-4" : "gap-8 sm:gap-9",
        )}
      >
        {headerElement}
        {bodyElement}
      </div>
      {batchBarElement}
    </div>
  );
}

/** Flat editorial single-line row for split workspace groups, aligned 1:1 with project rows. */
function GroupSessionRow({
  group,
  isNewlyCreated,
  isRecentlyUpdated,
  onOpen,
  onDetachPane,
  onRename,
  onDissolve,
}: {
  group: DecoupledWorkbenchGroup;
  isNewlyCreated: boolean;
  isRecentlyUpdated: boolean;
  onOpen: () => void;
  onDetachPane?: (paneKey: string) => void;
  onRename?: () => void;
  onDissolve?: () => void;
}) {
  const { t } = useTranslation();
  const suppressMenuCloseFocusRef = useRef(false);
  const paneCountLabel = t("workbench.paneCount", { count: group.panes.length });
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
            <Columns2 className="h-3.5 w-3.5" aria-hidden />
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
            <div className="flex items-center transition-opacity duration-150 media-hover:pointer-events-none media-hover:absolute media-hover:right-0 media-hover:opacity-0 media-hover:group-hover:pointer-events-auto media-hover:group-hover:opacity-100 media-hover:group-focus-within:pointer-events-auto media-hover:group-focus-within:opacity-100 media-hover:group-has-[[data-state=open]]:pointer-events-auto media-hover:group-has-[[data-state=open]]:opacity-100">
              <DropdownMenu modal={false} onOpenChange={(open) => { if (open) suppressMenuCloseFocusRef.current = false; }}>
                <DropdownMenuTrigger asChild>
                  <button
                    type="button"
                    aria-label={t("chat.actions", { title: group.title })}
                    className="icon-action relative inline-flex h-6 w-6 items-center justify-center rounded-md text-muted-foreground/65 transition-[color,background-color,scale] duration-150 motion-reduce:transition-none hover:bg-foreground/[0.06] hover:text-foreground"
                  >
                    <MoreHorizontal className="h-3.5 w-3.5" aria-hidden />
                  </button>
                </DropdownMenuTrigger>
                <DropdownMenuContent
                  align="end"
                  className="w-56"
                  onCloseAutoFocus={(event) => {
                    if (suppressMenuCloseFocusRef.current) {
                      suppressMenuCloseFocusRef.current = false;
                      event.preventDefault();
                    }
                  }}
                >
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
                            {t("workbench.detachPane")}
                          </span>
                        </DropdownMenuItem>
                      ))}
                      {onRename || onDissolve ? <DropdownMenuSeparator /> : null}
                    </>
                  ) : null}
                  {onRename ? (
                    <DropdownMenuItem
                      onSelect={() => {
                        suppressMenuCloseFocusRef.current = true;
                        onRename();
                      }}
                    >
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
  dividerClassName,
  renderSessions,
  onOpenArchived,
  onNewChatInProject,
  onNewChat,
  onRequestRenameProject,
}: {
  group: ProjectWorkspaceGroup;
  isFilteredProject: boolean;
  dividerClassName: string;
  renderSessions: (items: EnrichedSession[]) => React.ReactNode;
  onOpenArchived: () => void;
  onNewChatInProject: (projectPath: string, projectName: string) => void;
  onNewChat: () => void;
  onRequestRenameProject: (projectKey: string, label: string) => void;
}) {
  const { t } = useTranslation();
  const { project } = group;
  const suppressMenuCloseFocusRef = useRef(false);
  const [visibleLimit, setVisibleLimit] = useState(40);
  const visibleSessions = group.openSessions.slice(0, visibleLimit);
  const remainingCount = Math.max(0, group.openSessions.length - visibleSessions.length);

  return (
    <section aria-label={project.name} className="group/section space-y-1">
      {/* Whisper-quiet Project Header (omitted when filtered to a single project tab to avoid repeating the active tab name) */}
      {!isFilteredProject ? (
        <div className={cn("mb-0.5 flex items-center justify-between gap-2 border-b pb-1.5", dividerClassName)}>
          <div className="flex min-w-0 items-center gap-2">
            <HoverHint enabled={Boolean(!project.isGeneral && project.path)} content={project.path ?? ""} side="top" align="start">
              <h2 className="truncate text-[12px] font-medium tracking-[0.02em] text-muted-foreground/80">
                {project.name}
              </h2>
            </HoverHint>
          </div>

          <div
            className="flex shrink-0 items-center gap-1 opacity-55 transition-opacity duration-150 media-hover:opacity-0 media-hover:group-hover/section:opacity-100 media-hover:focus-within:opacity-100 media-hover:has-[[data-state=open]]:opacity-100"
          >
            {!isChannelWorkspace(project.id) && <button
              type="button"
              aria-label={t("chat.newInProject", { project: project.name })}
              onClick={() => {
                if (!project.isGeneral && project.path) {
                  onNewChatInProject(project.path, project.name);
                } else {
                  onNewChat();
                }
              }}
              className="icon-action inline-flex h-6 w-6 items-center justify-center rounded-md text-muted-foreground/70 transition-[color,background-color,scale] duration-150 motion-reduce:transition-none hover:bg-foreground/[0.05] hover:text-foreground"
            >
              <ComposeIcon className="h-3.5 w-3.5" aria-hidden />
            </button>}
            <DropdownMenu modal={false} onOpenChange={(open) => { if (open) suppressMenuCloseFocusRef.current = false; }}>
              <DropdownMenuTrigger asChild>
                <button
                  type="button"
                  aria-label={t("chat.actions", { title: project.name })}
                  className="icon-action relative inline-flex h-6 w-6 items-center justify-center rounded-md text-muted-foreground/70 transition-[color,background-color,scale] duration-150 motion-reduce:transition-none hover:bg-foreground/[0.05] hover:text-foreground"
                >
                  <MoreHorizontal className="h-3.5 w-3.5" aria-hidden />
                </button>
              </DropdownMenuTrigger>
              <DropdownMenuContent
                align="end"
                className="w-40"
                onCloseAutoFocus={(event) => {
                  if (suppressMenuCloseFocusRef.current) {
                    suppressMenuCloseFocusRef.current = false;
                    event.preventDefault();
                  }
                }}
              >
                <DropdownMenuItem onSelect={onOpenArchived}>
                  <Archive className="h-3.5 w-3.5" aria-hidden />
                  {t("chat.groups.archived")}
                </DropdownMenuItem>
                {!project.isGeneral && project.key ? (
                  <>
                    <DropdownMenuSeparator />
                    <DropdownMenuItem
                      onSelect={() => {
                        suppressMenuCloseFocusRef.current = true;
                        onRequestRenameProject(project.key!, project.name);
                      }}
                    >
                      <Pencil className="h-3.5 w-3.5" aria-hidden />
                      {t("chat.rename")}
                    </DropdownMenuItem>
                  </>
                ) : null}
              </DropdownMenuContent>
            </DropdownMenu>
          </div>
        </div>
      ) : null}

      {renderSessions(visibleSessions)}
      {remainingCount > 0 ? (
        <div className="pt-1">
          <button
            type="button"
            onClick={() => setVisibleLimit((limit) => limit + 40)}
            className="inline-flex h-8 items-center rounded-lg px-2 text-[12px] text-muted-foreground/75 transition-colors hover:bg-foreground/[0.04] hover:text-foreground"
          >
            {t("chat.showMore", { count: Math.min(40, remainingCount) })}
          </button>
        </div>
      ) : null}
    </section>
  );
}

function SessionRows({
  items, showProject, locale, renamingKey, onBeginRename, onCommitRename, onCloseRename,
  selectedKeys, onToggleSelect, onSelectSession, onTogglePin, onCompleteSession, onRequestDeleteMany,
  onCreateTab, joinableGroups, onAttachPaneToTab, onDetachPaneFromTab, recentlyGroupedKeys,
}: {
  items: EnrichedSession[];
  showProject: boolean;
  locale?: string;
  renamingKey: string | null;
  onBeginRename: (item: EnrichedSession) => void;
  onCommitRename: (key: string, title: string) => Promise<void>;
  onCloseRename: (reason: "save" | "cancel" | "outside") => void;
  selectedKeys: ReadonlySet<string>;
  onToggleSelect: (key: string) => void;
  onSelectSession: (key: string) => void;
  onTogglePin: (key: string) => void;
  onCompleteSession: (key: string) => void;
  onRequestDeleteMany: (items: SessionDeleteItem[]) => void;
  onCreateTab?: (paneKey: string) => void;
  joinableGroups: DecoupledWorkbenchGroup[];
  onAttachPaneToTab?: (tabKey: string, paneKey: string) => void;
  onDetachPaneFromTab?: (tabKey: string, paneKey: string) => void;
  recentlyGroupedKeys: ReadonlySet<string>;
}) {
  const { t } = useTranslation();
  const canHover = useMediaQuery("(hover: hover)", true);
  return (
      <ul>
        {items.map((item) => {
          const nativeSession = item.session.kind !== "channel";
          const isRenaming = nativeSession && renamingKey === item.session.key;
          const canArchive = canArchiveSession(item);
          const isLive = item.attention === "running" || item.attention === "recovery";
          const isSelected = selectedKeys.has(item.session.key);
          const isRecentlyGrouped = recentlyGroupedKeys.has(item.session.key);
          const hasSelection = selectedKeys.size > 0;
          const showStatus = !hasSelection && (isLive || item.attention === "updated");

          const selectCircle = (
            <button
              type="button"
              onClick={() => onToggleSelect(item.session.key)}
              aria-pressed={isSelected}
              aria-label={t("missionControl.selectNamed", { title: item.title })}
              className="group/check relative inline-flex h-4 w-4 shrink-0 items-center justify-center before:absolute before:-inset-2 before:content-[''] focus-visible:outline-none"
            >
              <span
                aria-hidden
                className={cn(
                  "inline-flex size-3.5 items-center justify-center rounded-full border transition-[background-color,border-color,color,transform] duration-150 motion-safe:group-active/check:scale-90 motion-reduce:transition-none group-focus-visible/check:ring-2 group-focus-visible/check:ring-foreground/30 group-focus-visible/check:ring-offset-1",
                  isSelected
                    ? "border-foreground bg-foreground text-background"
                    : "border-foreground/25 bg-transparent text-transparent group-hover/check:border-foreground/55 group-hover/check:bg-foreground/[0.04] group-hover/check:text-foreground/65 dark:border-white/25 dark:group-hover/check:border-white/55",
                )}
              >
                <Check
                  className={cn(
                    "size-3 transition-transform duration-150 motion-reduce:transition-none",
                    isSelected ? "scale-100 zen-done-pop" : "motion-safe:scale-75 motion-safe:group-hover/check:scale-100",
                  )}
                />
              </span>
            </button>
          );

          return (
            <li key={item.session.key} data-archive-row={item.session.key}>
              <div
                className={cn(
                  "group relative -mx-3 flex h-11 items-center gap-3 rounded-xl px-3 transition-colors duration-150 hover:bg-foreground/[0.032] dark:hover:bg-white/[0.035]",
                  isSelected && "bg-foreground/[0.038]",
                  isRecentlyGrouped && "zen-row-grouped",
                )}
              >
                {/* Left slot: 16px box aligns SessionStatusDot and selection circle on the exact same optical axis */}
                <div className="relative flex h-4 w-4 shrink-0 items-center justify-center">
                  {showStatus ? (
                    <span className="pointer-events-none absolute inset-0 inline-flex items-center justify-center transition-[opacity,transform] duration-150 motion-reduce:transition-none group-hover:opacity-0 motion-safe:group-hover:scale-75 group-focus-within:opacity-0 group-focus-within:transition-none">
                      <SessionStatusDot state={item.attention} size="md" />
                    </span>
                  ) : null}
                  <div className={cn("flex items-center justify-center", showStatus && (canHover
                    ? "pointer-events-none opacity-0 transition-[opacity,transform] duration-150 motion-reduce:transition-none motion-safe:scale-90 group-hover:pointer-events-auto group-hover:opacity-100 motion-safe:group-hover:scale-100 group-focus-within:pointer-events-auto group-focus-within:opacity-100 motion-safe:group-focus-within:scale-100 group-focus-within:transition-none"
                    : "opacity-0 focus-within:opacity-100"))}>
                    {selectCircle}
                  </div>
                </div>

                {/* Single Clean Title Line */}
                <div className="min-w-0 flex-1">
                  {isRenaming ? (
                    <SidebarTopicRename
                      title={item.title}
                      onSave={(title) => onCommitRename(item.session.key, title)}
                      onClose={onCloseRename}
                    />
                  ) : (
                    <button
                      data-mission-session-row={item.session.key}
                      type="button"
                      onMouseEnter={hasSelection ? undefined : preloadThreadShellOnIntent}
                      onFocus={hasSelection ? undefined : preloadThreadShellOnIntent}
                      onClick={(event) => {
                        if (hasSelection || event.metaKey || event.ctrlKey) {
                          event.preventDefault();
                          onToggleSelect(item.session.key);
                        } else {
                          onSelectSession(item.session.key);
                        }
                      }}
                      className="flex w-full min-w-0 items-center gap-2 rounded text-left focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-foreground/30"
                    >
                      <span className="min-w-0 truncate text-[14px] font-normal leading-[1.3] text-foreground/90 group-hover:text-foreground">
                        {item.title}
                      </span>
                      {showProject ? (
                        <span className="max-w-[min(8rem,35%)] shrink-0 truncate text-[12px] text-muted-foreground/55">
                          {item.project.name}
                        </span>
                      ) : null}
                      {item.pinned ? <SubtlePinMark /> : null}
                      <AutomationProtectedBadge count={item.automationCount} compact />
                      <SplitGroupBadge title={item.workbenchTabTitle} className={cn(isRecentlyGrouped && "zen-done-pop text-foreground/80")} />
                    </button>
                  )}
                </div>

                {/* Right: Quiet time -> smooth hover actions (Archive, Pin, overflow) */}
                {!isRenaming ? (
                  <div className="flex h-7 shrink-0 items-center gap-1 media-hover:grid media-hover:justify-items-end">
                    <span className="text-[12px] tabular-nums text-muted-foreground/50 media-hover:pointer-events-none media-hover:col-start-1 media-hover:row-start-1 transition-opacity duration-150 media-hover:group-hover:opacity-0 media-hover:group-focus-within:opacity-0 media-hover:group-has-[[data-state=open]]:opacity-0">
                      {item.attention === "running" ? (
                        <RunningSessionElapsed startedAtSec={item.session.runStartedAt} />
                      ) : item.attention === "recovery" ? (
                        <span className="inline-flex items-center gap-1.5 text-amber-600/90 dark:text-amber-400/90">
                          <span className="font-medium">{t("chat.activity.waiting")}</span>
                          {item.updatedMs ? <SessionAge updatedMs={item.updatedMs} locale={locale} /> : null}
                        </span>
                      ) : (
                        <SessionAge updatedMs={item.updatedMs} locale={locale} />
                      )}
                    </span>

                    <div className="flex items-center gap-0.5 transition-opacity duration-150 media-hover:pointer-events-none media-hover:col-start-1 media-hover:row-start-1 media-hover:opacity-0 media-hover:group-hover:pointer-events-auto media-hover:group-hover:opacity-100 media-hover:group-focus-within:pointer-events-auto media-hover:group-focus-within:opacity-100 media-hover:group-has-[[data-state=open]]:pointer-events-auto media-hover:group-has-[[data-state=open]]:opacity-100">
                      {canHover && <>
                        {canArchive ? (
                          <HoverHint content={t("chat.archive")} side="top">
                            <button
                              type="button"
                              aria-label={t("missionControl.archiveNamed", { title: item.title })}
                              onClick={() => onCompleteSession(item.session.key)}
                              className="icon-action inline-flex h-6 w-6 items-center justify-center rounded-md text-muted-foreground/65 transition-[color,background-color,scale] duration-150 motion-reduce:transition-none hover:bg-foreground/[0.06] hover:text-foreground"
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
                            className="icon-action inline-flex h-6 w-6 items-center justify-center rounded-md text-muted-foreground/65 transition-[color,background-color,scale] duration-150 motion-reduce:transition-none hover:bg-foreground/[0.06] hover:text-foreground"
                          >
                            {item.pinned ? <PinOff className="h-3.5 w-3.5" aria-hidden /> : <Pin className="h-3.5 w-3.5" aria-hidden />}
                          </button>
                        </HoverHint>
                        {item.workbenchTabKey && onDetachPaneFromTab ? (
                          <HoverHint content={t("missionControl.removeFromGroup")} side="top">
                            <button
                              type="button"
                              aria-label={t("missionControl.removeFromGroupNamed", { title: item.title })}
                              onClick={() => onDetachPaneFromTab(item.workbenchTabKey!, item.session.key)}
                              className="icon-action inline-flex h-6 w-6 items-center justify-center rounded-md text-muted-foreground/65 transition-[color,background-color,scale] duration-150 motion-reduce:transition-none hover:bg-foreground/[0.06] hover:text-foreground"
                            >
                              <Ungroup className="h-3.5 w-3.5" aria-hidden />
                            </button>
                          </HoverHint>
                        ) : nativeSession && onCreateTab && !item.workbenchTabKey ? (
                          <DropdownMenu modal={false}>
                            <HoverHint content={t("missionControl.group")} side="top">
                              <DropdownMenuTrigger asChild>
                                <button
                                  type="button"
                                  aria-label={t("missionControl.groupNamed", { title: item.title })}
                                  className="icon-action relative inline-flex h-6 w-6 items-center justify-center rounded-md text-muted-foreground/65 transition-[color,background-color,scale] duration-150 motion-reduce:transition-none hover:bg-foreground/[0.06] hover:text-foreground"
                                >
                                  <PanelsTopLeft className="h-3.5 w-3.5" aria-hidden />
                                </button>
                              </DropdownMenuTrigger>
                            </HoverHint>
                            <DropdownMenuContent align="end" className="w-48">
                              <DropdownMenuItem onSelect={() => onCreateTab(item.session.key)}>
                                {t("workbench.openInSplit", { defaultValue: "Open in split" })}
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
                      </>}
                      <DropdownMenu modal={false}>
                        <DropdownMenuTrigger asChild>
                          <button
                            type="button"
                            aria-label={t("chat.actions", { title: item.title })}
                            className="icon-action relative inline-flex h-6 w-6 items-center justify-center rounded-md text-muted-foreground/65 transition-[color,background-color,scale] duration-150 motion-reduce:transition-none hover:bg-foreground/[0.06] hover:text-foreground"
                          >
                            <MoreHorizontal className="h-3.5 w-3.5" aria-hidden />
                          </button>
                        </DropdownMenuTrigger>
                        <DropdownMenuContent
                          align="end"
                          className="w-44"
                        >
                          <DropdownMenuItem onSelect={() => onToggleSelect(item.session.key)}>
                            {isSelected ? t("missionControl.deselect") : t("missionControl.select")}
                          </DropdownMenuItem>
                          {nativeSession ? (
                            <DropdownMenuItem onSelect={() => onBeginRename(item)}>
                              {t("chat.rename")}
                            </DropdownMenuItem>
                          ) : null}
                          <DropdownMenuItem onSelect={() => onTogglePin(item.session.key)}>
                            {item.pinned ? t("chat.unpin") : t("chat.pin")}
                          </DropdownMenuItem>
                          {item.workbenchTabKey && onDetachPaneFromTab ? (
                            <DropdownMenuItem onSelect={() => onDetachPaneFromTab(item.workbenchTabKey!, item.session.key)}>
                              {t("missionControl.removeFromGroup")}
                            </DropdownMenuItem>
                          ) : null}
                          {nativeSession && onCreateTab && !item.workbenchTabKey ? (
                            <DropdownMenuItem onSelect={() => onCreateTab(item.session.key)}>
                              {t("workbench.openInSplit", { defaultValue: "Open in split" })}
                            </DropdownMenuItem>
                          ) : null}
                          {nativeSession && !item.workbenchTabKey && joinableGroups.length > 0 && onAttachPaneToTab ? (
                            <DropdownMenuSub>
                              <DropdownMenuSubTrigger>
                                {t("missionControl.addToGroup")}
                              </DropdownMenuSubTrigger>
                              <DropdownMenuSubContent className="w-48">
                                {joinableGroups.map((group) => (
                                  <DropdownMenuItem
                                    key={group.tabKey}
                                    onSelect={() => onAttachPaneToTab(group.tabKey, item.session.key)}
                                  >
                                    <span className="min-w-0 flex-1 truncate">{group.title}</span>
                                  </DropdownMenuItem>
                                ))}
                              </DropdownMenuSubContent>
                            </DropdownMenuSub>
                          ) : null}
                          {canArchive ? (
                            <DropdownMenuItem onSelect={() => onCompleteSession(item.session.key)}>
                              {t("chat.archive")}
                            </DropdownMenuItem>
                          ) : null}
                          {nativeSession ? (
                            <>
                              <DropdownMenuSeparator />
                              <DropdownMenuItem
                                tone="destructive"
                                onSelect={() => onRequestDeleteMany([{ key: item.session.key, label: item.title }])}
                              >
                                {t("chat.delete")}
                              </DropdownMenuItem>
                            </>
                          ) : null}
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
  );
}
