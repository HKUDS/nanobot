import { createContext, useCallback, useContext, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type PointerEvent as ReactPointerEvent, type ReactNode, type RefObject, type PointerEvent } from "react";
import { createPortal } from "react-dom";
import { ArchiveIcon, Check, ChevronLeft, ChevronRight, Columns2, ConversationIcon, ErrorTaskIcon, Eye, GripVertical, GroupByIcon, ListFilter, MoreHorizontal, Pin, PinOff, QueuedTaskIcon, WorkspaceIcon, type IconComponent } from "@/icons";
import { useTranslation } from "react-i18next";
import { SessionHandleLabel } from "@/components/SessionHandleLabel";
import { fadingPanelListClassName, floatingPanelClassName, floatingPanelEmptyClassName, floatingPanelFooterClassName, floatingPanelHeaderClassName, floatingPanelRowClassName, floatingPanelTitleClassName, useFloatingListEnd } from "@/components/ui/floating-surface";
import { Dialog, DialogContent, DialogTitle, DialogTrigger } from "@/components/ui/dialog";
import { DisclosureContent } from "@/components/ui/disclosure";
import { DropdownMenu, DropdownMenuContent, DropdownMenuLabel, DropdownMenuRadioGroup, DropdownMenuRadioItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { HoverHint } from "@/components/ui/hover-hint";
import { LoadingRing } from "@/components/ui/loading-ring";
import { RollingNumber, SlideSwap } from "@/components/ui/motion-primitives";
import { Popover, PopoverAnchor, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { useHasOpenSidebarPanel } from "@/components/ui/sidebar-panel";
import type { ActiveDialogue } from "@/hooks/use-active-dialogues";
import { useMediaQuery } from "@/hooks/useMediaQuery";
import { useLiquidGlass } from "@/lib/liquid-glass";
import { cn } from "@/lib/utils";
import "./active-dialogues-panel.css";
type Point = { x: number; y: number };
type ActiveDialogueGroupBy = "none" | "status" | "project";
type PanelPreferences = { pinned: boolean | null; position: Point | null; groupBy: ActiveDialogueGroupBy };
type ActiveDialogueStatus = ActiveDialogue["reason"];
type SubmenuSide = "left" | "right";
type SubmenuGraceIntent = { groupId: string; side: SubmenuSide; area: readonly Point[] };
type ActiveDialogueFilter = { statuses: readonly ActiveDialogueStatus[]; projects: readonly string[] };
type ProjectActivity = "running" | "updated" | null;
type ActiveDialogueGroup = { id: string; kind: "status"; status: ActiveDialogueStatus; label: string; items: ActiveDialogue[] } |
  { id: string; kind: "project"; projectKey: string; isGeneral: boolean; label: string; items: ActiveDialogue[]; needsAttention: boolean; activity: ProjectActivity };
const PINNED_PANEL_MIN_VIEWPORT_WIDTH = 1360;
const STORAGE_KEY = "nanobot-webui.active-dialogues-panel";
const MARGIN = 8;
const NO_PROJECT_KEY = "";
const ACTIVE_DIALOGUE_STATUSES: readonly ActiveDialogueStatus[] = [
  "recovery", "running", "queued", "updated", "pinned", "recent", "viewed",
];
const EMPTY_FILTER: ActiveDialogueFilter = { statuses: [], projects: [] };
const ARROW_DELTAS: Record<string, readonly [number, number]> = {
  ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1],
};
const RING = "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring";
const control = cn(
  "host-no-drag inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-control text-muted-foreground transition-colors hover:bg-foreground/[0.055] hover:text-foreground",
  RING,
);
const hiddenScroll = "overflow-y-auto overscroll-contain [scrollbar-width:none] [&::-webkit-scrollbar]:hidden";
const submenuSurface = "liquid-glass-panel host-no-drag relative z-50 w-[16.5rem] overflow-visible rounded-floating p-1.5 text-popover-foreground before:absolute before:inset-y-0 before:w-[14px] data-[side=right]:before:right-full data-[side=left]:before:left-full";
const panelRow = cn(
  "group/row host-no-drag flex w-full items-center justify-between gap-2.5 rounded-control px-2.5 py-1.5 text-start transition-colors hover:bg-foreground/[0.045] focus-visible:bg-foreground/[0.06]",
  RING,
);
const metaEmphasis = "transition-opacity duration-150 media-hover:opacity-75 media-hover:group-hover/panel:opacity-90 media-hover:group-hover/row:opacity-100 media-hover:group-focus-visible/row:opacity-100";
const itemSelector = "button[data-active-dialogue-item]";
const cascadePosition = { side: "right", align: "start", alignOffset: -6, sideOffset: 14, collisionPadding: 8 } as const;
const toolbarPopper = { align: "end", sideOffset: 6, collisionPadding: 8, "data-active-dialogue-submenu": "" } as const;
function useCanFloatPanel(): boolean {
  const [fits, setFits] = useState(() => typeof window === "undefined" || window.innerWidth >= PINNED_PANEL_MIN_VIEWPORT_WIDTH);
  useLayoutEffect(() => {
    const update = () => setFits(window.innerWidth >= PINNED_PANEL_MIN_VIEWPORT_WIDTH);
    update();
    window.addEventListener("resize", update);
    return () => window.removeEventListener("resize", update);
  }, []);
  return fits;
}
function readPanelPreferences(): PanelPreferences {
  try {
    const saved = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? "null");
    const p = saved?.position;
    return {
      pinned: typeof saved?.pinned === "boolean" ? saved.pinned : null,
      position: Number.isFinite(p?.x) && Number.isFinite(p?.y) ? { x: p.x, y: p.y } : null,
      groupBy: saved?.groupBy === "status" || saved?.groupBy === "project" ? saved.groupBy : "none",
    };
  } catch { return { pinned: null, position: null, groupBy: "none" }; }
}
function usePanelPosition(preferred: Point | null, onMove: (point: Point) => void) {
  const panel = useRef<HTMLElement>(null);
  const drag = useRef<{ id: number; offset: Point } | null>(null);
  const [preview, setPreview] = useState<Point | null>(null);
  const [bounds, setBounds] = useState({ x: MARGIN, y: MARGIN });
  useLayoutEffect(() => {
    const node = panel.current!;
    const measure = () => {
      const rect = node.getBoundingClientRect();
      const x = Math.max(MARGIN, window.innerWidth - rect.width - MARGIN);
      const y = Math.max(MARGIN, window.innerHeight - rect.height - MARGIN);
      setBounds(last => last.x === x && last.y === y ? last : { x, y });
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(node);
    window.addEventListener("resize", measure);
    return () => { observer.disconnect(); window.removeEventListener("resize", measure); };
  }, []);
  const clamp = ({ x, y }: Point) => ({ x: Math.max(MARGIN, Math.min(bounds.x, x)), y: Math.max(MARGIN, Math.min(bounds.y, y)) });
  const point = clamp(preview ?? preferred ?? { x: bounds.x, y: 48 });
  const target = (e: PointerEvent) => drag.current?.id === e.pointerId
    ? clamp({ x: e.clientX - drag.current.offset.x, y: e.clientY - drag.current.offset.y }) : null;
  const end = (e: PointerEvent) => { if (drag.current?.id === e.pointerId) { drag.current = null; setPreview(null); } };
  return {
    panel, style: { left: point.x, top: point.y },
    dragHandle: {
      onPointerDown(e: PointerEvent<HTMLElement>) {
        if (e.button !== 0 || drag.current || !e.currentTarget.contains(e.target as Node)) return;
        e.currentTarget.setPointerCapture?.(e.pointerId);
        drag.current = { id: e.pointerId, offset: { x: e.clientX - point.x, y: e.clientY - point.y } };
      },
      onPointerMove: (e: PointerEvent) => { const next = target(e); if (next) setPreview(next); },
      onPointerUp: (e: PointerEvent) => { const next = target(e); if (next) onMove(next); end(e); },
      onPointerCancel: end,
      onLostPointerCapture: end,
    },
    onGripKeyDown(e: KeyboardEvent) {
      const delta = ARROW_DELTAS[e.key];
      if (!delta) return;
      const step = e.shiftKey ? 32 : 8;
      e.preventDefault();
      e.stopPropagation();
      onMove(clamp({ x: point.x + delta[0] * step, y: point.y + delta[1] * step }));
    },
  };
}
const dialogueProjectKey = (item: ActiveDialogue) => item.projectKey || (item.projectName ? `name:${item.projectName}` : NO_PROJECT_KEY);
const toggleValue = <T,>(values: readonly T[], value: T) => values.includes(value) ? values.filter(v => v !== value) : [...values, value];
const matchesFilter = (values: readonly string[], value: string) => !values.length || values.includes(value);
function generalLast<T>(projects: Map<string, T>) {
  const general = projects.get(NO_PROJECT_KEY);
  if (general) { projects.delete(NO_PROJECT_KEY); projects.set(NO_PROJECT_KEY, general); }
  return projects;
}
function buckets<K>(items: readonly ActiveDialogue[], keyOf: (item: ActiveDialogue) => K) {
  const map = new Map<K, ActiveDialogue[]>();
  for (const item of items) {
    const key = keyOf(item);
    const rows = map.get(key);
    if (rows) rows.push(item); else map.set(key, [item]);
  }
  return map;
}
function getActiveDialogueFilterFacets(items: readonly ActiveDialogue[], filter: ActiveDialogueFilter, generalLabel: string) {
  const counts = new Map<ActiveDialogueStatus, number>();
  const projects = new Map<string, { key: string; label: string; isGeneral: boolean; count: number }>();
  const project = (key: string, label: string) => {
    const existing = projects.get(key);
    if (existing) return existing;
    const isGeneral = key === NO_PROJECT_KEY;
    const option = { key, label: isGeneral ? generalLabel : label, isGeneral, count: 0 };
    projects.set(key, option);
    return option;
  };
  for (const item of items) {
    const key = dialogueProjectKey(item);
    const option = project(key, item.projectName || key);
    if (matchesFilter(filter.statuses, item.reason)) option.count++;
    counts.set(item.reason, (counts.get(item.reason) ?? 0) + (matchesFilter(filter.projects, key) ? 1 : 0));
  }
  for (const key of filter.projects) project(key, key.replace(/^name:/, ""));
  const statusOptions = ACTIVE_DIALOGUE_STATUSES
    .filter(status => counts.has(status) || filter.statuses.includes(status))
    .map(status => ({ status, count: counts.get(status) ?? 0 }));
  return { statusOptions, projectOptions: [...generalLast(projects).values()] };
}
function buildActiveDialogueGroups(
  items: readonly ActiveDialogue[], groupBy: Exclude<ActiveDialogueGroupBy, "none">,
  statusLabel: (status: ActiveDialogueStatus) => string, generalLabel: string, allItems: readonly ActiveDialogue[],
): ActiveDialogueGroup[] {
  if (groupBy === "status") {
    const map = buckets(items, item => item.reason);
    return ACTIVE_DIALOGUE_STATUSES.flatMap(status => {
      const rows = map.get(status);
      return rows?.length ? [{ id: `status:${status}`, kind: "status", status, label: statusLabel(status), items: rows }] : [];
    });
  }
  const activity = new Map<string, ProjectActivity>();
  for (const item of allItems) {
    const key = dialogueProjectKey(item);
    if (item.running || item.reason === "running") activity.set(key, "running");
    else if ((item.unread || item.reason === "updated") && activity.get(key) !== "running") activity.set(key, "updated");
  }
  return Array.from(generalLast(buckets(items, dialogueProjectKey)), ([key, rows]) => ({
    id: `project:${key}`, kind: "project", projectKey: key, isGeneral: key === NO_PROJECT_KEY,
    label: key === NO_PROJECT_KEY ? generalLabel : rows[0].projectName || key, items: rows,
    needsAttention: rows.some(({ reason }) => reason === "recovery" || reason === "updated"),
    activity: activity.get(key) ?? null,
  }));
}
function createSubmenuGraceArea(exit: Point, rect: Pick<DOMRect, "left" | "right" | "top" | "bottom">, side: SubmenuSide): Point[] {
  const [near, far] = side === "right" ? [rect.left, rect.right] : [rect.right, rect.left];
  return [exit, { x: near, y: rect.top - 4 }, { x: far, y: rect.top - 4 }, { x: far, y: rect.bottom + 4 }, { x: near, y: rect.bottom + 4 }];
}
function isPointInPolygon(point: Point, polygon: readonly Point[]): boolean {
  let inside = false;
  for (let i = 0, j = polygon.length - 1; i < polygon.length; j = i++) {
    const [{ x: xi, y: yi }, { x: xj, y: yj }] = [polygon[i], polygon[j]];
    if ((yi > point.y) !== (yj > point.y) && point.x < ((xj - xi) * (point.y - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}
export interface ActiveDialoguesPanelProps {
  items: readonly ActiveDialogue[]; activeKey?: string | null; visibleKeys?: ReadonlySet<string>;
  allowAutoPin?: boolean; onSelectSession(key: string): void;
  onTogglePinTopic?(key: string, pinned: boolean): void;
  getArchiveAction?(item: ActiveDialogue): (() => void) | undefined; onOpenOverview?: () => void; mobile: boolean;
}
type ViewControls = ReturnType<typeof usePanel>;
type Entries = ViewControls["list"] & { dimension?: ActiveDialogueGroup["kind"] };
const STATUS_ICONS: Partial<Record<ActiveDialogueStatus, [IconComponent, string]>> = {
  recovery: [ErrorTaskIcon, "text-amber-600 dark:text-amber-400"],
  queued: [QueuedTaskIcon, "text-muted-foreground/70"], pinned: [Pin, "text-muted-foreground/75"],
  recent: [ConversationIcon, "text-muted-foreground/75"], viewed: [Eye, "text-muted-foreground/65"]
};
function StatusSymbol({ reason }: { reason: ActiveDialogueStatus }) {
  if (reason === "running") return <LoadingRing className="h-3 w-3 text-foreground/65" />;
  if (reason === "updated") {
    return <svg viewBox="0 0 16 16" fill="none" className="h-3.5 w-3.5 text-[#d97742] dark:text-[#ea8c55]" aria-hidden>
      <circle cx="8" cy="8" r="5.65" stroke="currentColor" strokeWidth="1.25" strokeOpacity="0.28" />
      <circle cx="8" cy="8" r="2.55" fill="currentColor" />
    </svg>;
  }
  const [Icon, tone] = STATUS_ICONS[reason]!;
  return <Icon className={cn("h-3.5 w-3.5", tone)} aria-hidden />;
}
function StatusGlyph({ reason }: { reason: ActiveDialogue["reason"] }) {
  const { t } = useTranslation();
  if (reason === "pinned" || reason === "recent" || reason === "viewed") return null;
  const label = t(`chat.activePanel.${reason}`);
  return <HoverHint content={label} side="top" align="end">
    <span role="img" aria-label={label} className="inline-flex h-4 w-4 shrink-0 items-center justify-center">
      <StatusSymbol reason={reason} />
    </span>
  </HoverHint>;
}
function TopicActions({ item, list }: { item: ActiveDialogue; list: Entries }) {
  const { t } = useTranslation();
  const { touch, tabIndex, onTogglePinTopic, getArchiveAction, adoptPreview } = list;
  const [expanded, setExpanded] = useState(false);
  const group = useRef<HTMLDivElement>(null);
  const archive = getArchiveAction?.(item);
  const button = cn(control, "focus-visible:ring-inset", touch ? "h-11 w-11" : "h-7 w-7");
  useLayoutEffect(() => {
    if (!expanded) return;
    // More was replaced. Keep focus in the row instead of letting the sheet reset it.
    group.current?.querySelector("button")?.focus({ preventScroll: true });
    const outside = (e: Event) => { if (!group.current?.contains(e.target as Node)) setExpanded(false); };
    document.addEventListener("pointerdown", outside, true);
    document.addEventListener("focusin", outside, true);
    return () => { document.removeEventListener("pointerdown", outside, true); document.removeEventListener("focusin", outside, true); };
  }, [expanded]);
  if (!onTogglePinTopic && !archive) return null;
  const action = (label: string, testId: string, run: () => void, icon: ReactNode, pressed?: boolean) => <HoverHint content={label} enabled={!touch}>
      <button type="button" tabIndex={tabIndex} className={button} aria-pressed={pressed} aria-label={label}
        data-testid={testId} onClick={() => { setExpanded(false); run(); }}>{icon}</button>
    </HoverHint>;
  return <div ref={group} role="group" aria-label={item.title} className="shrink-0" onClick={adoptPreview}>
    {touch && !expanded
      ? <button type="button" aria-label={t("common.more")} className={cn(button, "text-muted-foreground/70")} onClick={() => setExpanded(true)}>
          <MoreHorizontal size={16} aria-hidden />
        </button>
      : <div className={touch ? "topic-touch-actions motion-safe:animate-in motion-safe:fade-in-0 motion-safe:duration-150" : "topic-actions"}>
          <div className="flex min-w-0 items-center">
            {onTogglePinTopic && action(
              t(item.pinned ? "chat.activePanel.unpinTopic" : "chat.activePanel.pinTopic"),
              `active-dialogue-pin-${item.key}`, () => onTogglePinTopic(item.key, !item.pinned),
              <Pin size={16} fill={item.pinned ? "currentColor" : "none"} aria-hidden />, !!item.pinned,
            )}
            {archive && action(
              t("workspace.navigation.archiveSession"), `active-dialogue-archive-${item.key}`,
              archive, <ArchiveIcon size={16} aria-hidden />,
            )}
          </div>
        </div>}
  </div>;
}
function ProjectGroupGlyph({ isGeneral, needsAttention = false, activity = null }: {
  isGeneral: boolean; needsAttention?: boolean; activity?: ProjectActivity;
}) {
  const fill = useContext(ProjectFolderFill);
  const Icon = isGeneral ? ConversationIcon : WorkspaceIcon;
  return <Icon aria-hidden fill={!isGeneral && activity ? fill : "none"} data-activity={isGeneral ? undefined : activity ?? undefined}
    className={cn("h-3.5 w-3.5 transition-colors", isGeneral && needsAttention ? "text-[#d97742] dark:text-[#ea8c55]" : "text-muted-foreground")} />;
}
function GroupIcon({ group }: { group: ActiveDialogueGroup }) {
  const { t } = useTranslation();
  const label = group.kind === "status" ? undefined : group.isGeneral
    ? (group.needsAttention ? t("chat.activePanel.recovery") : undefined)
    : (group.activity ? t(`chat.activePanel.${group.activity}`) : undefined);
  return <span role={label ? "img" : undefined} aria-label={label} aria-hidden={label ? undefined : true}
    className="inline-flex h-4 w-4 shrink-0 items-center justify-center">
    {group.kind === "status"
      ? <StatusSymbol reason={group.status} />
      : <ProjectGroupGlyph isGeneral={group.isGeneral} needsAttention={group.needsAttention} activity={group.activity} />}
  </span>;
}
function FilterSection({ title, options }: {
  title: string;
  options: readonly { id: string; label: string; count: number; checked: boolean; icon: ReactNode; onToggle(): void }[];
}) {
  if (!options.length) return null;
  return <div role="group" aria-label={title} className="space-y-0.5">
    <div className="px-2 py-0.5 text-[11px] font-medium text-muted-foreground/80">{title}</div>
    {options.map(opt => <button key={opt.id} type="button" role="checkbox" aria-checked={opt.checked} onClick={opt.onToggle}
      className={cn(
        "glass-item host-no-drag flex min-h-7 [@media(pointer:coarse)]:min-h-10 w-full items-center gap-2 rounded-control px-2 py-1 text-start text-[12.5px] transition-colors hover:bg-foreground/[0.055] focus-visible:bg-foreground/[0.06]",
        RING, opt.checked ? "bg-foreground/[0.05] font-medium text-foreground" : "text-foreground/80 hover:text-foreground",
      )}>
      <span aria-hidden className={cn(
        "inline-flex h-3.5 w-3.5 shrink-0 items-center justify-center rounded-[4px] border transition-[background-color,border-color,color,transform] duration-150 motion-reduce:transition-none",
        opt.checked ? "glass-tint border-transparent bg-foreground text-background" : "glass-control",
      )}>
        {opt.checked && <Check className="h-2.5 w-2.5 motion-safe:animate-in motion-safe:fade-in-0 motion-safe:zoom-in-50 motion-safe:duration-150" aria-hidden />}
      </span>
      <span className="inline-flex h-4 w-4 shrink-0 items-center justify-center" aria-hidden>{opt.icon}</span>
      <span className="min-w-0 flex-1 truncate">{opt.label}</span>
      <span className="shrink-0 text-[11.5px] font-normal tabular-nums text-muted-foreground">{opt.count}</span>
    </button>)}
  </div>;
}
function ToolbarControls({ controls }: { controls: ViewControls }) {
  const { t } = useTranslation();
  const { tabIndex, mobile } = controls.list;
  const { filterCount, groupBy, activeToolbarMenu, setActiveToolbarMenu } = controls;
  const facets = useMemo(
    () => getActiveDialogueFilterFacets(controls.allItems, controls.filter, t("chat.groups.all")),
    [controls.allItems, controls.filter, t],
  );
  const dimensions = {
    none: t("chat.activePanel.groupNone"), status: t("chat.activePanel.groupByStatus"),
    project: t("chat.activePanel.groupByProject"),
  };
  const groupLabel = groupBy === "none" ? t("chat.activePanel.groupBy")
    : t("chat.activePanel.groupByActive", { dimension: dimensions[groupBy] });
  const filterLabel = filterCount > 0 ? t("chat.activePanel.filterActive", { count: filterCount }) : t("chat.activePanel.filter");
  function toolbarMenu(kind: "group" | "filter", label: string, children: ReactNode) {
    const open = activeToolbarMenu === kind;
    const group = kind === "group";
    const active = group ? groupBy !== "none" : filterCount > 0;
    const [Menu, Trigger, Icon] = group ? [DropdownMenu, DropdownMenuTrigger, GroupByIcon] : [Popover, PopoverTrigger, ListFilter];
    return <Menu modal={false} open={open} onOpenChange={next => {
      if (next) { setActiveToolbarMenu(kind); controls.adoptPreview(); }
      else if (open) setActiveToolbarMenu(null);
    }}>
      <HoverHint content={label} enabled={!open}>
        <Trigger asChild>
          <button type="button" tabIndex={tabIndex} data-testid={`active-dialogues-${kind}-trigger`} aria-label={label}
            data-active={active || undefined} data-group-by={group ? groupBy : undefined}
            data-filter-count={group ? undefined : filterCount || undefined}
            onPointerDown={e => e.stopPropagation()}
            className={cn(control, mobile && "h-8 w-8", "relative", active && (group
              ? "bg-foreground/[0.08] text-foreground hover:bg-foreground/[0.11]"
              : "bg-[#d97742]/14 text-[#b85620] hover:bg-[#d97742]/20 hover:text-[#9f4716] dark:bg-[#ea8c55]/18 dark:text-[#f29e6d] dark:hover:bg-[#ea8c55]/24 dark:hover:text-[#f7b187]"))}>
            <Icon size={13.5} aria-hidden />
            {active && <span aria-hidden className={cn(
              "pointer-events-none absolute right-[2px] top-[2px] h-[5px] w-[5px] rounded-full motion-safe:animate-in motion-safe:fade-in-0 motion-safe:zoom-in-50 motion-safe:duration-150",
              group ? "bg-foreground/75" : "bg-[#d97742] dark:bg-[#ea8c55]",
            )} />}
          </button>
        </Trigger>
      </HoverHint>
      {children}
    </Menu>;
  }
  return <div className="host-no-drag flex shrink-0 items-center gap-0.5">
    {!controls.activeMobileGroup && toolbarMenu("group", groupLabel,
      <DropdownMenuContent {...toolbarPopper} data-testid="active-dialogues-group-menu" className="min-w-[9.5rem]">
        <DropdownMenuLabel>{t("chat.activePanel.groupBy")}</DropdownMenuLabel>
        <DropdownMenuRadioGroup value={groupBy} onValueChange={v => {
          if (v === "none" || v === "status" || v === "project") controls.setGroupBy(v);
        }}>
          {Object.entries(dimensions).map(([v, label]) => <DropdownMenuRadioItem key={v} indicatorPosition="end" value={v}>{label}</DropdownMenuRadioItem>)}
        </DropdownMenuRadioGroup>
      </DropdownMenuContent>,
    )}
    {toolbarMenu("filter", filterLabel,
      <PopoverContent {...toolbarPopper} data-testid="active-dialogues-filter-menu" aria-label={t("chat.activePanel.filter")}
        className="liquid-glass-panel host-no-drag z-50 w-[15rem] max-w-[calc(100vw-1rem)] p-1.5 text-popover-foreground">
        <div className="mb-1 flex items-center justify-between gap-2 border-b border-foreground/[0.08] px-2 pb-1.5 pt-0.5">
          <span className="text-[11.5px] font-semibold text-muted-foreground">{t("chat.activePanel.filter")}</span>
          {filterCount > 0 && <button type="button" onClick={controls.clearFilters}
            className={cn("host-no-drag rounded-control px-1.5 py-0.5 text-[11.5px] font-medium text-muted-foreground transition-colors hover:bg-foreground/[0.06] hover:text-foreground", RING)}>
            {t("chat.activePanel.clearFilters")}
          </button>}
        </div>
        {!facets.statusOptions.length && !facets.projectOptions.length
          ? <p className="px-2 py-2 text-xs text-muted-foreground">{t("chat.activePanel.empty")}</p>
          : <div className={cn("max-h-[min(26rem,65dvh)] space-y-1.5", hiddenScroll)}>
              <FilterSection title={t("chat.activePanel.status")} options={facets.statusOptions.map(o => ({
                id: o.status, label: t(`chat.activePanel.${o.status}`), count: o.count,
                checked: controls.filter.statuses.includes(o.status),
                icon: <StatusSymbol reason={o.status} />, onToggle: () => controls.toggleStatus(o.status),
              }))} />
              {facets.statusOptions.length > 0 && facets.projectOptions.length > 0 && <div className="mx-1 border-t border-foreground/[0.08]" role="separator" />}
              <FilterSection title={t("chat.activePanel.project")} options={facets.projectOptions.map(o => ({
                id: o.key || "__general__", label: o.label, count: o.count,
                checked: controls.filter.projects.includes(o.key),
                icon: <ProjectGroupGlyph isGeneral={o.isGeneral} />, onToggle: () => controls.toggleProject(o.key),
              }))} />
            </div>}
      </PopoverContent>,
    )}
  </div>;
}
function paneState(items: readonly ActiveDialogue[], { activeKey, visibleKeys }: Entries, single = false) {
  const visible = items.some(item => visibleKeys?.has(item.key));
  const active = single && activeKey === undefined ? visible && visibleKeys?.size === 1 : items.some(item => item.key === activeKey);
  return active ? "active" : visible ? "visible" : undefined;
}
function RowTitle({ active, title, children }: { active: boolean; title: string; children: ReactNode }) {
  return <span className="flex min-w-0 flex-1 flex-col gap-0.5">
    <span className={cn("block truncate text-[13px] leading-[1.35]", active ? "font-medium text-foreground" : "font-normal")}>{title}</span>
    {children}
  </span>;
}
function CascadeChevron() {
  return <ChevronRight className="h-3.5 w-3.5 text-muted-foreground/65 transition-transform duration-150 [transition-timing-function:cubic-bezier(0.22,1,0.36,1)] motion-safe:group-hover/row:translate-x-0.5 motion-reduce:transition-none" aria-hidden />;
}
function DialogueRow({ item, list, close }: { item: ActiveDialogue; list: Entries; close?: () => void }) {
  const { key, title, handle, workbenchTabKey } = item;
  const { tabIndex, dimension, touch } = list;
  const state = paneState([item], list, !close);
  const active = state === "active";
  const project = dimension !== "project" && item.projectName;
  const split = !!(dimension && workbenchTabKey && list.splits.has(workbenchTabKey));
  const Wrapper = close ? "div" : "li";
  return <Wrapper className={cn("topic-row group/row flex items-center rounded-control transition-colors",
    active ? "bg-foreground/[0.06] text-foreground" : "text-foreground/85 hover:bg-foreground/[0.045] hover:text-foreground")}>
    <button type="button" data-active-dialogue-item="" tabIndex={close ? undefined : tabIndex}
      aria-current={active ? "page" : undefined} data-pane-state={state}
      className={cn("host-no-drag flex min-w-0 flex-1 items-center gap-2.5 rounded-control px-2.5 py-1.5 text-start focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
        close && "min-h-8 gap-2 text-[13px] leading-[1.35]", close && active && "font-medium", touch && "min-h-11")}
      onClick={() => { close?.(); list.onSelectSession(key); }}>
      {close ? <>
        {handle && <SessionHandleLabel id={handle.id} className="max-w-20 shrink-0 truncate font-mono text-[11px] font-normal">@{handle.name}</SessionHandleLabel>}
        <span className="min-w-0 flex-1 truncate">{title}</span>
      </> : <RowTitle title={title} active={active}>
        {(project || handle || split) && <span className="flex min-w-0 items-center gap-2 text-[11.5px] leading-[1.3] text-muted-foreground/65">
            {split && <Columns2 className={cn("h-3 w-3 shrink-0", metaEmphasis)} aria-hidden />}
            {project && <span className={cn("min-w-0 truncate", metaEmphasis)}>{project}</span>}
            {handle && <SessionHandleLabel id={handle.id} className="shrink-0 font-normal">@{handle.name}</SessionHandleLabel>}
          </span>}
      </RowTitle>}
      {item.pinned && <Pin size={12} fill="currentColor" className="topic-pin-mark shrink-0 text-foreground/55" aria-hidden />}
      {dimension !== "status" && <StatusGlyph reason={item.reason} />}
      {close && active && <Check className="h-3.5 w-3.5 shrink-0 text-foreground/85" aria-hidden />}
    </button>
    {item.pinnable !== false && <TopicActions item={item} list={list} />}
  </Wrapper>;
}
function useCascade(open: boolean, close: () => void, focusFirst = false) {
  const trigger = useRef<HTMLButtonElement>(null);
  const content = useRef<HTMLDivElement>(null);
  const returnFocus = useRef(false);
  const focusOnOpen = useRef(false);
  useLiquidGlass(content, { rim: "diagonal", refract: true, enabled: open });
  const focus = () => content.current?.querySelector<HTMLButtonElement>(itemSelector)?.focus();
  function onKeyDown(e: KeyboardEvent<HTMLDivElement>) {
    if (e.key === "ArrowLeft" || e.key === "Escape") {
      e.preventDefault(); e.stopPropagation(); returnFocus.current = true; close();
    } else if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      const buttons = Array.from(e.currentTarget.querySelectorAll<HTMLButtonElement>(itemSelector));
      if (!buttons.length) return;
      e.preventDefault();
      const index = buttons.findIndex(button => button === document.activeElement);
      buttons[(index + (e.key === "ArrowDown" ? 1 : -1) + buttons.length) % buttons.length].focus();
    }
  }
  const onOpenAutoFocus = (e: Event) => { e.preventDefault(); if (focusFirst || focusOnOpen.current) focus(); focusOnOpen.current = false; };
  const onCloseAutoFocus = (e: Event) => { e.preventDefault(); if (returnFocus.current) trigger.current?.focus({ preventScroll: true }); returnFocus.current = false; };
  return { trigger, content, focus, focusOnOpen, surface: { ...cascadePosition, ref: content, onKeyDown, onOpenAutoFocus, onCloseAutoFocus } };
}
function SplitRow({ items, list }: { items: ActiveDialogue[]; list: Entries }) {
  const { t } = useTranslation();
  const { mobile, suspendSubmenus, touch } = list;
  const [open, setOpen] = useState(false);
  const row = useRef<HTMLDivElement>(null);
  const timer = useRef<number>();
  const close = () => setOpen(false);
  const cascade = useCascade(!mobile && open, close);
  const cancel = () => window.clearTimeout(timer.current);
  const leave = (e: ReactPointerEvent) => { if (e.pointerType === "mouse") { cancel(); timer.current = window.setTimeout(close, 120); } };
  useEffect(() => cancel, []);
  useEffect(() => { if (suspendSubmenus) { cancel(); close(); } }, [suspendSubmenus]);
  const anchor = items[0];
  const title = anchor.workbenchTabTitle || anchor.title;
  const state = paneState(items, list);
  const active = state === "active";
  const reason = ACTIVE_DIALOGUE_STATUSES.find(status => items.some(item => item.reason === status))!;
  const expandLabel = mobile ? t("workbench.panesInTab", { title })
    : t(open ? "chat.activePanel.collapseGroup" : "chat.activePanel.expandGroup", { title });
  const onKeyDown = (e: KeyboardEvent<HTMLButtonElement>) => {
    if (e.key !== "ArrowRight" && !(e.key === "Escape" && open)) return;
    e.preventDefault(); e.stopPropagation();
    if (e.key === "Escape") return close();
    cancel();
    if (open) return cascade.focus();
    cascade.focusOnOpen.current = true;
    setOpen(true);
  };
  const buttons = <>
    <button type="button" tabIndex={list.tabIndex} data-active-dialogue-item=""
      {...(!mobile && { ref: cascade.trigger, "data-testid": `active-dialogue-group-${anchor.workbenchTabKey}`, onKeyDown })}
      aria-haspopup={mobile ? undefined : "menu"} aria-expanded={mobile ? undefined : open}
      aria-current={active ? "page" : undefined} data-pane-state={state}
      className={mobile
        ? "host-no-drag flex min-w-0 flex-1 items-center justify-between gap-2 rounded-control px-2.5 py-1.5 text-start focus-visible:outline-none"
        : cn(panelRow, touch ? "min-w-0 flex-1 hover:bg-transparent" : active ? "bg-transparent text-foreground" : "text-foreground/85 hover:text-foreground")}
      onClick={() => { if (!mobile) close(); list.onSelectSession(active ? list.activeKey! : anchor.key); }}>
      <RowTitle title={title} active={active}>
        <span className="flex min-w-0 items-center gap-1.5 text-[11.5px] leading-[1.3] text-muted-foreground/65">
          <Columns2 className={cn("h-3 w-3 shrink-0", !mobile && metaEmphasis)} aria-hidden />
          <span className={mobile ? undefined : cn("shrink-0", metaEmphasis)}>{t("workbench.paneCount", { count: items.length })}</span>
          {!mobile && anchor.handle && <SessionHandleLabel id={anchor.handle.id} className="min-w-0 truncate font-normal">@{anchor.handle.name}</SessionHandleLabel>}
        </span>
      </RowTitle>
      <span className={cn("flex shrink-0 items-center", mobile ? "gap-1.5" : "gap-1")}>
        {items.some(item => item.pinned) && <Pin size={12} fill="currentColor" className="shrink-0 text-foreground/55" aria-hidden />}
        <StatusGlyph reason={reason} />
        {!touch && <CascadeChevron />}
      </span>
    </button>
    {touch && <button type="button" aria-expanded={open} aria-label={expandLabel}
      onClick={e => { if (!mobile) { e.stopPropagation(); cancel(); } setOpen(v => !v); }}
      className={cn("host-no-drag mr-1 inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-control text-muted-foreground/75 transition-colors hover:text-foreground", RING, !mobile && "hover:bg-foreground/[0.06]")}>
      <ChevronRight className={cn("h-3.5 w-3.5 transition-transform duration-150 ease-out motion-reduce:transition-none", open && "rotate-90")} aria-hidden />
    </button>}
  </>;
  const children = items.map(item => <DialogueRow key={item.key} item={item} list={list} close={close} />);
  if (mobile) {
    return <li>
      <div className={cn("flex items-center rounded-control transition-colors", active && !open ? "bg-foreground/[0.055] text-foreground" : "text-foreground/85")}>
        {buttons}
      </div>
      <DisclosureContent open={open} className="mt-0.5 mb-1 ml-3.5 space-y-0.5 pl-2">{children}</DisclosureContent>
    </li>;
  }
  return <li>
    <Popover modal={false} open={open} onOpenChange={setOpen}>
      <PopoverAnchor asChild>
        <div ref={row} onPointerLeave={leave}
          className={cn("group/row relative flex items-center rounded-control transition-colors",
            active ? "bg-foreground/[0.06] text-foreground" : "text-foreground/85 hover:text-foreground",
            open && !active && "bg-foreground/[0.045]")}
          onPointerEnter={e => { if (e.pointerType === "mouse" && !suspendSubmenus) { cancel(); setOpen(true); } }}>
          {buttons}
        </div>
      </PopoverAnchor>
      <PopoverContent {...cascade.surface} data-active-dialogue-submenu="" data-testid={`active-dialogue-group-menu-${anchor.workbenchTabKey}`}
        onPointerDownOutside={e => { if (row.current?.contains(e.target as Node)) e.preventDefault(); }}
        onPointerEnter={e => { if (e.pointerType === "mouse") cancel(); }}
        onPointerLeave={leave} className={submenuSurface}>
        <div className="space-y-0.5">{children}</div>
      </PopoverContent>
    </Popover>
  </li>;
}
function PanelEntries({ items, ...list }: Entries & { items: readonly ActiveDialogue[] }) {
  const { dimension, splits } = list;
  const rows: ReactNode[] = [];
  let previousPinned = false;
  for (const item of items) {
    const group = !dimension && item.workbenchTabKey ? splits.get(item.workbenchTabKey) : undefined;
    if (group && group[0] !== item) continue;
    const pinned = group ? group.some(row => row.pinned) : !!item.pinned;
    if (previousPinned && !pinned) {
      rows.push(<li key="pin-separator" role="separator" aria-hidden="true" className="!my-1 mx-2 border-t border-foreground/[0.07]" />);
    }
    rows.push(group ? <SplitRow key={item.workbenchTabKey} items={group} list={list} /> : <DialogueRow key={item.key} item={item} list={list} />);
    previousPinned = pinned;
  }
  return <>{rows}</>;
}
function useDimensionSubmenu(controls: ViewControls, panelRef: RefObject<HTMLElement>) {
  const [openGroup, setOpenGroup] = useState<{ id: string; focusFirst: boolean; pinnedOpen: boolean } | null>(null);
  const { triggerRef, submenuGraceActiveRef, closePreviewIfHovering } = controls;
  const hoveredRef = useRef<string | null>(null);
  const lastPointRef = useRef<Point | null>(null);
  const graceRef = useRef<{ intent: SubmenuGraceIntent; lastX: number; controller: AbortController } | null>(null);
  const closeTimer = useRef<number>();
  const clearGrace = useCallback(() => { graceRef.current?.controller.abort(); graceRef.current = null; }, []);
  const clearAll = useCallback(() => { clearGrace(); window.clearTimeout(closeTimer.current); }, [clearGrace]);
  const isInsidePanel = (target: Node | null, includeSubmenu = false) => Boolean(target && (
    panelRef.current?.contains(target) || triggerRef.current?.contains(target)
    || (includeSubmenu && target instanceof Element && target.closest("[data-active-dialogue-submenu]"))
  ));
  const scheduleClose = (closePreview = false) => {
    window.clearTimeout(closeTimer.current);
    closeTimer.current = window.setTimeout(() => { setOpenGroup(null); if (closePreview) closePreviewIfHovering(); }, 140);
  };
  const openNow = (id: string, opts: { focusFirst: boolean; pinnedOpen: boolean }) => { clearAll(); setOpenGroup({ id, ...opts }); };
  const closeNow = (id: string) => { clearAll(); setOpenGroup(c => c?.id === id ? null : c); };
  const startGrace = (intent: SubmenuGraceIntent, exitX: number, submenuEl: HTMLDivElement) => {
    clearGrace();
    const finish = (fromOutside = false) => {
      const hovered = hoveredRef.current;
      clearGrace();
      if (hovered && hovered !== intent.groupId) setOpenGroup({ id: hovered, focusFirst: false, pinnedOpen: false });
      else if (!hovered) scheduleClose(fromOutside);
    };
    const grace = { intent, lastX: exitX, controller: new AbortController() };
    graceRef.current = grace;
    const { signal } = grace.controller;
    const onExit = () => finish(true);
    let dwell = window.setTimeout(onExit, 120);
    signal.addEventListener("abort", () => window.clearTimeout(dwell));
    document.documentElement.addEventListener("pointerleave", onExit, { signal });
    window.addEventListener("blur", onExit, { signal });
    document.addEventListener("pointermove", e => {
      if (e.pointerType !== "mouse") return;
      const target = e.target instanceof Node ? e.target : null;
      if (target && submenuEl.contains(target)) return clearAll();
      const distance = (e.clientX - grace.lastX) * (intent.side === "right" ? 1 : -1);
      grace.lastX = e.clientX;
      if (!isPointInPolygon({ x: e.clientX, y: e.clientY }, intent.area)) return finish(!isInsidePanel(target));
      if (distance < 0) return finish();
      if (distance > 0) { window.clearTimeout(dwell); dwell = window.setTimeout(onExit, 120); }
    }, { signal });
  };
  const onTriggerMove = (groupId: string, e: ReactPointerEvent<HTMLButtonElement>) => {
    if (controls.activeToolbarMenu !== null) return;
    hoveredRef.current = groupId;
    const point = { x: e.clientX, y: e.clientY };
    const grace = graceRef.current;
    if (openGroup?.id !== groupId && grace && grace.intent.groupId !== groupId) {
      const notAway = grace.intent.side === "right" ? point.x >= grace.lastX : point.x <= grace.lastX;
      if (notAway && isPointInPolygon(point, grace.intent.area)) return;
    }
    lastPointRef.current = point;
    if (openGroup?.id === groupId) clearAll();
    else openNow(groupId, { focusFirst: false, pinnedOpen: false });
  };
  const onTriggerLeave = (groupId: string, e: ReactPointerEvent<HTMLButtonElement>, submenuEl: HTMLDivElement | null) => {
    if (hoveredRef.current === groupId) hoveredRef.current = null;
    if (openGroup?.id !== groupId || openGroup.pinnedOpen) return;
    if (e.relatedTarget instanceof Node && submenuEl?.contains(e.relatedTarget)) return clearAll();
    const rect = submenuEl?.getBoundingClientRect();
    const origin = lastPointRef.current;
    if (submenuEl && origin && rect && rect.width > 0 && rect.height > 0) {
      const side: SubmenuSide = submenuEl.dataset.side === "left" ? "left" : "right";
      const area = createSubmenuGraceArea(origin, rect, side);
      if (isPointInPolygon({ x: e.clientX, y: e.clientY }, area)) return startGrace({ groupId, side, area }, e.clientX, submenuEl);
    }
    scheduleClose(false);
  };
  const onSubmenuEnter = (groupId: string) => { if (openGroup?.id === groupId) { hoveredRef.current = null; clearAll(); } };
  const onSubmenuLeave = (groupId: string, e: ReactPointerEvent<HTMLDivElement>) => {
    if (openGroup?.id === groupId && !openGroup.pinnedOpen) {
      scheduleClose(!isInsidePanel(e.relatedTarget instanceof Node ? e.relatedTarget : null, true));
    }
  };
  useEffect(() => {
    submenuGraceActiveRef.current = pt => Boolean(graceRef.current && isPointInPolygon(pt, graceRef.current.intent.area));
    return () => { submenuGraceActiveRef.current = null; };
  }, [submenuGraceActiveRef]);
  useEffect(() => clearAll, [clearAll]);
  useEffect(() => {
    if (controls.activeToolbarMenu !== null) { hoveredRef.current = null; clearAll(); setOpenGroup(null); }
  }, [clearAll, controls.activeToolbarMenu]);
  useEffect(() => { setOpenGroup(c => c && controls.groups.some(g => g.id === c.id) ? c : null); }, [controls.groups, controls.groupBy]);
  return { openGroup, openNow, closeNow, onTriggerMove, onTriggerLeave, onSubmenuEnter, onSubmenuLeave };
}
function DimensionRow({ group, menu, controls }: {
  group: ActiveDialogueGroup; menu: ReturnType<typeof useDimensionSubmenu>; controls: ViewControls;
}) {
  const { list, adoptPreview, setMobileGroupId, pinned } = controls;
  const { id, label } = group;
  const open = menu.openGroup?.id === id;
  const close = () => menu.closeNow(id);
  const show = (focusFirst: boolean) => menu.openNow(id, { focusFirst, pinnedOpen: true });
  const cascade = useCascade(open, close, open && menu.openGroup?.focusFirst);
  const state = paneState(group.items, list);
  const move = (e: ReactPointerEvent<HTMLButtonElement>) => { if (e.pointerType === "mouse") menu.onTriggerMove(id, e); };
  const button = {
    "data-testid": `active-dialogue-${list.mobile ? "mobile" : "dimension"}-group-${id}`,
    "data-pane-state": state,
    "data-needs-attention": group.kind === "project" && group.needsAttention ? "true" : undefined,
    className: cn(
      floatingPanelRowClassName, "group/row", list.mobile ? "min-h-11 gap-2" : pinned ? "gap-2 px-1" : "gap-2 px-0 ps-2.5 pe-1",
      state === "active" ? "bg-foreground/[0.06] font-medium text-foreground" : "text-foreground/85 hover:text-foreground",
      open && state !== "active" && "bg-foreground/[0.05] text-foreground",
    ),
    children: <>
      <GroupIcon group={group} />
      <span className="min-w-0 flex-1 truncate">{group.label}</span>
      <span className="shrink-0 text-xs font-normal tabular-nums text-muted-foreground">{group.items.length}</span>
      <span className="inline-flex h-4 w-4 shrink-0 items-center justify-center" aria-hidden><CascadeChevron /></span>
    </>,
  };
  if (list.mobile) return <li><button type="button" {...button} onClick={() => setMobileGroupId(id)} /></li>;
  return <li>
    <Popover modal={false} open={open} onOpenChange={next => { if (next) show(false); else if (open) close(); }}>
      <PopoverTrigger asChild>
        <button {...button} ref={cascade.trigger} type="button" tabIndex={list.tabIndex} aria-haspopup="menu" aria-expanded={open}
          onPointerEnter={move} onPointerMove={move}
          onPointerLeave={e => { if (e.pointerType === "mouse") menu.onTriggerLeave(id, e, cascade.content.current); }}
          onKeyDown={e => {
            if (e.key !== "ArrowRight") return;
            e.preventDefault(); e.stopPropagation(); adoptPreview(); show(true);
          }}
          onClick={e => {
            e.preventDefault(); adoptPreview();
            if (open && menu.openGroup?.pinnedOpen) close();
            else show(e.detail === 0);
          }} />
      </PopoverTrigger>
      <PopoverContent {...cascade.surface} className={cn(submenuSurface, "max-w-[calc(100vw-1rem)]")}
        data-active-dialogue-submenu="" data-testid={`active-dialogue-dimension-menu-${id}`} aria-label={label}
        onPointerEnter={e => { if (e.pointerType === "mouse") menu.onSubmenuEnter(id); }}
        onPointerLeave={e => { if (e.pointerType === "mouse") menu.onSubmenuLeave(id, e); }}>
        <ul aria-label={label} className={cn("max-h-[min(22rem,calc(100dvh-2rem))] space-y-0.5", hiddenScroll)}>
          <PanelEntries {...list} items={group.items} dimension={group.kind} onSelectSession={key => { close(); list.onSelectSession(key); }} />
        </ul>
      </PopoverContent>
    </Popover>
  </li>;
}
function PanelList({ controls, panelRef = controls.popoverRef }: { controls: ViewControls; panelRef?: RefObject<HTMLElement> }) {
  const { t } = useTranslation();
  const { activeMobileGroup, list, onOpenOverview, pinned } = controls;
  const { tabIndex, mobile, suspendSubmenus: toolbarMenuOpen } = list;
  const listEnd = useFloatingListEnd();
  const menu = useDimensionSubmenu(controls, panelRef);
  const isFilteredEmpty = controls.allItems.length > 0 && !controls.filteredItems.length && controls.filterCount > 0;
  return <>
    <ul aria-label={activeMobileGroup?.label} className={cn(fadingPanelListClassName, "max-h-[min(23rem,55dvh)]", toolbarMenuOpen && "pointer-events-none")}>
      {controls.groupBy === "none" || activeMobileGroup
        ? <PanelEntries {...list} items={activeMobileGroup?.items ?? controls.filteredItems} dimension={activeMobileGroup?.kind} />
        : controls.groups.map(group => <DimensionRow key={group.id} group={group} menu={menu} controls={controls} />)}
      <li ref={listEnd} aria-hidden="true" className="!mt-0 h-px" />
    </ul>
    {!controls.allItems.length && <p className={floatingPanelEmptyClassName}>{t("chat.activePanel.empty")}</p>}
    {isFilteredEmpty && <div className={cn("flex flex-col items-start gap-1.5 px-2.5 py-3", toolbarMenuOpen && "pointer-events-none")}>
      <p className="text-[13px] text-muted-foreground">{t("chat.activePanel.filteredEmpty")}</p>
      <button type="button" tabIndex={tabIndex} onClick={controls.clearFilters}
        className={cn("host-no-drag rounded-control bg-foreground/[0.06] px-2 py-1 text-xs font-medium text-foreground/85 transition-colors hover:bg-foreground/[0.1] hover:text-foreground", RING)}>
        {t("chat.activePanel.clearFilters")}
      </button>
    </div>}
    {onOpenOverview && <div className={cn(floatingPanelFooterClassName, toolbarMenuOpen && "pointer-events-none")}>
      <button type="button" tabIndex={tabIndex} onClick={onOpenOverview}
        className={cn(floatingPanelRowClassName, !mobile && "min-h-6 py-0", pinned && controls.groupBy !== "none" && "px-0 ps-7 pe-2.5")}>
        {t("common.viewAll")}
      </button>
    </div>}
  </>;
}
function DesktopControls({ controls }: { controls: ViewControls }) {
  const { t } = useTranslation();
  const { pinned, togglePin, list: { tabIndex } } = controls;
  const label = t(pinned ? "chat.activePanel.unpin" : "chat.activePanel.pin");
  const Icon = pinned ? PinOff : Pin;
  return <>
    <span className={floatingPanelTitleClassName}>{t("chat.activePanel.title")}</span>
    <ToolbarControls controls={controls} />
    <HoverHint content={label}>
      <button type="button" tabIndex={tabIndex} className={control} aria-label={label} onClick={togglePin}
        onPointerDown={pinned ? e => e.stopPropagation() : undefined}>
        <Icon size={13.5} aria-hidden />
      </button>
    </HoverHint>
  </>;
}
function FloatingPanel({ controls }: { controls: ViewControls }) {
  const { t } = useTranslation();
  const { panel, style, dragHandle, onGripKeyDown } = usePanelPosition(controls.position, controls.onMove);
  useLiquidGlass(panel, { rim: "diagonal", refract: true });
  return createPortal(
    <section ref={panel} aria-label={t("chat.activePanel.title")} style={style}
      className={cn("rounded-floating text-popover-foreground liquid-glass-panel", floatingPanelClassName,
        "group/panel floating-panel-surface host-no-drag fixed z-40 max-h-[calc(100dvh-1rem)]")}>
      <header className={cn(floatingPanelHeaderClassName, "touch-none cursor-grab select-none active:cursor-grabbing")} {...dragHandle}>
        <HoverHint content={t("chat.activePanel.move")} showOnFocus>
          <button ref={controls.gripRef} type="button" aria-label={t("chat.activePanel.move")}
            aria-keyshortcuts="ArrowLeft ArrowRight ArrowUp ArrowDown" onKeyDown={onGripKeyDown}
            className={cn(control, "cursor-grab active:cursor-grabbing")}>
            <GripVertical size={14} aria-hidden />
          </button>
        </HoverHint>
        <DesktopControls controls={controls} />
      </header>
      <PanelList controls={controls} panelRef={panel} />
    </section>, document.body,
  );
}
const ProjectFolderFill = createContext("none");
export function ActiveDialoguesPanel(props: ActiveDialoguesPanelProps) {
  const id = useId();
  return <ProjectFolderFill.Provider value={`url(#${id})`}>
    <svg aria-hidden width="0" height="0" className="absolute pointer-events-none">
      <linearGradient id={id} x1="4.5" y1="3" x2="9" y2="13" gradientUnits="userSpaceOnUse">
        <stop stopColor="#ffa51a" stopOpacity=".42" />
        <stop offset=".5" stopColor="#ff7300" stopOpacity=".46" />
        <stop offset="1" stopColor="#fa5b00" stopOpacity=".65" />
      </linearGradient>
    </svg>
    <Panel {...props} />
  </ProjectFolderFill.Provider>;
}
function usePanel({ items, activeKey, visibleKeys, allowAutoPin = true, onSelectSession, onTogglePinTopic, getArchiveAction, onOpenOverview, mobile }: ActiveDialoguesPanelProps) {
  const { t } = useTranslation();
  const [prefs, setPrefs] = useState(readPanelPreferences);
  const [filter, setFilter] = useState<ActiveDialogueFilter>(EMPTY_FILTER);
  const [activeToolbarMenu, setActiveToolbarMenu] = useState<"group" | "filter" | null>(null);
  const [mobileGroupId, setMobileGroupId] = useState<string | null>(null);
  const [{ open, preview }, setPanel] = useState({ open: false, preview: false });
  const coarse = useMediaQuery("(pointer: coarse)");
  const fitsViewport = useCanFloatPanel();
  const hasRightDrawer = useHasOpenSidebarPanel();
  const pinned = !mobile && (prefs.pinned ?? (allowAutoPin && fitsViewport && !hasRightDrawer && items.length > 0));
  const triggerRef = useRef<HTMLButtonElement>(null);
  const gripRef = useRef<HTMLButtonElement>(null);
  const popoverRef = useRef<HTMLDivElement>(null);
  const submenuGraceActiveRef = useRef<((point: Point) => boolean) | null>(null);
  const changingMode = useRef(false);
  const focusPopover = () => {
    const panel = popoverRef.current;
    if (panel && !panel.contains(document.activeElement)) panel.focus({ preventScroll: true });
  };
  const setOpen = useCallback((nextOpen: boolean) => {
    setPanel(last => nextOpen ? { open: nextOpen, preview: false } : { ...last, open: nextOpen });
    if (nextOpen) focusPopover();
  }, []);
  const adoptPreview = useCallback(() => setPanel(last => last.open && last.preview ? { open: true, preview: false } : last), []);
  const closePreviewIfHovering = useCallback(() => setPanel(last => last.open && last.preview ? { ...last, open: false } : last), []);
  const save = useCallback((value: PanelPreferences) => {
    setPrefs(value);
    try { localStorage.setItem(STORAGE_KEY, JSON.stringify(value)); } catch { /* Storage is optional. */ }
  }, []);
  const filterCount = filter.statuses.length + filter.projects.length;
  const filteredItems = useMemo(() => !filterCount ? [...items]
    : items.filter(item => matchesFilter(filter.statuses, item.reason) && matchesFilter(filter.projects, dialogueProjectKey(item))),
  [filter, filterCount, items]);
  // Flat mode folds visible siblings. Grouped rows retain split badges even when a sibling is filtered out.
  const splitSource = prefs.groupBy === "none" ? filteredItems : items;
  const splits = useMemo(() => {
    const map = buckets(splitSource, item => item.workbenchTabKey || "");
    for (const [key, group] of map) if (!key || group.length < 2) map.delete(key);
    return map;
  }, [splitSource]);
  const groups = useMemo(() => prefs.groupBy === "none" ? []
    : buildActiveDialogueGroups(filteredItems, prefs.groupBy, status => t(`chat.activePanel.${status}`), t("chat.groups.all"), items),
  [filteredItems, items, prefs.groupBy, t]);
  useEffect(() => {
    if (!mobile || !open || prefs.groupBy === "none") setMobileGroupId(null);
    else setMobileGroupId(c => c && groups.some(g => g.id === c) ? c : null);
  }, [groups, mobile, open, prefs.groupBy]);
  useEffect(() => { if (!pinned && !open) setActiveToolbarMenu(null); }, [open, pinned]);
  useEffect(() => { setActiveToolbarMenu(null); }, [mobile, pinned]);
  useLayoutEffect(() => {
    if (pinned || (mobile && preview)) setOpen(false);
    if (changingMode.current) { (pinned ? gripRef : triggerRef).current?.focus({ preventScroll: true }); changingMode.current = false; }
  }, [mobile, pinned, preview, setOpen]);
  useLiquidGlass(triggerRef, { rim: "along", refract: true, enabled: !pinned && (items.length > 0 || open) });
  const activeMobileGroup = mobile && mobileGroupId ? groups.find(group => group.id === mobileGroupId) : undefined;
  const dismiss = () => { if (!pinned) setOpen(false); };
  return {
    t, pinned, open, setOpen, preview, setPanel, focusPopover, adoptPreview, closePreviewIfHovering,
    submenuGraceActiveRef, triggerRef, popoverRef, gripRef, position: prefs.position,
    togglePin() {
      changingMode.current = true;
      setOpen(false);
      const rect = popoverRef.current?.getBoundingClientRect();
      save({ ...prefs, pinned: !pinned, position: prefs.position ?? (rect ? { x: rect.left, y: rect.top } : null) });
    },
    onMove: (position: Point) => save({ ...prefs, position }),
    allItems: items, filteredItems, groups, groupBy: prefs.groupBy,
    setGroupBy: (groupBy: ActiveDialogueGroupBy) => { setMobileGroupId(null); save({ ...prefs, groupBy }); },
    mobileGroupId, setMobileGroupId, activeMobileGroup, activeToolbarMenu, setActiveToolbarMenu,
    filter, filterCount,
    toggleStatus: (status: ActiveDialogueStatus) => setFilter(p => ({ ...p, statuses: toggleValue(p.statuses, status) })),
    toggleProject: (key: string) => setFilter(p => ({ ...p, projects: toggleValue(p.projects, key) })),
    clearFilters: () => setFilter(EMPTY_FILTER),
    onOpenOverview: pinned || !onOpenOverview ? onOpenOverview : () => { dismiss(); onOpenOverview(); },
    list: {
      activeKey, visibleKeys, mobile, splits, suspendSubmenus: activeToolbarMenu !== null,
      touch: mobile || coarse, onTogglePinTopic, getArchiveAction, adoptPreview,
      // WebKit can skip the desktop popover's actions without explicit tab stops.
      tabIndex: mobile || pinned ? undefined : (0 as const),
      onSelectSession: (key: string) => { dismiss(); onSelectSession(key); },
    },
  };
}
function Panel(props: ActiveDialoguesPanelProps) {
  const { items, mobile } = props;
  const controls = usePanel(props);
  const { t, open, preview, setOpen, setPanel, focusPopover, triggerRef, popoverRef, submenuGraceActiveRef } = controls;
  if (controls.pinned) return <FloatingPanel controls={controls} />;
  if (!items.length && !open) return null;
  const count = t("chat.activePanel.count", { count: items.length });
  const reasons = new Set(items.map(item => item.reason));
  const dot = reasons.has("recovery") ? "bg-amber-500 dark:bg-amber-400"
    : reasons.has("updated") && !reasons.has("running") && !reasons.has("queued") ? "bg-[#d97742]/85 dark:bg-[#ea8c55]/85"
    : "bg-foreground/45 dark:bg-foreground/50";
  const trigger = <button type="button" ref={triggerRef} data-testid="live-pulse-trigger" aria-label={count}
    className="liquid-glass-capsule host-no-drag inline-flex h-9 items-center gap-1.5 rounded-full ps-2.5 pe-3 text-[12px] font-medium leading-[1.25] text-foreground/80 transition-colors duration-150 hover:text-foreground data-[state=open]:text-foreground lg:ps-3 lg:pe-4">
    <span aria-hidden className={cn("h-1.5 w-1.5 shrink-0 rounded-full transition-colors duration-200 motion-reduce:transition-none", dot)} />
    <RollingNumber value={items.length} className={cn(!mobile && "lg:hidden")} />
    {!mobile && <span className="hidden max-w-[14rem] truncate tabular-nums lg:inline">
      <RollingNumber value={count} numericValue={items.length} />
    </span>}
  </button>;
  const list = <PanelList controls={controls} />;
  if (mobile) {
    const { activeMobileGroup, mobileGroupId, setMobileGroupId } = controls;
    return <Dialog open={open && !preview} onOpenChange={setOpen}>
      <DialogTrigger asChild>{trigger}</DialogTrigger>
      <DialogContent placement="bottom" aria-describedby={undefined} overlayClassName="bg-black/25 backdrop-blur-[8px]"
        className="gap-2 p-4 pt-5 pb-[max(1rem,env(safe-area-inset-bottom))] outline-none">
        <header className="flex items-center justify-between gap-1.5 px-1 pb-0.5">
          {activeMobileGroup ? <>
            <DialogTitle className="sr-only">{t("chat.activePanel.title")}</DialogTitle>
            <button type="button" data-testid="active-dialogues-mobile-back" aria-label={t("chat.activePanel.backToGroups")}
              onClick={() => setMobileGroupId(null)} className={cn(control, "h-8 w-8 text-foreground/80")}>
              <ChevronLeft size={16} aria-hidden />
            </button>
            <h3 className="flex min-w-0 flex-1 items-center gap-1.5 text-sm font-medium text-foreground">
              <GroupIcon group={activeMobileGroup} />
              <span className="min-w-0 truncate">{activeMobileGroup.label}</span>
              <span className="shrink-0 text-xs font-normal tabular-nums text-muted-foreground">{activeMobileGroup.items.length}</span>
            </h3>
          </> : <DialogTitle className="min-w-0 flex-1 truncate px-1 text-sm font-medium text-muted-foreground">
            {t("chat.activePanel.title")}
          </DialogTitle>}
          <ToolbarControls controls={controls} />
        </header>
        <div className="min-h-0 overflow-x-hidden">
          <SlideSwap contentKey={mobileGroupId ?? "root"} direction={mobileGroupId ? 1 : -1} className="flex min-h-0 flex-col">
            {list}
          </SlideSwap>
        </div>
      </DialogContent>
    </Dialog>;
  }
  return <Popover modal={false} open={open} onOpenChange={setOpen}>
    <div className="contents" onPointerLeave={e => {
      if (e.pointerType !== "mouse" || !preview) return;
      if (e.relatedTarget instanceof Element && e.relatedTarget.closest("[data-active-dialogue-submenu]")) return;
      if (submenuGraceActiveRef.current?.({ x: e.clientX, y: e.clientY })) return;
      setOpen(false);
    }}>
      <PopoverTrigger asChild
        onPointerEnter={e => { if (e.pointerType === "mouse" && !open) setPanel({ open: true, preview: true }); }}
        onClick={e => { if (open && preview) { e.preventDefault(); setOpen(true); } }}>{trigger}</PopoverTrigger>
      <PopoverContent ref={popoverRef} align="start" sideOffset={8} collisionPadding={8} aria-label={t("chat.activePanel.title")}
        onOpenAutoFocus={e => { e.preventDefault(); if (!preview) focusPopover(); }}
        onCloseAutoFocus={e => { if (preview) e.preventDefault(); }}
        onInteractOutside={e => {
          if (e.target instanceof Node && (triggerRef.current?.contains(e.target)
            || (e.target instanceof Element && Boolean(e.target.closest("[data-active-dialogue-submenu]"))))) {
            e.preventDefault();
          }
        }}
        onFocusCapture={() => { if (open && preview) setOpen(true); }}
        className={cn(floatingPanelClassName, "liquid-glass-panel group/panel relative max-h-[var(--radix-popover-content-available-height)] overflow-visible data-[state=closed]:pointer-events-none",
          "before:absolute before:inset-x-0 before:h-[8px] data-[side=bottom]:before:bottom-full data-[side=top]:before:top-full")}>
        <header className={cn(floatingPanelHeaderClassName, "ps-2.5")}>
          <DesktopControls controls={controls} />
        </header>
        {list}
      </PopoverContent>
    </div>
  </Popover>;
}
