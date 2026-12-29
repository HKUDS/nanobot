import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { m } from "motion/react";
import { useTranslation } from "react-i18next";
import {
  Archive,
  ArchiveRestore,
  ArrowLeft,
  Check,
  Columns2,
  ComposeIcon,
  ListChecks,
  Maximize2,
  Minimize2,
  MoreHorizontal,
  PanelsTopLeft,
  Pencil,
  Pin,
  PinOff,
  Trash2,
  Ungroup,
  X,
  type IconComponent,
} from "@/icons";
import { MAX_WORKBENCH_PANES } from "@/application/shell/workbench-model";
import {
  batchTargets, canArchive, deleteTarget, groupOptions, isLive, overview, selectionFor, sessionKey, snapshot,
  type BatchAction, type Overview, type Selection,
} from "@/application/topics/overview";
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
import { moveOption } from "@/components/ui/form-control";
import { HoverHint } from "@/components/ui/hover-hint";
import { LoadingRing } from "@/components/ui/loading-ring";
import { MOTION_SPRINGS } from "@/components/ui/motion-presets";
import { BlurMorph, RollingNumber, SegmentedHighlight, useMotionAllowed } from "@/components/ui/motion-primitives";
import { Scrollbar } from "@/components/ui/scrollbar";
import { IconSearchField, SearchMark, SearchSummary, useSettledSearch } from "@/components/ui/search";
import { useToast } from "@/components/ui/toast";
import { useMediaQuery } from "@/hooks/useMediaQuery";
import { hasAnyOverlayMounted } from "@/lib/dom-overlays";
import {
  type DecoupledWorkbenchGroup,
  type EnrichedSession,
  isChannelWorkspace,
  type OverviewScope,
  type SessionIntelligenceSnapshot,
} from "@/lib/session-intelligence";
import { deriveTitle } from "@/lib/format";
import { useLiquidGlass } from "@/lib/liquid-glass";
import type { ChatSummary, SessionDeleteItem } from "@/lib/types";
import { cn } from "@/lib/utils";
import "@/components/conversation-placeholders.css";
import { useArchiveRowMotion } from "./useArchiveRowMotion";
import "./session-zen.css";

export interface MissionControlViewProps {
  request?: { expand: boolean };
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

function useExpansion(request: MissionControlViewProps["request"]) {
  const root = useRef<HTMLDivElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const scrollport = useRef<HTMLDivElement>(null);
  const [expanded, setExpanded] = useState(request?.expand ?? false);
  const expansionFrom = useRef<DOMRect | null>(null);
  const motionAllowed = useMotionAllowed();
  useLiquidGlass(panel, { rim: "diagonal", refract: false });

  const changeExpansion = useCallback((next: boolean) => {
    if (root.current?.hasAttribute("data-expanded-topics") === next) return;
    // Capture the current frame before React cancels an interrupted transition.
    if (panel.current && getComputedStyle(panel.current).visibility === "visible") {
      expansionFrom.current = panel.current.getBoundingClientRect();
    }
    setExpanded(next);
  }, []);

  useLayoutEffect(() => {
    changeExpansion(request?.expand ?? false);
  }, [request, changeExpansion]);

  useLayoutEffect(() => {
    const from = expansionFrom.current;
    expansionFrom.current = null;
    if (!from || !root.current || !panel.current || !motionAllowed || window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;
    // The grid switches rows immediately. Animate the glass edges without scaling the text.
    const origin = root.current.getBoundingClientRect().top;
    const frames = [from, panel.current.getBoundingClientRect()].map(rect => ({
      position: "absolute", top: `${rect.top - origin}px`, height: `${rect.height}px`, maxHeight: "none",
    }));
    const animation = panel.current.animate(frames, {
      duration: expanded ? 320 : 260, easing: "cubic-bezier(0.28, 0.1, 0.16, 1)",
    });
    return () => animation.cancel();
  }, [expanded, motionAllowed]);
  return { root, panel, scrollport, expanded, changeExpansion, motionAllowed };
}

function useGrouping(props: MissionControlViewProps) {
  const { onCreateGroup, onCreateTab, onAttachPanesToTab, intelligence } = props;
  const [created, setCreated] = useState<Set<string>>(() => new Set());
  const [grouped, setGrouped] = useState<Set<string>>(() => new Set());
  const [updated, setUpdated] = useState<string | null>(null);
  const previous = useRef<Set<string> | null>(null);
  const timers = useRef(new Set<number>());
  useEffect(() => {
    const active = timers.current;
    return () => active.forEach(id => window.clearTimeout(id));
  }, []);

  function after(ms: number, callback: () => void) {
    const id = window.setTimeout(() => {
      timers.current.delete(id);
      callback();
    }, ms);
    timers.current.add(id);
  }

  function pulse(set: typeof setCreated, keys: string[], ms: number) {
    if (!keys.length) return;
    set(current => new Set([...current, ...keys]));
    after(ms, () => set(current => {
      const next = new Set(current);
      keys.forEach(key => next.delete(key));
      return next;
    }));
  }

  useEffect(() => {
    const before = previous.current;
    const keys = new Set(intelligence.workbenchGroups.map(group => group.tabKey));
    previous.current = keys;
    if (before) pulse(setCreated, [...keys].filter(key => !before.has(key)), 800);
  }, [intelligence.workbenchGroups]);

  function group(keys: string[], target?: string) {
    if (target !== undefined) onAttachPanesToTab?.(target, keys);
    else if (keys.length === 1) onCreateTab?.(keys[0]);
    else onCreateGroup?.(keys);
    pulse(setGrouped, keys, 760);
    if (target) {
      setUpdated(null);
      after(16, () => setUpdated(target));
      after(820, () => setUpdated(current => current === target ? null : current));
    }
  }
  return { created, grouped, updated, group };
}

function useSelection(
  props: MissionControlViewProps,
  view: Overview,
  root: React.RefObject<HTMLElement>,
  onConfirmDelete: (items: SessionDeleteItem[], onConfirmed?: () => void) => void,
) {
  const { t } = useTranslation();
  const showToast = useToast();
  const [requested, setSelection] = useState<Selection>(() => new Map());
  const selection = useMemo(() => selectionFor(view, requested), [view, requested]);
  const capture = useArchiveRowMotion(root);
  const busy = useRef(false);
  const [pending, setPending] = useState<BatchAction | null>(null);
  const { byKey } = props.intelligence;
  const current = { props, selection, byKey, showToast };
  const latest = useRef(current);
  useLayoutEffect(() => { latest.current = current; });
  useEffect(() => {
    if (selection.size !== requested.size) setSelection(selection);
  }, [selection, requested]);

  const clear = useCallback(() => setSelection(new Map()), []);
  const selectStale = () => setSelection(new Map([...view.stale].map(key => [key, "stale"])));
  const all = selection.size > 0 && selection.size === view.selectable.size;
  const toggleAll = () => all ? clear() : setSelection(new Map([...view.selectable].map(key => [key, "manual"])));
  function toggle(key: string) {
    setSelection(previous => {
      const next = new Map(previous);
      if (next.has(key)) next.delete(key);
      else next.set(key, "manual");
      return next;
    });
  }

  const archive = useCallback((keys: string[], value = true) => {
    capture(keys);
    latest.current.props.onArchiveMany(keys, value);
  }, [capture]);
  const archiveOne = useCallback((key: string) => {
    const item = latest.current.byKey.get(key);
    if (!item || !canArchive(item)) return;
    const container = root.current;
    if (container) {
      const rows = Array.from(container.querySelectorAll<HTMLButtonElement>("button[data-mission-session-row]:not([disabled])"));
      const index = rows.findIndex(button => button.dataset.missionSessionRow === key);
      const rowItem = index >= 0 ? rows[index].closest("li") : null;
      const active = document.activeElement;
      if (rowItem && active instanceof Node && rowItem.contains(active)) {
        (rows[index + 1] ?? rows[index - 1])?.focus({ preventScroll: true });
      }
    }
    archive([key]);
  }, [archive, root]);

  async function apply(action: BatchAction, retry?: ReturnType<typeof snapshot>) {
    if (busy.current) return;
    busy.current = true;
    setPending(action);
    try {
      const initial = latest.current;
      const entries = retry ?? snapshot(initial.selection, initial.byKey);
      const smart = entries.some(entry => entry.source === "stale");
      const counts = smart ? await initial.props.refreshAutomationCounts() : null;
      if (!root.current) return;
      const now = latest.current;
      if (smart && !counts) {
        now.showToast?.({
          tone: "error",
          dedupeKey: "mission-control-batch-check-failed",
          message: t("missionControl.batchCheckFailed"),
          action: { label: t("common.retry"), run: () => { void apply(action, entries); } },
        });
        return;
      }
      const items = batchTargets(entries, action, !!retry, counts, now.selection, now.byKey);
      if (!items.length) return;
      if (action === "archive") {
        archive(items.map(sessionKey));
        clear();
      } else {
        onConfirmDelete(items.map(deleteTarget), clear);
      }
    } finally {
      busy.current = false;
      setPending(null);
    }
  }
  return { selection, all, clear, toggle, toggleAll, selectStale, pending, apply, archive, archiveOne };
}

function useRowNavigation(
  { request, scope, intelligence }: MissionControlViewProps, archived: boolean,
  { root, panel, scrollport, expanded, changeExpansion }: ReturnType<typeof useExpansion>,
  { clear, selection }: ReturnType<typeof useSelection>,
) {
  const [renaming, rename] = useState<string | null>(null);
  const refocus = useRef<string | null>(null);
  const selecting = selection.size > 0;
  const { byKey } = intelligence;
  useEffect(() => {
    rename(null);
    if (scrollport.current) scrollport.current.scrollTop = 0;
  }, [request, scope, archived, scrollport]);

  useLayoutEffect(() => {
    if (renaming !== null || !refocus.current) return;
    const rows = root.current?.querySelectorAll<HTMLButtonElement>("button[data-mission-session-row]");
    Array.from(rows ?? []).find(button => button.dataset.missionSessionRow === refocus.current)?.focus({ preventScroll: true });
    refocus.current = null;
  }, [renaming, root]);

  const closeRename = useCallback((reason: "save" | "cancel" | "outside") => {
    rename(key => {
      if (key && reason !== "outside") refocus.current = key;
      return null;
    });
  }, []);

  useEffect(() => {
    if (renaming !== null) return;
    const handle = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.metaKey || event.ctrlKey || event.altKey || hasAnyOverlayMounted()) return;
      const container = root.current;
      if (!container || container.closest('[inert], [aria-hidden="true"], [hidden]')) return;
      const target = event.target instanceof HTMLElement ? event.target : document.activeElement;
      if (target instanceof HTMLElement && (target.isContentEditable
        || target.closest('input, textarea, select, [contenteditable="true"], [role="textbox"]'))) return;
      const row = target instanceof HTMLButtonElement && container.contains(target) && target.dataset.missionSessionRow
        ? target : null;
      const { key } = event;
      if (key === "Escape" && expanded && !selecting) {
        changeExpansion(false);
        return event.preventDefault();
      }
      if (archived || getComputedStyle(container).visibility === "hidden") return;
      if (key === "Escape") {
        if (selecting) clear();
        else if (row) row.blur();
        else return;
        return event.preventDefault();
      }
      if (!row && target !== document.body && target !== container && target !== panel.current && target !== scrollport.current) return;
      const item = row && byKey.get(row.dataset.missionSessionRow!);
      if (key === "F2" && !selecting && item && item.session.kind !== "channel") {
        rename(sessionKey(item));
        return event.preventDefault();
      }
      const down = key === "j" || key === "ArrowDown";
      const up = key === "k" || key === "ArrowUp";
      if (!up && !down) return;
      const rows = Array.from(container.querySelectorAll<HTMLButtonElement>("button[data-mission-session-row]:not([disabled])"));
      if (!rows.length) return;
      const index = row ? rows.indexOf(row) : -1;
      const next = down ? index + 1 : Math.max(index, 0) - 1;
      rows[(next + rows.length) % rows.length].focus();
      event.preventDefault();
    };
    window.addEventListener("keydown", handle);
    return () => window.removeEventListener("keydown", handle);
  }, [renaming, archived, expanded, selecting, changeExpansion, clear, root, panel, scrollport, byKey]);
  return { renaming, rename, closeRename };
}

type PendingConfirmation =
  | { kind: "delete"; items: SessionDeleteItem[]; onConfirmed?: () => void }
  | { kind: "restoreAll"; keys: string[] };

function useOverview(props: MissionControlViewProps) {
  const { intelligence, scope, loading, onScopeChange } = props;
  const [archived, setArchived] = useState(false);
  const [pendingConfirm, setPendingConfirm] = useState<PendingConfirmation | null>(null);
  const view = useMemo(() => overview(intelligence, scope, archived), [intelligence, scope, archived]);
  const selected = view.tabs.find(project => project.id === view.projectId);
  const frame = useExpansion(props.request);
  const confirmDelete = useCallback((items: SessionDeleteItem[], onConfirmed?: () => void) => {
    if (!items.length) return;
    setPendingConfirm({ kind: "delete", items, onConfirmed });
  }, []);
  const confirmRestoreAll = useCallback((keys: string[]) => {
    if (!keys.length) return;
    setPendingConfirm({ kind: "restoreAll", keys });
  }, []);
  const batch = useSelection(props, view, frame.root, confirmDelete);
  const navigation = useRowNavigation(props, archived, frame, batch);
  const grouping = useGrouping(props);
  const canHover = useMediaQuery("(hover: hover)", true);
  useEffect(() => {
    if (!loading && view.projectId && !selected) onScopeChange("all");
  }, [loading, view.projectId, selected, onScopeChange]);
  const [filter, setFilter] = useState("");
  const search = useSettledSearch(filter);
  return {
    props, view, selected, setArchived, frame, batch, navigation, grouping, canHover,
    filter, setFilter, search, pendingConfirm, setPendingConfirm, confirmDelete, confirmRestoreAll,
  };
}

type Controller = ReturnType<typeof useOverview>;
type Project = EnrichedSession["project"];
const preload = { onMouseEnter: preloadThreadShellOnIntent, onFocus: preloadThreadShellOnIntent };
const rowAction = "icon-action inline-flex h-6 w-6 items-center justify-center rounded-md text-muted-foreground/65 transition-[color,background-color,scale] duration-150 motion-reduce:transition-none hover:bg-foreground/[0.06] hover:text-foreground";
const projectAction = "icon-action inline-flex h-6 w-6 items-center justify-center rounded-md text-muted-foreground/70 transition-[color,background-color,scale] duration-150 motion-reduce:transition-none hover:bg-foreground/[0.05] hover:text-foreground";
const moreAction = "icon-action relative inline-flex h-7 w-7 items-center justify-center rounded-md text-muted-foreground/65 transition-[color,background-color,scale] duration-150 motion-reduce:transition-none hover:bg-foreground/[0.05] hover:text-foreground data-[state=open]:bg-foreground/[0.06] data-[state=open]:text-foreground";

function MoreMenu({ title, variant, children, rename, dissolve }: {
  title?: string;
  variant: "header" | "project" | "row" | "group";
  children: ReactNode;
  rename?: () => void;
  dissolve?: () => void;
}) {
  const { t } = useTranslation();
  const suppressFocus = useRef(false);
  const header = variant === "header";
  const group = variant === "group";
  const trigger = variant === "project" ? projectAction : rowAction;
  return (
    <DropdownMenu modal={false} onOpenChange={open => { if (open) suppressFocus.current = false; }}>
      <DropdownMenuTrigger asChild>
        <button type="button"
          data-testid={header ? "mission-control-more-menu" : undefined}
          aria-label={header ? t("common.moreActions") : t("chat.actions", { title })}
          className={header ? moreAction : cn(trigger, "relative")}
        >
          <MoreHorizontal className={header ? "h-4 w-4" : "h-3.5 w-3.5"} aria-hidden />
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent
        align="end"
        className={group ? "w-56" : variant === "row" ? "w-44" : "w-40"}
        onCloseAutoFocus={event => {
          if (suppressFocus.current) event.preventDefault();
          suppressFocus.current = false;
        }}
      >
        {children}
        {(rename || dissolve) && children && <DropdownMenuSeparator />}
        {rename && (
          <DropdownMenuItem
            data-testid={header ? "mission-control-rename-project-menu" : undefined}
            onSelect={() => {
              suppressFocus.current = true;
              rename();
            }}
          >
            {!group && <Pencil className="h-3.5 w-3.5" aria-hidden />}
            {t("chat.rename")}
          </DropdownMenuItem>
        )}
        {dissolve && <DropdownMenuItem onSelect={dissolve}>{t("workbench.dissolveTab")}</DropdownMenuItem>}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

function ProjectMenu({ model, project }: { model: Controller; project?: Project }) {
  const { t } = useTranslation();
  const staleHintId = useId();
  const { props, view, selected, batch, setArchived } = model;
  const target = project ?? selected;
  const rename = target?.key && !target.isGeneral ? () => props.onRequestRenameProject(target.key!, target.name) : undefined;
  const ToggleIcon = view.archived ? ArrowLeft : Archive;
  const staleHint = t("missionControl.selectStaleHint");
  function toggleArchive() {
    if (!project) return setArchived(value => !value);
    props.onScopeChange({ projectId: project.id });
    setArchived(true);
  }
  return (
    <MoreMenu variant={project ? "project" : "header"} title={project?.name} rename={rename}>
      {!project && !view.archived && view.stale.size > 0 && <>
        <DropdownMenuItem
          data-testid="mission-control-select-stale-menu"
          title={staleHint}
          aria-describedby={staleHintId}
          onSelect={batch.selectStale}
        >
          <ListChecks className="h-3.5 w-3.5" aria-hidden />
          {t("missionControl.selectStale")}
        </DropdownMenuItem>
        <span id={staleHintId} className="sr-only">{staleHint}</span>
      </>}
      <DropdownMenuItem data-testid={project ? undefined : "mission-control-archived-toggle"} onSelect={toggleArchive}>
        <ToggleIcon className="h-3.5 w-3.5" aria-hidden />
        {t(view.archived ? "missionControl.activeSessions" : "chat.groups.archived")}
      </DropdownMenuItem>
    </MoreMenu>
  );
}

function ProjectRail({ model }: { model: Controller }) {
  const { t } = useTranslation();
  const { props: { scope, onScopeChange }, view: { projectId, tabs } } = model;
  const ref = useRef<HTMLDivElement>(null);
  const tabRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const [fade, setFade] = useState<"none" | "left" | "right" | "both">("none");
  const entries = useMemo(() => [null, ...tabs], [tabs]);
  const activeKey = projectId ?? scope;
  const selectedIndex = entries.findIndex(project => (project?.id ?? "all") === activeKey);
  tabRefs.current.length = entries.length;
  const center = useCallback((button: HTMLElement | null) => {
    const rail = ref.current;
    if (!rail || !button || rail.scrollWidth <= rail.clientWidth) return;
    const target = button.offsetLeft + button.offsetWidth / 2 - rail.clientWidth / 2;
    const left = Math.max(0, Math.min(target, rail.scrollWidth - rail.clientWidth));
    rail.scrollTo?.({ left, behavior: "smooth" });
  }, []);

  useEffect(() => {
    const rail = ref.current;
    if (!rail) return;
    const update = () => {
      const left = rail.scrollLeft > 2;
      const right = rail.scrollLeft + rail.clientWidth < rail.scrollWidth - 2;
      setFade(left && right ? "both" : left ? "left" : right ? "right" : "none");
    };
    const wheel = (event: WheelEvent) => {
      if (rail.scrollWidth <= rail.clientWidth || Math.abs(event.deltaY) <= Math.abs(event.deltaX)) return;
      event.preventDefault();
      rail.scrollLeft += event.deltaY;
    };
    update();
    rail.addEventListener("scroll", update, { passive: true });
    rail.addEventListener("wheel", wheel, { passive: false });
    const observer = typeof ResizeObserver !== "undefined" ? new ResizeObserver(update) : null;
    observer?.observe(rail);
    return () => {
      rail.removeEventListener("scroll", update);
      rail.removeEventListener("wheel", wheel);
      observer?.disconnect();
    };
  }, [tabs.length]);

  useEffect(() => {
    center(ref.current?.querySelector<HTMLElement>('[role="tab"][aria-selected="true"]') ?? null);
  }, [scope, center]);

  return (
    <div ref={ref} role="tablist" aria-label={t("chat.groups.projects")}
      className={cn(
        "zen-no-scrollbar relative flex min-w-0 flex-1 items-center gap-4 overflow-x-auto text-[13.5px] leading-5 sm:gap-5",
        fade === "right" && "zen-scroll-fade-right pr-6",
        fade === "left" && "zen-scroll-fade-left",
        fade === "both" && "zen-scroll-fade-both pr-6",
      )}
    >
      {entries.map((project, index) => {
        const key = project?.id ?? "all";
        const selected = index === selectedIndex;
        const button = (
          <button
            key={key}
            ref={node => { tabRefs.current[index] = node; }}
            type="button"
            role="tab"
            aria-selected={selected}
            tabIndex={selected || (selectedIndex < 0 && index === 0) ? 0 : -1}
            onClick={event => {
              onScopeChange(project ? { projectId: key } : "all");
              center(event.currentTarget);
            }}
            onKeyDown={event => {
              if (event.ctrlKey || event.metaKey || event.altKey) return;
              const next = moveOption(event, index, entries.length, "tabs");
              if (next === undefined) return;
              const target = entries[next];
              onScopeChange(target ? { projectId: target.id } : "all");
              const node = tabRefs.current[next] ?? null;
              node?.focus();
              center(node);
            }}
            className={cn(
              "relative inline-flex shrink-0 items-center pb-2.5 transition-colors sm:pb-3",
              selected ? "font-medium text-foreground" : "text-muted-foreground/65 hover:text-foreground",
            )}
          >
            <span className="max-w-[9.5rem] truncate">{project?.name ?? t("common.all")}</span>
            {selected && <SegmentedHighlight layoutId="mission-project-tab" className="absolute inset-x-0 bottom-0 h-[1.5px] rounded-full bg-foreground" />}
          </button>
        );
        return project?.path && !project.isGeneral
          ? <HoverHint key={key} content={project.path} side="top" align="start">{button}</HoverHint>
          : button;
      })}
    </div>
  );
}

function OverviewHeader({ model }: { model: Controller }) {
  const { t } = useTranslation();
  const { props, view, frame: { expanded, changeExpansion } } = model;
  const compact = !view.archived && view.projectId !== null && !view.groups.length;
  const expandLabel = t(expanded ? "chat.activePanel.collapseGroup" : "chat.activePanel.expandGroup", { title: t("chat.groups.all") });
  const ExpandIcon = expanded ? Minimize2 : Maximize2;
  return (
    <header className={cn(
      "flex shrink-0 items-end justify-between gap-2 border-b border-foreground/[0.08] bg-transparent pt-1 dark:border-white/[0.08]",
      compact ? "mb-2.5 sm:mb-3" : "mb-5 sm:mb-6",
    )}>
      <ProjectRail model={model} />
      <div className="flex shrink-0 items-center gap-1 pb-2">
        {props.request && (
          <HoverHint content={expandLabel}>
            <button type="button" aria-label={expandLabel} aria-expanded={expanded}
              onClick={() => changeExpansion(!expanded)}
              className="icon-action relative inline-flex h-7 w-7 items-center justify-center rounded-md bg-transparent text-muted-foreground/65 [@media(hover:hover)]:hover:bg-foreground/[0.05] [@media(hover:hover)]:hover:text-foreground active:bg-[var(--control-active-fill)]"
            >
              <BlurMorph contentKey={Number(expanded)} variant="icon">
                <ExpandIcon className="h-4 w-4" />
              </BlurMorph>
            </button>
          </HoverHint>
        )}
        <ProjectMenu model={model} />
      </div>
    </header>
  );
}

function groupItems(model: Controller, keys: string[], batch = false) {
  if (!model.props.onAttachPanesToTab) return null;
  const groups = batch ? groupOptions(model.view, keys) : model.view.joinable;
  if (!groups.length) return null;
  return groups.map(group => (
    <DropdownMenuItem key={group.tabKey} onSelect={() => {
      model.grouping.group(keys, group.tabKey);
      if (batch) model.batch.clear();
    }}>
      <span className="min-w-0 flex-1 truncate">{group.title}</span>
    </DropdownMenuItem>
  ));
}

function BatchBar({ model }: { model: Controller }) {
  const { t } = useTranslation();
  const staleHintId = useId();
  const staleHint = t("missionControl.selectStaleHint");
  const { props, view, batch, grouping, frame: { motionAllowed } } = model;
  const keys = [...batch.selection.keys()];
  const items = keys.map(key => props.intelligence.byKey.get(key));
  const native = !items.some(item => item?.session.kind === "channel");
  const join = native && groupItems(model, keys, true);
  const canGroup = native && props.onCreateGroup && keys.length >= 2 && keys.length <= MAX_WORKBENCH_PANES;
  function actionButton(action: BatchAction, Icon: IconComponent) {
    const archive = action === "archive";
    const busy = batch.pending === action;
    return (
      <button type="button" aria-busy={busy}
        disabled={!!batch.pending || (archive && !items.some(item => item && canArchive(item)))}
        onClick={() => void batch.apply(action)}
        className={cn(
          "icon-action inline-flex size-10 shrink-0 items-center justify-center gap-1.5 rounded-full font-medium transition-[color,background-color,scale] duration-150 motion-reduce:transition-none disabled:pointer-events-none disabled:opacity-35 sm:h-8 sm:w-auto sm:ps-2.5 sm:pe-3.5",
          archive ? "text-foreground hover:bg-foreground/[0.06]" : "text-destructive hover:bg-destructive/10",
        )}
      >
        {busy ? <LoadingRing className="size-4 sm:size-3.5" /> : <Icon className="size-4 sm:size-3.5" aria-hidden />}
        <span className="sr-only sm:not-sr-only">{t(archive ? "chat.archive" : "chat.delete")}</span>
      </button>
    );
  }
  return (
    <div className="pointer-events-none fixed inset-x-0 bottom-6 z-30 flex justify-center px-4">
      <m.div
        data-testid="mission-control-batch-bar"
        layout={motionAllowed}
        initial={motionAllowed ? { opacity: 0, y: 14, scale: 0.96, filter: "blur(4px)" } : false}
        animate={{ opacity: 1, y: 0, scale: 1, filter: "blur(0px)" }}
        transition={MOTION_SPRINGS.smooth}
        className="pointer-events-auto inline-flex max-w-full items-center gap-1 rounded-full bg-background/95 p-1.5 ps-4 text-caption shadow-[0_12px_36px_-8px_rgba(15,23,42,0.18),0_0_0_1px_rgba(15,23,42,0.06)] backdrop-blur-xl dark:bg-popover/95 dark:shadow-[0_12px_36px_-8px_rgba(0,0,0,0.6),0_0_0_1px_rgba(255,255,255,0.08)]"
      >
        <RollingNumber value={t("chat.selectedCount", { count: keys.length })} numericValue={keys.length}
          className="sr-only shrink-0 font-medium text-foreground sm:not-sr-only" />
        <span aria-hidden className="min-w-5 text-center text-sm font-medium tabular-nums sm:hidden">{keys.length}</span>
        <button type="button" onClick={batch.toggleAll}
          className={cn(
            "icon-action inline-flex size-10 shrink-0 items-center justify-center rounded-full text-muted-foreground transition-colors media-hover:hover:bg-foreground/[0.06] media-hover:hover:text-foreground sm:h-8 sm:w-auto sm:px-3",
            batch.all && "max-sm:text-foreground",
          )}
        >
          <ListChecks className="size-4 sm:hidden" aria-hidden />
          <span className="sr-only sm:not-sr-only">{t(batch.all ? "common.clear" : "common.selectAll")}</span>
        </button>
        {view.stale.size > 0 && <>
          <HoverHint content={staleHint} side="top">
            <button type="button" data-testid="mission-control-select-stale"
              aria-describedby={staleHintId}
              onClick={batch.selectStale}
              className="hidden h-8 shrink-0 rounded-full px-3 text-muted-foreground transition-colors hover:bg-foreground/[0.06] hover:text-foreground sm:inline-flex sm:items-center"
            >
              {t("missionControl.stale")}
            </button>
          </HoverHint>
          <span id={staleHintId} className="sr-only">{staleHint}</span>
        </>}
        {canGroup && (
          <button type="button" onClick={() => {
            grouping.group(keys);
            batch.clear();
          }} className="icon-action hidden h-8 shrink-0 items-center gap-1.5 rounded-full ps-2.5 pe-3.5 font-medium text-foreground transition-[color,background-color,scale] duration-150 motion-reduce:transition-none hover:bg-foreground/[0.06] md:inline-flex">
            <PanelsTopLeft className="h-3.5 w-3.5" aria-hidden />
            <span>{t("workbench.createGroup")}</span>
          </button>
        )}
        {join && (
          <DropdownMenu modal={false}>
            <DropdownMenuTrigger asChild>
              <button type="button" className="hidden h-8 shrink-0 items-center gap-1.5 rounded-full ps-2.5 pe-3.5 font-medium text-foreground transition-colors hover:bg-foreground/[0.06] md:inline-flex">
                <Columns2 className="h-3.5 w-3.5" aria-hidden />
                <span>{t("missionControl.addToGroup")}</span>
              </button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="center" side="top" className="w-48">{join}</DropdownMenuContent>
          </DropdownMenu>
        )}
        {actionButton("archive", Archive)}
        {native && actionButton("delete", Trash2)}
        <button type="button" aria-label={t("common.clearSelection")} onClick={batch.clear}
          className="icon-action inline-flex size-10 shrink-0 items-center justify-center rounded-full text-muted-foreground transition-[color,background-color,scale] duration-150 motion-reduce:transition-none hover:bg-foreground/[0.06] hover:text-foreground sm:size-8"
        >
          <X className="size-4 sm:size-3.5" aria-hidden />
        </button>
      </m.div>
    </div>
  );
}

function GroupRow({ group, model }: { group: DecoupledWorkbenchGroup; model: Controller }) {
  const { t } = useTranslation();
  const { tabKey, title, panes } = group;
  const { onSelectWorkbenchGroup, onDetachPaneFromTab, onRequestRenameTab, onDissolveTab } = model.props;
  const created = model.grouping.created.has(tabKey);
  const updated = model.grouping.updated === tabKey;
  return (
    <li>
      <div className={cn(
        "group -mx-3 flex h-11 items-center justify-between gap-4 rounded-xl px-3 transition-colors duration-150 hover:bg-foreground/[0.032] dark:hover:bg-white/[0.035]",
        created && "zen-group-enter",
        !created && updated && "zen-group-receive",
      )}>
        <button type="button" onClick={() => onSelectWorkbenchGroup(tabKey)}
          className="flex min-w-0 flex-1 items-center gap-3 text-left focus-visible:outline-none">
          <span className={cn(
            "inline-flex h-4 w-4 shrink-0 items-center justify-center text-muted-foreground/60 transition-colors group-hover:text-foreground/80",
            (created || updated) && "zen-done-pop text-foreground/85",
          )}>
            <Columns2 className="h-3.5 w-3.5" aria-hidden />
          </span>
          <span className="min-w-0 truncate text-[14px] leading-[1.3] text-foreground/90 transition-colors group-hover:text-foreground">{title}</span>
        </button>
        <div className="relative flex h-7 shrink-0 items-center gap-1">
          <span className="text-[12px] tabular-nums text-muted-foreground/50 transition-opacity duration-150 media-hover:group-hover:opacity-0 media-hover:group-focus-within:opacity-0 media-hover:group-has-[[data-state=open]]:opacity-0">
            <span key={panes.length} className={cn(updated && "zen-count-bump text-foreground/80")}>
              {t("workbench.paneCount", { count: panes.length })}
            </span>
          </span>
          {(onDetachPaneFromTab || onRequestRenameTab || onDissolveTab) && (
            <div className="flex items-center transition-opacity duration-150 media-hover:pointer-events-none media-hover:absolute media-hover:right-0 media-hover:opacity-0 media-hover:group-hover:pointer-events-auto media-hover:group-hover:opacity-100 media-hover:group-focus-within:pointer-events-auto media-hover:group-focus-within:opacity-100 media-hover:group-has-[[data-state=open]]:pointer-events-auto media-hover:group-has-[[data-state=open]]:opacity-100">
              <MoreMenu variant="group" title={title}
                rename={onRequestRenameTab && (() => onRequestRenameTab(tabKey, title))}
                dissolve={onDissolveTab && (() => onDissolveTab(tabKey))}
              >
                {onDetachPaneFromTab && panes.length > 0 && panes.map(pane => (
                  <DropdownMenuItem key={sessionKey(pane)} className="justify-between gap-2"
                    onSelect={() => onDetachPaneFromTab(tabKey, sessionKey(pane))}>
                    <span className="min-w-0 flex-1 truncate">{pane.title}</span>
                    <span className="shrink-0 text-[11px] text-muted-foreground">{t("workbench.detachPane")}</span>
                  </DropdownMenuItem>
                ))}
              </MoreMenu>
            </div>
          )}
        </div>
      </div>
    </li>
  );
}

function Section({ title, project, actions, children, groups }: {
  title: string;
  project?: Project;
  actions?: ReactNode;
  children: ReactNode;
  groups?: boolean;
}) {
  const heading = <h2 className="truncate text-[12px] font-medium tracking-[0.02em] text-muted-foreground/80">{title}</h2>;
  return (
    <section aria-label={title} className={groups ? "hidden space-y-1 md:block" : project ? "group/section space-y-1" : "space-y-1"}>
      {(!project || actions) && (
        <div className="mb-0.5 flex items-center justify-between gap-2 border-b border-foreground/[0.08] pb-1.5 dark:border-white/[0.08]">
          {project ? (
            <div className="flex min-w-0 items-center gap-2">
              <HoverHint enabled={Boolean(!project.isGeneral && project.path)} content={project.path ?? ""} side="top" align="start">
                {heading}
              </HoverHint>
            </div>
          ) : heading}
          {actions}
        </div>
      )}
      {children}
    </section>
  );
}

function ProjectSection({ model, project, items }: Overview["projects"][number] & { model: Controller }) {
  const { t } = useTranslation();
  const { props, view } = model;
  const [limit, setLimit] = useState(40);
  const { path, id, name } = project;
  const actions = view.projectId === null && (
    <div className="flex shrink-0 items-center gap-1 opacity-55 transition-opacity duration-150 media-hover:opacity-0 media-hover:group-hover/section:opacity-100 media-hover:focus-within:opacity-100 media-hover:has-[[data-state=open]]:opacity-100">
      {!isChannelWorkspace(id) && (
        <button type="button" className={projectAction} aria-label={t("chat.newInProject", { project: name })}
          onClick={() => !project.isGeneral && path ? props.onNewChatInProject(path, name) : props.onNewChat()}>
          <ComposeIcon className="h-3.5 w-3.5" aria-hidden />
        </button>
      )}
      <ProjectMenu model={model} project={project} />
    </div>
  );
  return (
    <Section title={name} project={project} actions={actions}>
      <SessionRows model={model} items={items.slice(0, limit)} />
      {items.length > limit && (
        <div className="pt-1">
          <button type="button" onClick={() => setLimit(value => value + 40)}
            className="inline-flex h-8 items-center rounded-lg px-2 text-[12px] text-muted-foreground/75 transition-colors hover:bg-foreground/[0.04] hover:text-foreground">
            {t("chat.showMore", { count: Math.min(40, items.length - limit) })}
          </button>
        </div>
      )}
    </Section>
  );
}

function QuickAction({ icon: Icon, hint, label, run }: { icon: IconComponent; hint: string; label?: string; run: () => void }) {
  return (
    <HoverHint content={hint} side="top">
      <button type="button" aria-label={label ?? hint} onClick={run} className={rowAction}>
        <Icon className="h-3.5 w-3.5" aria-hidden />
      </button>
    </HoverHint>
  );
}

type RowProps = { item: EnrichedSession; model: Controller };

function RowActions({ item, model }: RowProps) {
  const { t } = useTranslation();
  const { batch, props, navigation, grouping, canHover } = model;
  const { title, session: { key, kind }, workbenchTabKey: tab } = item;
  const native = kind !== "channel";
  const pinLabel = t(item.pinned ? "chat.unpin" : "chat.pin");
  const pin = () => props.onTogglePin(key);
  const archive = canArchive(item) && (() => batch.archiveOne(key));
  const detach = tab && props.onDetachPaneFromTab && (() => props.onDetachPaneFromTab?.(tab, key));
  const join = native && !tab && groupItems(model, [key]);
  const split = native && !tab && props.onCreateTab && (
    <DropdownMenuItem onSelect={() => grouping.group([key])}>
      {t("workbench.openInSplit", { defaultValue: "Open in split" })}
    </DropdownMenuItem>
  );
  return (
    <>
      {canHover && <>
        {archive && <QuickAction icon={Archive} run={archive} hint={t("chat.archive")} label={t("missionControl.archiveNamed", { title })} />}
        <QuickAction icon={item.pinned ? PinOff : Pin} run={pin} hint={pinLabel} />
        {detach && <QuickAction icon={Ungroup} run={detach} hint={t("missionControl.removeFromGroup")} label={t("missionControl.removeFromGroupNamed", { title })} />}
        {split && (
          <DropdownMenu modal={false}>
            <HoverHint content={t("missionControl.group")} side="top">
              <DropdownMenuTrigger asChild>
                <button type="button" className={cn(rowAction, "relative")} aria-label={t("missionControl.groupNamed", { title })}>
                  <PanelsTopLeft className="h-3.5 w-3.5" aria-hidden />
                </button>
              </DropdownMenuTrigger>
            </HoverHint>
            <DropdownMenuContent align="end" className="w-48">
              {split}
              {join && <DropdownMenuSeparator />}
              {join}
            </DropdownMenuContent>
          </DropdownMenu>
        )}
      </>}
      <MoreMenu variant="row" title={title}>
        <DropdownMenuItem onSelect={() => batch.toggle(key)}>
          {t(batch.selection.has(key) ? "missionControl.deselect" : "missionControl.select")}
        </DropdownMenuItem>
        {native && <DropdownMenuItem onSelect={() => navigation.rename(key)}>{t("chat.rename")}</DropdownMenuItem>}
        <DropdownMenuItem onSelect={pin}>{pinLabel}</DropdownMenuItem>
        {detach && <DropdownMenuItem onSelect={detach}>{t("missionControl.removeFromGroup")}</DropdownMenuItem>}
        {split}
        {join && (
          <DropdownMenuSub>
            <DropdownMenuSubTrigger>{t("missionControl.addToGroup")}</DropdownMenuSubTrigger>
            <DropdownMenuSubContent className="w-48">{join}</DropdownMenuSubContent>
          </DropdownMenuSub>
        )}
        {archive && <DropdownMenuItem onSelect={archive}>{t("chat.archive")}</DropdownMenuItem>}
        {native && <>
          <DropdownMenuSeparator />
          <DropdownMenuItem tone="destructive" onSelect={() => model.confirmDelete([deleteTarget(item)])}>
            {t("chat.delete")}
          </DropdownMenuItem>
        </>}
      </MoreMenu>
    </>
  );
}

function RowEnd({ item, model }: RowProps) {
  const { t, i18n } = useTranslation();
  const archived = model.view.archived;
  const age = <SessionAge updatedMs={item.updatedMs} locale={i18n.resolvedLanguage} />;
  return (
    <div className={cn("flex shrink-0 items-center gap-1 media-hover:grid media-hover:justify-items-end", !archived && "h-7")}>
      <span className={cn(
        "text-[12px] tabular-nums transition-opacity duration-150 media-hover:pointer-events-none media-hover:col-start-1 media-hover:row-start-1 media-hover:group-hover:opacity-0 media-hover:group-focus-within:opacity-0",
        archived ? "text-muted-foreground/55" : "text-muted-foreground/50 media-hover:group-has-[[data-state=open]]:opacity-0",
      )}>
        {!archived && item.attention === "running" ? (
          <RunningSessionElapsed startedAtSec={item.session.runStartedAt} />
        ) : !archived && item.attention === "recovery" ? (
          <span className="inline-flex items-center gap-1.5 text-amber-600/90 dark:text-amber-400/90">
            <span className="font-medium">{t("chat.activity.waiting")}</span>
            {item.updatedMs ? age : null}
          </span>
        ) : age}
      </span>
      <div className={cn(
        "flex items-center gap-0.5 transition-opacity duration-150 media-hover:pointer-events-none media-hover:col-start-1 media-hover:row-start-1 media-hover:opacity-0 media-hover:group-hover:pointer-events-auto media-hover:group-hover:opacity-100 media-hover:group-focus-within:pointer-events-auto media-hover:group-focus-within:opacity-100",
        !archived && "media-hover:group-has-[[data-state=open]]:pointer-events-auto media-hover:group-has-[[data-state=open]]:opacity-100",
      )}>
        {archived ? <>
          <button type="button" aria-label={t("missionControl.restoreNamed", { title: item.title })}
            onClick={() => model.batch.archive([sessionKey(item)], false)}
            className="icon-action inline-flex h-7 items-center gap-1 rounded-lg px-1.5 text-[12px] text-muted-foreground transition-[color,background-color,scale] duration-150 motion-reduce:transition-none hover:bg-foreground/[0.05] hover:text-foreground media-hover:px-2">
            <ArchiveRestore className="h-3.5 w-3.5" aria-hidden />
            <span className="hidden media-hover:inline">{t("chat.unarchive")}</span>
          </button>
          {item.session.kind !== "channel" && (
            <button type="button" aria-label={t("chat.delete")}
              onClick={() => model.confirmDelete([deleteTarget(item)])}
              className="icon-action inline-flex h-7 w-7 items-center justify-center rounded-lg text-muted-foreground transition-[color,background-color,scale] duration-150 motion-reduce:transition-none hover:bg-destructive/10 hover:text-destructive">
              <Trash2 className="h-3.5 w-3.5" aria-hidden />
            </button>
          )}
        </> : <RowActions item={item} model={model} />}
      </div>
    </div>
  );
}

function RowSelection({ item, model }: RowProps) {
  const { t } = useTranslation();
  const { batch, canHover } = model;
  const selected = batch.selection.has(sessionKey(item));
  const showStatus = !batch.selection.size && (isLive(item) || item.attention === "updated");
  return (
    <div className="relative flex h-4 w-4 shrink-0 items-center justify-center">
      {showStatus && (
        <span className="pointer-events-none absolute inset-0 inline-flex items-center justify-center transition-[opacity,transform] duration-150 motion-reduce:transition-none group-hover:opacity-0 motion-safe:group-hover:scale-75 group-focus-within:opacity-0 group-focus-within:transition-none">
          <SessionStatusDot state={item.attention} size="md" />
        </span>
      )}
      <div className={cn("flex items-center justify-center", showStatus && (canHover
        ? "pointer-events-none opacity-0 transition-[opacity,transform] duration-150 motion-reduce:transition-none motion-safe:scale-90 group-hover:pointer-events-auto group-hover:opacity-100 motion-safe:group-hover:scale-100 group-focus-within:pointer-events-auto group-focus-within:opacity-100 motion-safe:group-focus-within:scale-100 group-focus-within:transition-none"
        : "opacity-0 focus-within:opacity-100"))}>
        <button type="button" onClick={() => batch.toggle(sessionKey(item))}
          aria-pressed={selected} aria-label={t("missionControl.selectNamed", { title: item.title })}
          className="group/check relative inline-flex h-4 w-4 shrink-0 items-center justify-center before:absolute before:-inset-2 before:content-[''] focus-visible:outline-none">
          <span aria-hidden className={cn(
            "inline-flex size-3.5 items-center justify-center rounded-full border transition-[background-color,border-color,color,transform] duration-150 motion-safe:group-active/check:scale-90 motion-reduce:transition-none group-focus-visible/check:ring-2 group-focus-visible/check:ring-foreground/30 group-focus-visible/check:ring-offset-1",
            selected ? "border-foreground bg-foreground text-background"
              : "border-foreground/25 bg-transparent text-transparent group-hover/check:border-foreground/55 group-hover/check:bg-foreground/[0.04] group-hover/check:text-foreground/65 dark:border-white/25 dark:group-hover/check:border-white/55",
          )}>
            <Check className={cn(
              "size-3 transition-transform duration-150 motion-reduce:transition-none",
              selected ? "scale-100 zen-done-pop" : "motion-safe:scale-75 motion-safe:group-hover/check:scale-100",
            )} />
          </span>
        </button>
      </div>
    </div>
  );
}

function SessionRows({ model, items, showProject }: { model: Controller; items: EnrichedSession[]; showProject?: boolean }) {
  const { batch, props, navigation, grouping } = model;
  const selecting = batch.selection.size > 0;
  return (
    <ul>
      {items.map(item => {
        const key = sessionKey(item);
        const grouped = grouping.grouped.has(key);
        const renaming = item.session.kind !== "channel" && navigation.renaming === key;
        return (
          <li key={key} data-archive-row={key}>
            <div className={cn(
              "group relative -mx-3 flex h-11 items-center gap-3 rounded-xl px-3 transition-colors duration-150 hover:bg-foreground/[0.032] dark:hover:bg-white/[0.035]",
              batch.selection.has(key) && "bg-foreground/[0.038]",
              grouped && "zen-row-grouped",
            )}>
              <RowSelection item={item} model={model} />
              <div className="flex h-full min-w-0 flex-1 items-center">
                {renaming ? (
                  <SidebarTopicRename title={item.title} onSave={title => props.onRequestRename(key, title)} onClose={navigation.closeRename} />
                ) : (
                  <button type="button" data-mission-session-row={key} {...(!selecting && preload)}
                    onClick={event => {
                      if (selecting || event.metaKey || event.ctrlKey) {
                        event.preventDefault();
                        batch.toggle(key);
                      } else props.onSelectSession(key);
                    }}
                    className="flex h-full w-full min-w-0 items-center gap-2 rounded text-left focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-foreground/30">
                    <span className="min-w-0 truncate text-[14px] font-normal leading-[1.3] text-foreground/90 group-hover:text-foreground">{item.title}</span>
                    {showProject && <span className="max-w-[min(8rem,35%)] shrink-0 truncate text-[12px] text-muted-foreground/55">{item.project.name}</span>}
                    {item.pinned && <SubtlePinMark />}
                    <AutomationProtectedBadge count={item.automationCount} compact />
                    <SplitGroupBadge title={item.workbenchTabTitle} className={cn(grouped && "zen-done-pop text-foreground/80")} />
                  </button>
                )}
              </div>
              {!renaming && <RowEnd model={model} item={item} />}
            </div>
          </li>
        );
      })}
    </ul>
  );
}

function TemporarySection({ temporarySessions, activeKey, onSelectSession, onCloseTemporaryChat }: MissionControlViewProps) {
  const { t } = useTranslation();
  return (
    <section aria-label={t("temporaryChat.sectionTitle")} className="space-y-2">
      <div className="flex items-center gap-2 text-[12px] text-muted-foreground/75">
        <span className="font-medium text-foreground/80">{t("temporaryChat.sectionTitle")}</span>
      </div>
      <div className="divide-y divide-border/30 border-t border-border/35 dark:divide-white/[0.05] dark:border-white/[0.06]">
        {temporarySessions?.map(({ key, title, preview }) => {
          const label = title?.trim() || deriveTitle(preview, t("temporaryChat.title"));
          const active = key === activeKey;
          return (
            <div key={key} className={cn("group/row flex items-center gap-2.5 py-2.5 transition-colors", active && "text-foreground")}>
              <button type="button" data-mission-session-row={key} {...preload} onClick={() => onSelectSession(key)}
                className="flex min-w-0 flex-1 items-center gap-2.5 text-left">
                <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-amber-500/75" aria-hidden />
                <span className={cn("truncate text-[13.5px]", active ? "font-medium text-foreground" : "text-foreground/85 group-hover/row:text-foreground")}>
                  {label}
                </span>
              </button>
              {onCloseTemporaryChat && (
                <button type="button" aria-label={t("temporaryChat.closeAction", { title: label })} onClick={() => onCloseTemporaryChat(key)}
                  className="icon-action inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-md text-muted-foreground/60 transition-[color,background-color,scale] duration-150 motion-reduce:transition-none hover:bg-foreground/[0.06] hover:text-foreground">
                  <X className="h-3.5 w-3.5" aria-hidden />
                </button>
              )}
            </div>
          );
        })}
      </div>
    </section>
  );
}

function OpenTopics({ model }: { model: Controller }) {
  const { t } = useTranslation();
  const { props, view, batch } = model;
  const temporary = props.scope === "all" && !!props.temporarySessions?.length;
  const empty = !view.projects.length && !view.live.length && !temporary && !view.groups.length;
  return (
    <div className={cn("zen-tab-enter flex flex-col gap-7 sm:gap-8", batch.selection.size > 0 && "pb-16")}>
      {view.live.length > 0 && (
        <Section title={t("missionControl.liveSessions")}>
          <SessionRows model={model} items={view.live} showProject />
        </Section>
      )}
      {view.groups.length > 0 && (
        <Section title={t("missionControl.groups")} groups>
          <ul>{view.groups.map(group => <GroupRow key={group.tabKey} group={group} model={model} />)}</ul>
        </Section>
      )}
      {temporary && <TemporarySection {...props} />}
      {empty && props.loading ? (
        <SkeletonStatus label={t("chat.loading")} className="w-full">
          <OverviewRowsSkeleton />
        </SkeletonStatus>
      ) : empty ? (
        <div className="flex flex-col items-center justify-center gap-3 py-10 text-center">
          <p className="text-[14px] text-muted-foreground/80">{t("missionControl.noActiveSessions")}</p>
          {isChannelWorkspace(view.projectId) && (
            <p className="max-w-xs text-[12.5px] text-muted-foreground/65">{t("missionControl.channelEmptyHint")}</p>
          )}
        </div>
      ) : (
        <div className={view.projectId !== null ? "space-y-1" : "space-y-8"}>
          {view.projects.map(group => <ProjectSection key={group.project.id} model={model} {...group} />)}
        </div>
      )}
    </div>
  );
}

function ArchivedTopics({ model }: { model: Controller }) {
  const { t } = useTranslation();
  const input = useRef<HTMLInputElement>(null);
  const { filter, setFilter, search: { query, pending, inputProps }, view: { history } } = model;
  const filtered = useMemo(() => {
    const needle = query.trim().toLowerCase();
    return !needle ? history : history.filter(item => [item.title, item.project.name, item.session.handle?.name]
      .some(value => value?.toLowerCase().includes(needle)));
  }, [history, query]);
  function clear() {
    setFilter("");
    input.current?.focus();
  }
  return (
    <section className="zen-tab-enter space-y-5">
      <div className="flex items-center justify-between gap-3">
        <div className="flex min-w-0 flex-1 items-center gap-2.5">
          <button type="button" onClick={() => model.setArchived(false)}
            className="inline-flex h-8 shrink-0 items-center gap-1 rounded-lg px-2 text-[12.5px] text-muted-foreground transition-colors hover:bg-foreground/[0.05] hover:text-foreground">
            <ArrowLeft className="h-3.5 w-3.5" aria-hidden />
            <span>{t("common.back")}</span>
          </button>
          <div className="flex min-w-0 max-w-xs flex-1 items-center">
            <IconSearchField inputRef={input} value={filter} {...inputProps} placeholder={t("missionControl.filterArchived")}
              onChange={event => setFilter(event.target.value)}
              onClear={clear} clearLabel={t("common.clearFilter")}
              onKeyDown={event => {
                if (!event.nativeEvent.isComposing && event.key === "Escape" && filter) {
                  event.preventDefault();
                  clear();
                }
              }} className="h-8 rounded-lg text-ui-label" />
            <SearchSummary query={query} pending={pending} count={filtered.length} />
          </div>
        </div>
        {filtered.length > 0 && (
          <button type="button" disabled={pending} onClick={() => model.confirmRestoreAll(filtered.map(sessionKey))}
            className="icon-action inline-flex shrink-0 items-center gap-1.5 rounded-md px-2 py-1 text-[12px] text-muted-foreground/70 transition-[color,background-color,scale] duration-150 motion-reduce:transition-none hover:bg-foreground/[0.04] hover:text-foreground">
            <ArchiveRestore className="h-3.5 w-3.5" aria-hidden />
            <span>{t("missionControl.restoreAll")}</span>
          </button>
        )}
      </div>
      {!filtered.length ? (
        <div className="py-10 text-center text-[13.5px] text-muted-foreground/70">
          {t(query.trim() ? "common.noMatches" : "missionControl.noArchivedSessions")}
        </div>
      ) : (
        <ul className="space-y-0.5">
          {filtered.map(item => (
            <li key={sessionKey(item)} data-archive-row={sessionKey(item)}
              className="group -mx-3 flex items-center gap-3 rounded-xl px-3 py-2.5 transition-colors hover:bg-foreground/[0.032] dark:hover:bg-white/[0.035]">
              <button type="button" {...preload} onClick={() => model.props.onSelectSession(sessionKey(item))}
                className="flex min-w-0 flex-1 items-baseline gap-2.5 text-left">
                <span className="min-w-0 flex-1 truncate text-[13.5px] text-foreground/75 transition-colors group-hover:text-foreground">
                  <SearchMark text={item.title} query={query} />
                </span>
                <span className="max-w-[50%] shrink-0 truncate text-[12px] text-muted-foreground/50">
                  <SearchMark text={item.project.name} query={query} />
                </span>
                {!!item.automationCount && (
                  <span className="inline-flex shrink-0 self-center">
                    <AutomationProtectedBadge count={item.automationCount} />
                  </span>
                )}
              </button>
              <RowEnd model={model} item={item} />
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

function ConfirmationDialog({ model }: { model: Controller }) {
  const { t } = useTranslation();
  const { pendingConfirm, setPendingConfirm, props, batch } = model;
  const isDelete = pendingConfirm?.kind === "delete";
  const count = pendingConfirm
    ? (pendingConfirm.kind === "delete" ? pendingConfirm.items.length : pendingConfirm.keys.length)
    : 0;
  const singleTitle = pendingConfirm?.kind === "delete" && pendingConfirm.items.length === 1
    ? pendingConfirm.items[0].label
    : "";
  const title = !pendingConfirm ? "" : isDelete
    ? count === 1
      ? t("missionControl.deleteConfirmTitleSingle")
      : t("missionControl.deleteConfirmTitleMany", { count })
    : count === 1
      ? t("missionControl.restoreAllConfirmTitleSingle")
      : t("missionControl.restoreAllConfirmTitleMany", { count });
  const description = !pendingConfirm ? "" : isDelete
    ? count === 1
      ? t("missionControl.deleteConfirmDescriptionSingle", { title: singleTitle })
      : t("missionControl.deleteConfirmDescriptionMany", { count })
    : count === 1
      ? t("missionControl.restoreAllConfirmDescriptionSingle")
      : t("missionControl.restoreAllConfirmDescriptionMany", { count });
  return (
    <AlertDialog open={pendingConfirm !== null} onOpenChange={open => { if (!open) setPendingConfirm(null); }}>
      <AlertDialogContent className={compactAlert.content}>
        <AlertDialogHeader className={compactAlert.header}>
          <AlertDialogTitle className={compactAlert.title}>{title}</AlertDialogTitle>
          <AlertDialogDescription className="text-ui">{description}</AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter className={compactAlert.footer}>
          <AlertDialogCancel className={compactAlert.cancel}>{t("common.cancel")}</AlertDialogCancel>
          <AlertDialogAction
            className={isDelete ? compactAlert.destructive : undefined}
            onClick={() => {
              if (!pendingConfirm) return;
              const current = pendingConfirm;
              setPendingConfirm(null);
              if (current.kind === "delete") {
                props.onRequestDeleteMany(current.items);
                current.onConfirmed?.();
              } else {
                batch.archive(current.keys, false);
              }
            }}
          >
            {isDelete ? t("chat.delete") : t("missionControl.restoreAll")}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}

export function MissionControlView(props: MissionControlViewProps) {
  const model = useOverview(props);
  const { root, panel, expanded, scrollport } = model.frame;
  return (
    <div ref={root} data-testid="mission-control-view" data-expanded-topics={expanded || undefined}
      className={cn("mx-auto w-full max-w-[58rem]", props.request ? "relative flex h-full flex-col justify-end sm:justify-start" : "mt-2")}
    >
      <div ref={panel} data-testid="mission-control-glass-panel"
        className={cn(
          "thread-composer-surface liquid-glass-surface relative flex w-full flex-col overflow-clip rounded-prominent px-6 pb-6 pt-4 sm:px-7 sm:pb-7 sm:pt-5",
          expanded ? "h-full" : "min-h-0 max-h-full",
        )}
      >
        <OverviewHeader model={model} />
        <div ref={scrollport} data-testid="mission-control-scrollport"
          className="relative -mx-6 min-h-0 flex-1 overflow-y-auto overscroll-y-contain px-6 sm:-mx-7 sm:px-7">
          <Scrollbar />
          {model.view.archived ? <ArchivedTopics model={model} /> : <OpenTopics model={model} />}
        </div>
      </div>
      {model.batch.selection.size > 0 && <BatchBar model={model} />}
      <ConfirmationDialog model={model} />
    </div>
  );
}
