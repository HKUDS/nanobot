import {
  createContext, useCallback, useContext, useEffect, useId, useLayoutEffect, useMemo, useRef, useState,
  type KeyboardEvent, type MutableRefObject, type PointerEvent as ReactPointerEvent, type ReactNode, type RefObject,
} from "react";
import { createPortal } from "react-dom";
import {
  Check, ChevronLeft, ChevronRight, Columns2, ConversationIcon, ErrorTaskIcon, Eye,
  GripVertical, GroupByIcon, ListFilter, Pin, PinOff, QueuedTaskIcon, WorkspaceIcon,
} from "@/icons";
import { useTranslation } from "react-i18next";

import { SessionHandleLabel } from "@/components/SessionHandleLabel";
import {
  fadingPanelListClassName,
  floatingPanelClassName,
  floatingPanelEmptyClassName,
  floatingPanelFooterClassName,
  floatingPanelHeaderClassName,
  floatingPanelRowClassName,
  floatingPanelTitleClassName,
  useFloatingListEnd,
} from "@/components/ui/floating-surface";
import { Dialog, DialogContent, DialogTitle, DialogTrigger } from "@/components/ui/dialog";
import { DisclosureContent } from "@/components/ui/disclosure";
import {
  DropdownMenu, DropdownMenuContent, DropdownMenuLabel, DropdownMenuRadioGroup, DropdownMenuRadioItem, DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { HoverHint } from "@/components/ui/hover-hint";
import { LoadingRing } from "@/components/ui/loading-ring";
import { RollingNumber, SlideSwap } from "@/components/ui/motion-primitives";
import { Popover, PopoverAnchor, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { useHasOpenSidebarPanel } from "@/components/ui/sidebar-panel";
import { useShellTransitionActive } from "@/components/thread/session-transition";
import type { ActiveDialogue } from "@/hooks/use-active-dialogues";
import { useMediaQuery } from "@/hooks/useMediaQuery";
import { useLiquidGlass } from "@/lib/liquid-glass";
import { cn } from "@/lib/utils";
import {
  buildActiveDialogueGroups, countActiveFilters, createSubmenuGraceArea, EMPTY_ACTIVE_DIALOGUE_FILTER,
  filterActiveDialogues, getActiveDialogueFilterFacets, isPointInPolygon, toggleFilterValue,
  type ActiveDialogueFilter, type ActiveDialogueGroup, type ActiveDialogueStatus, type ProjectActivity, type SubmenuGraceIntent, type SubmenuSide,
} from "./active-panel-model";
import {
  readPanelPreferences, useCanFloatPanel, usePanelPosition, writePanelPreferences,
  type ActiveDialogueGroupBy, type PanelPoint, type PanelPreferences,
} from "./active-panel-position";

import "./active-dialogues-panel.css";

export interface ActiveDialoguesPanelProps {
  items: readonly ActiveDialogue[];
  activeKey?: string | null;
  visibleKeys?: ReadonlySet<string>;
  allowAutoPin?: boolean;
  onSelectSession(key: string): void;
  onTogglePinTopic?(key: string, pinned: boolean): void;
  onOpenOverview?: () => void;
  onPinnedChange?: (pinned: boolean) => void;
  mobile: boolean;
}

type Actions = Pick<ActiveDialoguesPanelProps, "items" | "activeKey" | "visibleKeys" | "onSelectSession" | "onTogglePinTopic" | "onOpenOverview">;
type ToolbarMenuKind = "group" | "filter" | null;
type ViewControls = {
  allItems: readonly ActiveDialogue[];
  filteredItems: readonly ActiveDialogue[];
  groupBy: ActiveDialogueGroupBy;
  setGroupBy(groupBy: ActiveDialogueGroupBy): void;
  filter: ActiveDialogueFilter;
  toggleStatus(status: ActiveDialogueStatus): void;
  toggleProject(projectKey: string): void;
  clearFilters(): void;
  groups: readonly ActiveDialogueGroup[];
  splitTabKeys: ReadonlySet<string>;
  activeToolbarMenu: ToolbarMenuKind;
  setActiveToolbarMenu(menu: ToolbarMenuKind): void;
  onAdoptPreview?: () => void;
  onPreviewLeave?: () => void;
  submenuGraceActiveRef?: MutableRefObject<((point: { x: number; y: number }) => boolean) | null>;
  panelRef?: RefObject<HTMLElement | null>;
  triggerRef?: RefObject<HTMLButtonElement | null>;
};
const control = "host-no-drag inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-control text-muted-foreground transition-colors hover:bg-foreground/[0.055] hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring";
const hiddenScroll = "overflow-y-auto overscroll-contain [scrollbar-width:none] [&::-webkit-scrollbar]:hidden";
const submenuSurface = "liquid-glass-panel host-no-drag relative z-50 w-[16.5rem] max-w-[calc(100vw-1rem)] overflow-visible rounded-floating p-1.5 text-popover-foreground before:absolute before:inset-y-0 before:w-[14px] data-[side=right]:before:right-full data-[side=left]:before:left-full";

const panelRow =
  "group/row host-no-drag flex w-full items-center justify-between gap-2.5 rounded-control px-2.5 py-1.5 text-start transition-colors hover:bg-foreground/[0.045] focus-visible:bg-foreground/[0.06] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring";
const metaEmphasis =
  "transition-opacity duration-150 media-hover:opacity-75 media-hover:group-hover/panel:opacity-90 media-hover:group-hover/row:opacity-100 media-hover:group-focus-visible/row:opacity-100";

function StatusSymbol({ reason }: { reason: ActiveDialogueStatus }) {
  if (reason === "running") return <LoadingRing className="h-3 w-3 text-foreground/65" />;
  if (reason === "recovery") return <ErrorTaskIcon className="h-3.5 w-3.5 text-amber-600 dark:text-amber-400" aria-hidden />;
  if (reason === "queued") return <QueuedTaskIcon className="h-3.5 w-3.5 text-muted-foreground/70" aria-hidden />;
  if (reason === "updated") {
    return (
      <svg viewBox="0 0 16 16" fill="none" className="h-3.5 w-3.5 text-[#d97742] dark:text-[#ea8c55]" aria-hidden>
        <circle cx="8" cy="8" r="5.65" stroke="currentColor" strokeWidth="1.25" strokeOpacity="0.28" />
        <circle cx="8" cy="8" r="2.55" fill="currentColor" />
      </svg>
    );
  }
  if (reason === "pinned") return <Pin className="h-3.5 w-3.5 text-muted-foreground/75" aria-hidden />;
  if (reason === "recent") return <ConversationIcon className="h-3.5 w-3.5 text-muted-foreground/75" aria-hidden />;
  return <Eye className="h-3.5 w-3.5 text-muted-foreground/65" aria-hidden />;
}

function StatusGlyph({ reason }: { reason: ActiveDialogue["reason"] }) {
  const { t } = useTranslation();
  if (reason === "pinned" || reason === "recent" || reason === "viewed") return null;
  const label = t(`chat.activePanel.${reason}`);
  return (
    <HoverHint content={label} side="left">
      <span role="img" aria-label={label} className="inline-flex h-4 w-4 shrink-0 items-center justify-center">
        <StatusSymbol reason={reason} />
      </span>
    </HoverHint>
  );
}

function TopicPinButton({ topicKey, pinned, mobile, tabIndex, onToggle }: {
  topicKey: string; pinned: boolean; mobile: boolean; tabIndex?: 0; onToggle(): void;
}) {
  const { t } = useTranslation();
  const label = t(pinned ? "chat.activePanel.unpinTopic" : "chat.activePanel.pinTopic");
  return (
    <HoverHint content={label} side="left" enabled={!mobile}>
      <button
        type="button"
        tabIndex={tabIndex}
        data-testid={`active-dialogue-pin-${topicKey}`}
        aria-label={label}
        aria-pressed={pinned}
        onPointerDown={(e) => e.stopPropagation()}
        onClick={(e) => { e.stopPropagation(); onToggle(); }}
        className={cn(
          "host-no-drag absolute end-1 top-1/2 inline-flex -translate-y-1/2 shrink-0 items-center justify-center rounded-control transition-[opacity,color,background-color] duration-150 motion-reduce:transition-none focus-visible:opacity-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
          mobile ? "h-7 w-7" : "h-6 w-6",
          pinned
            ? "text-foreground/60 hover:bg-foreground/[0.08] hover:text-foreground"
            : cn("text-muted-foreground/55 hover:bg-foreground/[0.08] hover:text-foreground",
              !mobile && "media-hover:opacity-0 media-hover:group-hover/row:opacity-100 media-hover:group-focus-within/row:opacity-100"),
        )}
      >
        <Pin size={12.5} fill={pinned ? "currentColor" : "none"} aria-hidden />
      </button>
    </HoverHint>
  );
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
  if (group.kind === "status") {
    return (
      <span className="inline-flex h-4 w-4 shrink-0 items-center justify-center" aria-hidden>
        <StatusSymbol reason={group.status} />
      </span>
    );
  }
  const attentionLabel = group.isGeneral
    ? (group.needsAttention ? t("chat.activePanel.recovery") : undefined)
    : (group.activity ? t(`chat.activePanel.${group.activity}`) : undefined);
  return (
    <span
      role={attentionLabel ? "img" : undefined}
      aria-label={attentionLabel}
      aria-hidden={attentionLabel ? undefined : true}
      className="inline-flex h-4 w-4 shrink-0 items-center justify-center"
    >
      <ProjectGroupGlyph isGeneral={group.isGeneral} needsAttention={group.needsAttention} activity={group.activity} />
    </span>
  );
}

function FilterSection({ title, options }: {
  title: string;
  options: readonly { id: string; label: string; count: number; checked: boolean; icon: ReactNode; onToggle(): void }[];
}) {
  if (!options.length) return null;
  return (
    <div role="group" aria-label={title} className="space-y-0.5">
      <div className="px-2 py-0.5 text-[11px] font-medium text-muted-foreground/80">{title}</div>
      {options.map((opt) => (
        <button key={opt.id} type="button" role="checkbox" aria-checked={opt.checked} onClick={opt.onToggle}
          className={cn(
            "glass-item host-no-drag flex min-h-7 [@media(pointer:coarse)]:min-h-10 w-full items-center gap-2 rounded-control px-2 py-1 text-start text-[12.5px] transition-colors hover:bg-foreground/[0.055] focus-visible:bg-foreground/[0.06] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
            opt.checked ? "bg-foreground/[0.05] font-medium text-foreground" : "text-foreground/80 hover:text-foreground",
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
        </button>
      ))}
    </div>
  );
}

function ToolbarControls({ controls, tabIndex, mobile = false, showGroupBy = true }: {
  controls: ViewControls; tabIndex?: 0; mobile?: boolean; showGroupBy?: boolean;
}) {
  const { t } = useTranslation();
  const groupOpen = controls.activeToolbarMenu === "group";
  const filterOpen = controls.activeToolbarMenu === "filter";
  const filterMenuRef = useRef<HTMLDivElement>(null);
  useLiquidGlass(filterMenuRef, { rim: "diagonal", refract: true, enabled: filterOpen });

  const filterCount = countActiveFilters(controls.filter);
  const facets = useMemo(
    () => getActiveDialogueFilterFacets(controls.allItems, controls.filter, t("chat.groups.all")),
    [controls.allItems, controls.filter, t],
  );
  const groupDim = controls.groupBy === "status" ? t("chat.activePanel.groupByStatus")
    : controls.groupBy === "project" ? t("chat.activePanel.groupByProject") : null;
  const groupLabel = groupDim ? t("chat.activePanel.groupByActive", { dimension: groupDim }) : t("chat.activePanel.groupBy");
  const filterLabel = filterCount > 0 ? t("chat.activePanel.filterActive", { count: filterCount }) : t("chat.activePanel.filter");
  const sizeClass = mobile ? "h-8 w-8" : undefined;

  const toggleMenu = (kind: Exclude<ToolbarMenuKind, null>, next: boolean) => {
    if (next) { controls.setActiveToolbarMenu(kind); controls.onAdoptPreview?.(); }
    else if (controls.activeToolbarMenu === kind) controls.setActiveToolbarMenu(null);
  };

  return (
    <div className="host-no-drag flex shrink-0 items-center gap-0.5">
      {showGroupBy && (
        <DropdownMenu modal={false} open={groupOpen} onOpenChange={(next) => toggleMenu("group", next)}>
          <HoverHint content={groupLabel} enabled={!groupOpen}>
            <DropdownMenuTrigger asChild>
              <button type="button" tabIndex={tabIndex} data-testid="active-dialogues-group-trigger"
                data-active={controls.groupBy !== "none" ? "true" : undefined} data-group-by={controls.groupBy}
                aria-label={groupLabel} onPointerDown={(e) => e.stopPropagation()} className={cn(control, sizeClass, "relative",
                  controls.groupBy !== "none" && "bg-foreground/[0.08] text-foreground hover:bg-foreground/[0.11]")}>
                <GroupByIcon size={13.5} aria-hidden />
                {controls.groupBy !== "none" && <span aria-hidden className="pointer-events-none absolute right-[2px] top-[2px] h-[5px] w-[5px] rounded-full bg-foreground/75 motion-safe:animate-in motion-safe:fade-in-0 motion-safe:zoom-in-50 motion-safe:duration-150" />}
              </button>
            </DropdownMenuTrigger>
          </HoverHint>
          <DropdownMenuContent align="end" sideOffset={6} collisionPadding={8} data-active-dialogue-submenu=""
            data-testid="active-dialogues-group-menu" className="min-w-[9.5rem]">
            <DropdownMenuLabel>{t("chat.activePanel.groupBy")}</DropdownMenuLabel>
            <DropdownMenuRadioGroup value={controls.groupBy} onValueChange={(v) => {
              if (v === "none" || v === "status" || v === "project") controls.setGroupBy(v);
            }}>
              <DropdownMenuRadioItem indicatorPosition="end" value="none">{t("chat.activePanel.groupNone")}</DropdownMenuRadioItem>
              <DropdownMenuRadioItem indicatorPosition="end" value="status">{t("chat.activePanel.groupByStatus")}</DropdownMenuRadioItem>
              <DropdownMenuRadioItem indicatorPosition="end" value="project">{t("chat.activePanel.groupByProject")}</DropdownMenuRadioItem>
            </DropdownMenuRadioGroup>
          </DropdownMenuContent>
        </DropdownMenu>
      )}

      <Popover modal={false} open={filterOpen} onOpenChange={(next) => toggleMenu("filter", next)}>
        <HoverHint content={filterLabel} enabled={!filterOpen}>
          <PopoverTrigger asChild>
            <button type="button" tabIndex={tabIndex} data-testid="active-dialogues-filter-trigger"
              data-active={filterCount > 0 ? "true" : undefined} data-filter-count={filterCount || undefined}
              aria-label={filterLabel} onPointerDown={(e) => e.stopPropagation()} className={cn(control, sizeClass, "relative",
                filterCount > 0 && "bg-[#d97742]/14 text-[#b85620] hover:bg-[#d97742]/20 hover:text-[#9f4716] dark:bg-[#ea8c55]/18 dark:text-[#f29e6d] dark:hover:bg-[#ea8c55]/24 dark:hover:text-[#f7b187]")}>
              <ListFilter size={13.5} aria-hidden />
              {filterCount > 0 && <span aria-hidden className="pointer-events-none absolute right-[2px] top-[2px] h-[5px] w-[5px] rounded-full bg-[#d97742] dark:bg-[#ea8c55] motion-safe:animate-in motion-safe:fade-in-0 motion-safe:zoom-in-50 motion-safe:duration-150" />}
            </button>
          </PopoverTrigger>
        </HoverHint>
        <PopoverContent ref={filterMenuRef} align="end" sideOffset={6} collisionPadding={8} data-active-dialogue-submenu=""
          data-testid="active-dialogues-filter-menu" aria-label={t("chat.activePanel.filter")}
          className="liquid-glass-panel host-no-drag z-50 w-[15rem] max-w-[calc(100vw-1rem)] p-1.5 text-popover-foreground">
          <div className="mb-1 flex items-center justify-between gap-2 border-b border-foreground/[0.08] px-2 pb-1.5 pt-0.5">
            <span className="text-[11.5px] font-semibold text-muted-foreground">{t("chat.activePanel.filter")}</span>
            {filterCount > 0 && (
              <button type="button" onClick={controls.clearFilters}
                className="host-no-drag rounded-control px-1.5 py-0.5 text-[11.5px] font-medium text-muted-foreground transition-colors hover:bg-foreground/[0.06] hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">
                {t("chat.activePanel.clearFilters")}
              </button>
            )}
          </div>
          {!facets.statusOptions.length && !facets.projectOptions.length ? (
            <p className="px-2 py-2 text-xs text-muted-foreground">{t("chat.activePanel.empty")}</p>
          ) : (
            <div className={cn("max-h-[min(26rem,65dvh)] space-y-1.5", hiddenScroll)}>
              <FilterSection title={t("chat.activePanel.status")} options={facets.statusOptions.map((o) => ({
                id: o.status, label: t(`chat.activePanel.${o.status}`), count: o.count,
                checked: controls.filter.statuses.includes(o.status),
                icon: <StatusSymbol reason={o.status} />, onToggle: () => controls.toggleStatus(o.status),
              }))} />
              {facets.statusOptions.length > 0 && facets.projectOptions.length > 0 && (
                <div className="mx-1 border-t border-foreground/[0.08]" role="separator" />
              )}
              <FilterSection title={t("chat.activePanel.project")} options={facets.projectOptions.map((o) => ({
                id: o.key || "__general__", label: o.label, count: o.count,
                checked: controls.filter.projects.includes(o.key),
                icon: <ProjectGroupGlyph isGeneral={o.isGeneral} />,
                onToggle: () => controls.toggleProject(o.key),
              }))} />
            </div>
          )}
        </PopoverContent>
      </Popover>
    </div>
  );
}

const REASON_PRIORITY: Record<ActiveDialogue["reason"], number> = {
  recovery: 6,
  running: 5,
  queued: 4,
  updated: 3,
  pinned: 2,
  recent: 1,
  viewed: 0,
};

type PanelEntry =
  | { kind: "single"; item: ActiveDialogue }
  | { kind: "group"; tabKey: string; title: string; items: ActiveDialogue[]; reason: ActiveDialogue["reason"] };

function groupActiveDialogues(items: readonly ActiveDialogue[]): PanelEntry[] {
  const counts = new Map<string, number>();
  for (const item of items) {
    if (item.workbenchTabKey) counts.set(item.workbenchTabKey, (counts.get(item.workbenchTabKey) ?? 0) + 1);
  }
  const entries: PanelEntry[] = [];
  const groups = new Map<string, Extract<PanelEntry, { kind: "group" }>>();
  for (const item of items) {
    const tabKey = item.workbenchTabKey;
    if (!tabKey || (counts.get(tabKey) ?? 0) < 2) {
      entries.push({ kind: "single", item });
      continue;
    }
    const existing = groups.get(tabKey);
    if (existing) {
      existing.items.push(item);
      if (REASON_PRIORITY[item.reason] > REASON_PRIORITY[existing.reason]) {
        existing.reason = item.reason;
      }
      continue;
    }
    const group: Extract<PanelEntry, { kind: "group" }> = {
      kind: "group",
      tabKey,
      title: item.workbenchTabTitle || item.title,
      items: [item],
      reason: item.reason,
    };
    groups.set(tabKey, group);
    entries.push(group);
  }
  return entries;
}

function GroupCascadingRow({
  entry,
  activeKey,
  visibleKeys,
  onSelectSession,
  onTogglePinTopic,
  tabIndex,
  mobile,
  suspendSubmenus = false,
}: {
  entry: Extract<PanelEntry, { kind: "group" }>;
  activeKey?: string | null;
  visibleKeys?: ReadonlySet<string>;
  onSelectSession(key: string): void;
  onTogglePinTopic?(key: string, pinned: boolean): void;
  tabIndex?: 0;
  mobile: boolean;
  suspendSubmenus?: boolean;
}) {
  const { t } = useTranslation();
  const coarsePointer = useMediaQuery("(pointer: coarse)");
  const [open, setOpen] = useState(false);
  const rowRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const focusFirstRef = useRef(false);
  const returnFocusRef = useRef(false);
  const submenuRef = useRef<HTMLDivElement>(null);
  useLiquidGlass(submenuRef, { rim: "diagonal", refract: true, enabled: !mobile && open });
  const closeTimer = useRef<number | null>(null);
  const cancelClose = () => {
    if (closeTimer.current !== null) {
      window.clearTimeout(closeTimer.current);
      closeTimer.current = null;
    }
  };
  const scheduleClose = () => {
    cancelClose();
    closeTimer.current = window.setTimeout(() => setOpen(false), 120);
  };
  useEffect(() => cancelClose, []);
  useEffect(() => { if (suspendSubmenus) { cancelClose(); setOpen(false); } }, [suspendSubmenus]);

  const anchor = entry.items[0];
  const activeChild = entry.items.find((item) => item.key === activeKey);
  const isVisible = entry.items.some((item) => Boolean(visibleKeys?.has(item.key)));
  const isActive = Boolean(activeChild);
  const hasPinned = entry.items.some((item) => Boolean(item.pinned));
  const targetKey = activeChild?.key ?? anchor.key;
  const paneCountLabel = t("workbench.paneCount", { count: entry.items.length });

  const renderChildButton = (child: ActiveDialogue) => {
    const childActive = activeKey !== undefined ? child.key === activeKey : false;
    const childVisible = Boolean(visibleKeys?.has(child.key));
    const childPinned = Boolean(child.pinned);
    const canPin = Boolean(onTogglePinTopic) && child.pinnable !== false;
    return (
      <div key={child.key} className="group/row relative">
        <button
          type="button"
          data-active-dialogue-item=""
          aria-current={childActive ? "page" : undefined}
          data-pane-state={childActive ? "active" : childVisible ? "visible" : undefined}
          className={cn(
            "host-no-drag flex min-h-8 w-full items-center gap-2 rounded-control px-2.5 py-1.5 text-start text-[13px] leading-[1.35] transition-colors focus-visible:bg-foreground/[0.06] focus-visible:outline-none",
            canPin && (mobile ? "pe-9" : "pe-8"),
            childActive
              ? "bg-foreground/[0.06] font-medium text-foreground"
              : "text-foreground/80 group-hover/row:bg-foreground/[0.055] group-hover/row:text-foreground",
          )}
          onClick={() => {
            setOpen(false);
            onSelectSession(child.key);
          }}
        >
          {child.handle ? (
            <SessionHandleLabel id={child.handle.id} className="max-w-20 shrink-0 truncate font-mono text-[11px] font-normal">
              @{child.handle.name}
            </SessionHandleLabel>
          ) : null}
          <span className="min-w-0 flex-1 truncate">{child.title}</span>
          <StatusGlyph reason={child.reason} />
          {childActive ? <Check className="h-3.5 w-3.5 shrink-0 text-foreground/85" aria-hidden /> : null}
        </button>
        {canPin && (
          <TopicPinButton topicKey={child.key} pinned={childPinned} mobile={mobile} tabIndex={tabIndex}
            onToggle={() => onTogglePinTopic?.(child.key, !childPinned)} />
        )}
      </div>
    );
  };

  if (mobile) {
    return (
      <li>
        <div className={cn(
          "flex items-center rounded-control transition-colors",
          isActive && !open ? "bg-foreground/[0.055] text-foreground" : "text-foreground/85",
        )}>
          <button
            type="button"
            tabIndex={tabIndex}
            data-active-dialogue-item=""
            aria-current={isActive ? "page" : undefined}
            data-pane-state={isActive ? "active" : isVisible ? "visible" : undefined}
            className="host-no-drag flex min-w-0 flex-1 items-center justify-between gap-2 rounded-control px-2.5 py-1.5 text-start focus-visible:outline-none"
            onClick={() => onSelectSession(targetKey)}
          >
            <span className="flex min-w-0 flex-1 flex-col gap-0.5">
              <span className={cn("block truncate text-[13px] leading-[1.35]", isActive ? "font-medium text-foreground" : "font-normal")}>
                {entry.title}
              </span>
              <span className="flex min-w-0 items-center gap-1.5 text-[11.5px] leading-[1.3] text-muted-foreground/65">
                <Columns2 className="h-3 w-3 shrink-0" aria-hidden />
                <span>{paneCountLabel}</span>
              </span>
            </span>
            <span className="flex shrink-0 items-center gap-1.5">
              {hasPinned && <Pin size={12} fill="currentColor" className="shrink-0 text-foreground/55" aria-hidden />}
              <StatusGlyph reason={entry.reason} />
            </span>
          </button>
          <button
            type="button"
            aria-expanded={open}
            aria-label={t("workbench.panesInTab", { title: entry.title })}
            onClick={() => setOpen((current) => !current)}
            className="host-no-drag mr-1 inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-control text-muted-foreground/75 transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          >
            <ChevronRight className={cn("h-3.5 w-3.5 transition-transform duration-150 ease-out motion-reduce:transition-none", open && "rotate-90")} aria-hidden />
          </button>
        </div>
        <DisclosureContent open={open} className="mt-0.5 mb-1 ml-3.5 space-y-0.5 pl-2">
          {entry.items.map(renderChildButton)}
        </DisclosureContent>
      </li>
    );
  }

  const onSubmenuKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key === "ArrowLeft" || event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      returnFocusRef.current = true;
      setOpen(false);
    } else if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      const buttons = Array.from(
        listRef.current?.querySelectorAll<HTMLButtonElement>("button[data-active-dialogue-item]") ?? [],
      );
      if (!buttons.length) return;
      event.preventDefault();
      const index = buttons.indexOf(document.activeElement as HTMLButtonElement);
      buttons[(index + (event.key === "ArrowDown" ? 1 : -1) + buttons.length) % buttons.length]?.focus();
    }
  };

  return (
    <li>
      <Popover modal={false} open={open} onOpenChange={setOpen}>
        <PopoverAnchor asChild>
          <div
            ref={rowRef}
            className={cn(
              "group/row relative flex items-center rounded-control transition-colors",
              isActive ? "bg-foreground/[0.06] text-foreground" : "text-foreground/85 hover:text-foreground",
              open && !isActive && "bg-foreground/[0.045]",
            )}
            onPointerEnter={(event) => {
              if (event.pointerType === "mouse" && !suspendSubmenus) {
                cancelClose();
                setOpen(true);
              }
            }}
            onPointerLeave={(event) => {
              if (event.pointerType === "mouse") scheduleClose();
            }}
          >
            <button
              ref={triggerRef}
              type="button"
              tabIndex={tabIndex}
              data-active-dialogue-item=""
              data-testid={`active-dialogue-group-${entry.tabKey}`}
              aria-haspopup="menu"
              aria-expanded={open}
              aria-current={isActive ? "page" : undefined}
              data-pane-state={isActive ? "active" : isVisible ? "visible" : undefined}
              className={cn(
                panelRow,
                coarsePointer ? "min-w-0 flex-1 hover:bg-transparent" : "",
                !coarsePointer && (isActive ? "bg-transparent text-foreground" : "text-foreground/85 hover:text-foreground"),
              )}
              onKeyDown={(event) => {
                if (event.key === "ArrowRight") {
                  event.preventDefault();
                  event.stopPropagation();
                  cancelClose();
                  if (open) {
                    listRef.current?.querySelector<HTMLButtonElement>("button[data-active-dialogue-item]")?.focus();
                  } else {
                    focusFirstRef.current = true;
                    setOpen(true);
                  }
                } else if (event.key === "Escape" && open) {
                  event.preventDefault();
                  event.stopPropagation();
                  setOpen(false);
                }
              }}
              onClick={() => {
                setOpen(false);
                onSelectSession(targetKey);
              }}
            >
              <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                <span
                  className={cn(
                    "block truncate text-[13px] leading-[1.35]",
                    isActive ? "font-medium text-foreground" : "font-normal",
                  )}
                >
                  {entry.title}
                </span>
                <span className="flex min-w-0 items-center gap-1.5 text-[11.5px] leading-[1.3] text-muted-foreground/65">
                  <Columns2 className={cn("h-3 w-3 shrink-0", metaEmphasis)} aria-hidden />
                  <span className={cn("shrink-0", metaEmphasis)}>{paneCountLabel}</span>
                  {anchor.handle ? (
                    <SessionHandleLabel id={anchor.handle.id} className="min-w-0 truncate font-normal">
                      @{anchor.handle.name}
                    </SessionHandleLabel>
                  ) : null}
                </span>
              </span>
              <span className="flex shrink-0 items-center gap-1">
                {hasPinned && <Pin size={12} fill="currentColor" className="shrink-0 text-foreground/55" aria-hidden />}
                <StatusGlyph reason={entry.reason} />
                {!coarsePointer && (
                  <ChevronRight className="h-3.5 w-3.5 text-muted-foreground/65 transition-transform duration-150 [transition-timing-function:cubic-bezier(0.22,1,0.36,1)] motion-safe:group-hover/row:translate-x-0.5 motion-reduce:transition-none" aria-hidden />
                )}
              </span>
            </button>
            {coarsePointer ? (
              <button
                type="button"
                aria-expanded={open}
                aria-label={open
                  ? t("chat.activePanel.collapseGroup", { title: entry.title })
                  : t("chat.activePanel.expandGroup", { title: entry.title })}
                onClick={(event) => {
                  event.stopPropagation();
                  cancelClose();
                  setOpen((current) => !current);
                }}
                className="host-no-drag mr-1 inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-control text-muted-foreground/75 transition-colors hover:bg-foreground/[0.06] hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              >
                <ChevronRight
                  className={cn(
                    "h-3.5 w-3.5 transition-transform duration-150 ease-out motion-reduce:transition-none",
                    open && "rotate-90",
                  )}
                  aria-hidden
                />
              </button>
            ) : null}
          </div>
        </PopoverAnchor>
        <PopoverContent
          ref={submenuRef}
          side="right"
          align="start"
          alignOffset={-6}
          sideOffset={14}
          collisionPadding={8}
          data-active-dialogue-submenu=""
          data-testid={`active-dialogue-group-menu-${entry.tabKey}`}
          onPointerDownOutside={(event) => {
            if (rowRef.current?.contains(event.target as Node)) event.preventDefault();
          }}
          onOpenAutoFocus={(event) => {
            event.preventDefault();
            if (focusFirstRef.current) {
              focusFirstRef.current = false;
              listRef.current?.querySelector<HTMLButtonElement>("button[data-active-dialogue-item]")?.focus();
            }
          }}
          onCloseAutoFocus={(event) => {
            event.preventDefault();
            if (returnFocusRef.current) {
              returnFocusRef.current = false;
              triggerRef.current?.focus({ preventScroll: true });
            }
          }}
          onKeyDown={onSubmenuKeyDown}
          onPointerEnter={(event) => {
            if (event.pointerType === "mouse") cancelClose();
          }}
          onPointerLeave={(event) => {
            if (event.pointerType === "mouse") scheduleClose();
          }}
          className={cn(
            "liquid-glass-panel host-no-drag relative z-50 w-[16.5rem] overflow-visible rounded-floating p-1.5 text-popover-foreground",
            "before:absolute before:inset-y-0 before:w-[14px] data-[side=right]:before:right-full data-[side=left]:before:left-full",
          )}
        >
          <div ref={listRef} className="space-y-0.5">
            {entry.items.map(renderChildButton)}
          </div>
        </PopoverContent>
      </Popover>
    </li>
  );
}

type ListProps = Actions & { tabIndex?: 0; mobile?: boolean };

function PanelEntries({
  items, activeKey, visibleKeys, onSelectSession, onTogglePinTopic, tabIndex, mobile = false,
  hideProject = false, hideStatus = false, foldSplitGroups = true, splitTabKeys, suspendSubmenus = false,
}: ListProps & { hideProject?: boolean; hideStatus?: boolean; foldSplitGroups?: boolean; splitTabKeys?: ReadonlySet<string>; suspendSubmenus?: boolean }) {
  const entries = useMemo(
    () => (foldSplitGroups ? groupActiveDialogues(items) : items.map((item): PanelEntry => ({ kind: "single", item }))),
    [foldSplitGroups, items],
  );
  const isEntryPinned = (entry: PanelEntry) =>
    entry.kind === "group" ? entry.items.some((item) => Boolean(item.pinned)) : Boolean(entry.item.pinned);
  return <>
    {entries.flatMap((entry, index) => {
      const separator = index > 0 && isEntryPinned(entries[index - 1]) && !isEntryPinned(entry)
        ? [<li key="pin-separator" role="separator" aria-hidden="true" className="!my-1 mx-2 border-t border-foreground/[0.07]" />]
        : [];
      if (entry.kind === "group") {
        return [...separator, (
          <GroupCascadingRow
            key={entry.tabKey}
            entry={entry}
            activeKey={activeKey}
            visibleKeys={visibleKeys}
            onSelectSession={onSelectSession}
            onTogglePinTopic={onTogglePinTopic}
            tabIndex={tabIndex}
            mobile={mobile}
            suspendSubmenus={suspendSubmenus}
          />
        )];
      }
      const { key, title, handle, projectName, reason, workbenchTabKey } = entry.item;
      const pinned = Boolean(entry.item.pinned);
      const canPin = Boolean(onTogglePinTopic) && entry.item.pinnable !== false;
      const isVisible = Boolean(visibleKeys?.has(key));
      const isActive = activeKey !== undefined
        ? key === activeKey
        : isVisible && visibleKeys?.size === 1;
      const inSplit = Boolean(!foldSplitGroups && workbenchTabKey && splitTabKeys?.has(workbenchTabKey));
      const hasMeta = Boolean((!hideProject && projectName) || handle || inSplit);
      return [...separator, <li key={key} className="group/row relative">
        <button
          type="button"
          tabIndex={tabIndex}
          data-active-dialogue-item=""
          aria-current={isActive ? "page" : undefined}
          data-pane-state={isActive ? "active" : isVisible ? "visible" : undefined}
          className={cn(
            panelRow,
            canPin && (mobile ? "pe-9" : "pe-8"),
            isActive
              ? "bg-foreground/[0.06] text-foreground"
              : "text-foreground/85 group-hover/row:bg-foreground/[0.045] group-hover/row:text-foreground",
          )}
          onClick={() => onSelectSession(key)}
        >
          <span className="flex min-w-0 flex-1 flex-col gap-0.5">
            <span
              className={cn(
                "block truncate text-[13px] leading-[1.35]",
                isActive ? "font-medium text-foreground" : "font-normal",
              )}
            >
              {title}
            </span>
            {hasMeta && (
              <span className="flex min-w-0 items-center gap-2 text-[11.5px] leading-[1.3] text-muted-foreground/65">
                {inSplit && <Columns2 className={cn("h-3 w-3 shrink-0", metaEmphasis)} aria-hidden />}
                {!hideProject && projectName && <span className={cn("min-w-0 truncate", metaEmphasis)}>{projectName}</span>}
                {handle && <SessionHandleLabel id={handle.id} className="shrink-0 font-normal">@{handle.name}</SessionHandleLabel>}
              </span>
            )}
          </span>
          {!hideStatus && <StatusGlyph reason={reason} />}
        </button>
        {canPin && (
          <TopicPinButton topicKey={key} pinned={pinned} mobile={mobile} tabIndex={tabIndex}
            onToggle={() => onTogglePinTopic?.(key, !pinned)} />
        )}
      </li>];
    })}
  </>;
}

function GroupRowSummary({ group }: { group: ActiveDialogueGroup }) {
  return <>
    <GroupIcon group={group} />
    <span className="min-w-0 flex-1 truncate">{group.label}</span>
    <span className="shrink-0 text-xs font-normal tabular-nums text-muted-foreground">{group.items.length}</span>
    <span className="inline-flex h-4 w-4 shrink-0 items-center justify-center" aria-hidden>
      <ChevronRight className="h-3.5 w-3.5 text-muted-foreground/65 transition-transform duration-150 [transition-timing-function:cubic-bezier(0.22,1,0.36,1)] motion-safe:group-hover/row:translate-x-0.5 motion-reduce:transition-none" aria-hidden />
    </span>
  </>;
}

function useDimensionSubmenu(controls: ViewControls) {
  const [openGroup, setOpenGroup] = useState<{ id: string; focusFirst: boolean; pinnedOpen: boolean } | null>(null);
  const ctrlRef = useRef(controls);
  ctrlRef.current = controls;
  const openRef = useRef(openGroup);
  openRef.current = openGroup;
  const hoveredRef = useRef<string | null>(null);
  const lastPointRef = useRef<{ x: number; y: number } | null>(null);
  const graceRef = useRef<{ intent: SubmenuGraceIntent; lastX: number; cleanup(): void } | null>(null);
  const timers = useRef<{ close: number | null; grace: number | null }>({ close: null, grace: null });

  const clearTimer = (key: keyof typeof timers.current) => {
    if (timers.current[key] !== null) { window.clearTimeout(timers.current[key]!); timers.current[key] = null; }
  };
  const clearGrace = useCallback(() => { clearTimer("grace"); graceRef.current?.cleanup(); graceRef.current = null; }, []);
  const clearAll = useCallback(() => { clearGrace(); clearTimer("close"); }, [clearGrace]);

  const isInsidePanel = (target: Node | null, includeSubmenu = false) => Boolean(target && (
    ctrlRef.current.panelRef?.current?.contains(target)
    || ctrlRef.current.triggerRef?.current?.contains(target)
    || (includeSubmenu && target instanceof Element && target.closest("[data-active-dialogue-submenu]"))
  ));

  const scheduleClose = (closePreview = false) => {
    clearTimer("close");
    timers.current.close = window.setTimeout(() => {
      setOpenGroup(null);
      if (closePreview) ctrlRef.current.onPreviewLeave?.();
    }, 140);
  };

  const openNow = (id: string, opts: { focusFirst: boolean; pinnedOpen: boolean }) => { clearAll(); setOpenGroup({ id, ...opts }); };
  const closeNow = (id: string) => { clearAll(); setOpenGroup((c) => (c?.id === id ? null : c)); };

  const startGrace = (intent: SubmenuGraceIntent, exitX: number, submenuEl: HTMLDivElement) => {
    clearGrace();
    const finish = (fromOutside = false) => {
      const hovered = hoveredRef.current;
      clearGrace();
      if (hovered && hovered !== intent.groupId) setOpenGroup({ id: hovered, focusFirst: false, pinnedOpen: false });
      else if (!hovered) scheduleClose(fromOutside && Boolean(ctrlRef.current.onPreviewLeave));
    };
    const armDwell = () => { clearTimer("grace"); timers.current.grace = window.setTimeout(() => finish(true), 120); };
    armDwell();

    const onMove = (e: PointerEvent) => {
      if (e.pointerType !== "mouse" || !graceRef.current) return;
      const target = e.target instanceof Node ? e.target : null;
      if (target && submenuEl.contains(target)) { clearGrace(); clearTimer("close"); return; }
      const dx = e.clientX - graceRef.current.lastX;
      graceRef.current.lastX = e.clientX;
      if (!isPointInPolygon({ x: e.clientX, y: e.clientY }, intent.area)) { finish(!isInsidePanel(target)); return; }
      if (intent.side === "right" ? dx > 0 : dx < 0) armDwell();
      else if (intent.side === "right" ? dx < 0 : dx > 0) finish(false);
    };
    const onExit = () => finish(true);
    document.addEventListener("pointermove", onMove);
    document.documentElement.addEventListener("pointerleave", onExit);
    window.addEventListener("blur", onExit);
    graceRef.current = {
      intent, lastX: exitX,
      cleanup: () => {
        document.removeEventListener("pointermove", onMove);
        document.documentElement.removeEventListener("pointerleave", onExit);
        window.removeEventListener("blur", onExit);
      },
    };
  };

  const onTriggerMove = (groupId: string, e: ReactPointerEvent<HTMLButtonElement>) => {
    if (ctrlRef.current.activeToolbarMenu !== null) return;
    hoveredRef.current = groupId;
    if (openRef.current?.id === groupId) {
      lastPointRef.current = { x: e.clientX, y: e.clientY };
      clearAll();
      return;
    }
    const grace = graceRef.current;
    if (grace && grace.intent.groupId !== groupId) {
      const notAway = grace.intent.side === "right" ? e.clientX >= grace.lastX : e.clientX <= grace.lastX;
      if (notAway && isPointInPolygon({ x: e.clientX, y: e.clientY }, grace.intent.area)) return;
      clearGrace();
    }
    lastPointRef.current = { x: e.clientX, y: e.clientY };
    openNow(groupId, { focusFirst: false, pinnedOpen: false });
  };

  const onTriggerLeave = (groupId: string, e: ReactPointerEvent<HTMLButtonElement>, submenuEl: HTMLDivElement | null) => {
    if (hoveredRef.current === groupId) hoveredRef.current = null;
    const current = openRef.current;
    if (!current || current.id !== groupId || current.pinnedOpen) return;
    if (e.relatedTarget instanceof Node && submenuEl?.contains(e.relatedTarget)) { clearGrace(); clearTimer("close"); return; }
    const rect = submenuEl?.getBoundingClientRect();
    const origin = lastPointRef.current;
    if (submenuEl && origin && rect && rect.width > 0 && rect.height > 0) {
      const side: SubmenuSide = submenuEl.dataset.side === "left" ? "left" : "right";
      const area = createSubmenuGraceArea(origin, rect, side);
      if (isPointInPolygon({ x: e.clientX, y: e.clientY }, area)) {
        startGrace({ groupId, side, area }, e.clientX, submenuEl);
        return;
      }
    }
    scheduleClose(false);
  };

  const onSubmenuEnter = (groupId: string) => { if (openRef.current?.id === groupId) { hoveredRef.current = null; clearAll(); } };
  const onSubmenuLeave = (groupId: string, e: ReactPointerEvent<HTMLDivElement>) => {
    const current = openRef.current;
    if (!current || current.id !== groupId || current.pinnedOpen) return;
    const rel = e.relatedTarget instanceof Node ? e.relatedTarget : null;
    scheduleClose(!isInsidePanel(rel, true) && Boolean(ctrlRef.current.onPreviewLeave));
  };

  useEffect(() => {
    const ref = controls.submenuGraceActiveRef;
    if (!ref) return;
    ref.current = (pt) => Boolean(graceRef.current && isPointInPolygon(pt, graceRef.current.intent.area));
    return () => { ref.current = null; };
  }, [controls.submenuGraceActiveRef]);
  useEffect(() => clearAll, [clearAll]);
  useEffect(() => {
    if (controls.activeToolbarMenu !== null) { hoveredRef.current = null; clearAll(); setOpenGroup(null); }
  }, [clearAll, controls.activeToolbarMenu]);
  useEffect(() => {
    setOpenGroup((c) => (c && controls.groups.some((g) => g.id === c.id) ? c : null));
  }, [controls.groups, controls.groupBy]);

  return { openGroup, openNow, closeNow, onTriggerMove, onTriggerLeave, onSubmenuEnter, onSubmenuLeave };
}

function DimensionGroupCascadingRow({
  group, menu, activeKey, visibleKeys, splitTabKeys, onSelectSession, onTogglePinTopic, tabIndex, onAdoptPreview, alignedToGrip = false,
}: {
  group: ActiveDialogueGroup; menu: ReturnType<typeof useDimensionSubmenu>;
  activeKey?: string | null; visibleKeys?: ReadonlySet<string>; splitTabKeys: ReadonlySet<string>;
  onSelectSession(key: string): void; onTogglePinTopic?(key: string, pinned: boolean): void;
  tabIndex?: 0; onAdoptPreview?: () => void; alignedToGrip?: boolean;
}) {
  const open = menu.openGroup?.id === group.id;
  const pinnedOpen = open && Boolean(menu.openGroup?.pinnedOpen);
  const focusFirst = open && Boolean(menu.openGroup?.focusFirst);
  const submenuRef = useRef<HTMLDivElement>(null);
  const listRef = useRef<HTMLUListElement>(null);
  const triggerBtnRef = useRef<HTMLButtonElement>(null);
  const returnFocusRef = useRef(false);
  useLiquidGlass(submenuRef, { rim: "diagonal", refract: true, enabled: open });

  const hasActive = group.items.some((item) => item.key === activeKey);
  const hasVisible = group.items.some((item) => Boolean(visibleKeys?.has(item.key)));

  const onSubmenuKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.key === "ArrowLeft" || e.key === "Escape") {
      e.preventDefault(); e.stopPropagation(); returnFocusRef.current = true; menu.closeNow(group.id);
    } else if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      const buttons = Array.from(listRef.current?.querySelectorAll<HTMLButtonElement>("button[data-active-dialogue-item]") ?? []);
      if (!buttons.length) return;
      e.preventDefault();
      const i = buttons.indexOf(document.activeElement as HTMLButtonElement);
      buttons[(i + (e.key === "ArrowDown" ? 1 : -1) + buttons.length) % buttons.length]?.focus();
    }
  };

  return (
    <li>
      <Popover modal={false} open={open} onOpenChange={(next) => {
        if (!next && open) menu.closeNow(group.id);
        else if (next) menu.openNow(group.id, { focusFirst: false, pinnedOpen: true });
      }}>
        <PopoverTrigger asChild>
          <button ref={triggerBtnRef} type="button" tabIndex={tabIndex} aria-haspopup="menu" aria-expanded={open}
            data-testid={`active-dialogue-dimension-group-${group.id}`}
            data-pane-state={hasActive ? "active" : hasVisible ? "visible" : undefined}
            data-needs-attention={group.kind === "project" && group.needsAttention ? "true" : undefined}
            className={cn(
              floatingPanelRowClassName, "group/row", alignedToGrip ? "gap-2 px-1" : "gap-2 px-0 ps-2.5 pe-1",
              hasActive ? "bg-foreground/[0.06] font-medium text-foreground" : "text-foreground/85 hover:text-foreground",
              open && !hasActive && "bg-foreground/[0.05] text-foreground",
            )}
            onPointerEnter={(e) => { if (e.pointerType === "mouse") menu.onTriggerMove(group.id, e); }}
            onPointerMove={(e) => { if (e.pointerType === "mouse") menu.onTriggerMove(group.id, e); }}
            onPointerLeave={(e) => { if (e.pointerType === "mouse") menu.onTriggerLeave(group.id, e, submenuRef.current); }}
            onKeyDown={(e) => {
              if (e.key === "ArrowRight") { e.preventDefault(); e.stopPropagation(); onAdoptPreview?.(); menu.openNow(group.id, { focusFirst: true, pinnedOpen: true }); }
            }}
            onClick={(e) => {
              e.preventDefault(); onAdoptPreview?.();
              if (open && pinnedOpen) menu.closeNow(group.id);
              else menu.openNow(group.id, { focusFirst: e.detail === 0, pinnedOpen: true });
            }}>
            <GroupRowSummary group={group} />
          </button>
        </PopoverTrigger>
        <PopoverContent ref={submenuRef} side="right" align="start" alignOffset={-6} sideOffset={14} collisionPadding={8}
          data-active-dialogue-submenu="" data-testid={`active-dialogue-dimension-menu-${group.id}`} aria-label={group.label}
          onOpenAutoFocus={(e) => { e.preventDefault(); if (focusFirst) listRef.current?.querySelector<HTMLButtonElement>("button")?.focus(); }}
          onCloseAutoFocus={(e) => { e.preventDefault(); if (returnFocusRef.current) { returnFocusRef.current = false; triggerBtnRef.current?.focus({ preventScroll: true }); } }}
          onKeyDown={onSubmenuKeyDown}
          onPointerEnter={(e) => { if (e.pointerType === "mouse") menu.onSubmenuEnter(group.id); }}
          onPointerLeave={(e) => { if (e.pointerType === "mouse") menu.onSubmenuLeave(group.id, e); }}
          className={submenuSurface}>
          <ul ref={listRef} aria-label={group.label} className={cn("max-h-[min(22rem,calc(100dvh-2rem))] space-y-0.5", hiddenScroll)}>
            <PanelEntries items={group.items} activeKey={activeKey} visibleKeys={visibleKeys}
              onSelectSession={(key) => { menu.closeNow(group.id); onSelectSession(key); }}
              onTogglePinTopic={onTogglePinTopic}
              tabIndex={tabIndex} mobile={false} hideProject={group.kind === "project"} hideStatus={group.kind === "status"}
              foldSplitGroups={false} splitTabKeys={splitTabKeys} />
          </ul>
        </PopoverContent>
      </Popover>
    </li>
  );
}

function PanelList({ controls, mobileGroupId, onSelectMobileGroup, alignedToGrip = false, ...props }: ListProps & {
  controls: ViewControls; mobileGroupId?: string | null; onSelectMobileGroup?: (groupId: string) => void; alignedToGrip?: boolean;
}) {
  const { t } = useTranslation();
  const { activeKey, visibleKeys, tabIndex, onOpenOverview, mobile = false } = props;
  const listEnd = useFloatingListEnd();
  const menu = useDimensionSubmenu(controls);
  const toolbarMenuOpen = controls.activeToolbarMenu !== null;

  const activeMobileGroup = mobile && controls.groupBy !== "none" && mobileGroupId
    ? controls.groups.find((g) => g.id === mobileGroupId) ?? null : null;
  const isFilteredEmpty = controls.allItems.length > 0 && controls.filteredItems.length === 0 && countActiveFilters(controls.filter) > 0;
  const handleTogglePinTopic = props.onTogglePinTopic
    ? (key: string, pinned: boolean) => {
      controls.onAdoptPreview?.();
      props.onTogglePinTopic?.(key, pinned);
    }
    : undefined;

  return <>
    <ul aria-label={activeMobileGroup?.label} className={cn(
      fadingPanelListClassName, "max-h-[min(23rem,55dvh)]",
      toolbarMenuOpen && "pointer-events-none",
    )}>
      {controls.groupBy === "none" ? (
        <PanelEntries {...props} items={controls.filteredItems} onTogglePinTopic={handleTogglePinTopic} mobile={mobile} suspendSubmenus={toolbarMenuOpen} />
      ) : activeMobileGroup ? (
        <PanelEntries {...props} items={activeMobileGroup.items} onTogglePinTopic={handleTogglePinTopic} mobile={mobile}
          hideProject={activeMobileGroup.kind === "project"} hideStatus={activeMobileGroup.kind === "status"}
          foldSplitGroups={false} splitTabKeys={controls.splitTabKeys} />
      ) : mobile ? (
        controls.groups.map((group) => {
          const hasActive = group.items.some((item) => item.key === activeKey);
          const hasVisible = group.items.some((item) => Boolean(visibleKeys?.has(item.key)));
          return (
            <li key={group.id}>
              <button type="button" data-testid={`active-dialogue-mobile-group-${group.id}`}
                data-pane-state={hasActive ? "active" : hasVisible ? "visible" : undefined}
                data-needs-attention={group.kind === "project" && group.needsAttention ? "true" : undefined}
                onClick={() => onSelectMobileGroup?.(group.id)}
                className={cn(floatingPanelRowClassName, "group/row min-h-11 gap-2",
                  hasActive ? "bg-foreground/[0.06] font-medium text-foreground" : "text-foreground/85 hover:text-foreground")}>
                <GroupRowSummary group={group} />
              </button>
            </li>
          );
        })
      ) : (
        controls.groups.map((group) => (
          <DimensionGroupCascadingRow key={group.id} group={group} menu={menu} activeKey={activeKey} visibleKeys={visibleKeys}
            splitTabKeys={controls.splitTabKeys} onSelectSession={props.onSelectSession} onTogglePinTopic={handleTogglePinTopic} tabIndex={tabIndex}
            onAdoptPreview={controls.onAdoptPreview} alignedToGrip={alignedToGrip} />
        ))
      )}
      <li ref={listEnd} aria-hidden="true" className="!mt-0 h-px" />
    </ul>
    {!controls.allItems.length && <p className={floatingPanelEmptyClassName}>{t("chat.activePanel.empty")}</p>}
    {isFilteredEmpty && (
      <div className={cn("flex flex-col items-start gap-1.5 px-2.5 py-3", toolbarMenuOpen && "pointer-events-none")}>
        <p className="text-[13px] text-muted-foreground">{t("chat.activePanel.filteredEmpty")}</p>
        <button type="button" tabIndex={tabIndex} onClick={controls.clearFilters}
          className="host-no-drag rounded-control bg-foreground/[0.06] px-2 py-1 text-xs font-medium text-foreground/85 transition-colors hover:bg-foreground/[0.1] hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">
          {t("chat.activePanel.clearFilters")}
        </button>
      </div>
    )}
    {onOpenOverview && (
      <div className={cn(floatingPanelFooterClassName, toolbarMenuOpen && "pointer-events-none")}>
        <button type="button" tabIndex={tabIndex} onClick={onOpenOverview}
          className={cn(floatingPanelRowClassName, !mobile && "min-h-6 py-0", alignedToGrip && controls.groupBy !== "none" && "px-0 ps-7 pe-2.5")}>
          {t("common.viewAll")}
        </button>
      </div>
    )}
  </>;
}

function FloatingPanel({ position, onMove, onUnpin, gripRef, controls, explicitPin = false, ...actions }: Actions & {
  controls: ViewControls;
  position: PanelPoint | null;
  onMove(point: PanelPoint): void;
  onUnpin(): void;
  gripRef: RefObject<HTMLButtonElement>;
  explicitPin?: boolean;
}) {
  const { t } = useTranslation();
  const { panel, style, dragHandle, onGripKeyDown } = usePanelPosition(position, onMove);
  useLiquidGlass(panel, { rim: "diagonal", refract: true });
  const floatingControls = useMemo<ViewControls>(() => ({ ...controls, panelRef: panel }), [controls, panel]);
  return createPortal(
    <section ref={panel} data-active-dialogues-panel={explicitPin ? "pinned" : "auto"} aria-label={t("chat.activePanel.title")} style={style}
      className={cn(
        "rounded-floating text-popover-foreground liquid-glass-panel",
        floatingPanelClassName,
        "group/panel floating-panel-surface host-no-drag fixed z-40 max-h-[calc(100dvh-1rem)] transition-none motion-safe:animate-in motion-safe:fade-in-0 motion-safe:duration-150",
      )}>
      <header
        className={cn(floatingPanelHeaderClassName, "touch-none cursor-grab select-none active:cursor-grabbing")}
        {...dragHandle}
      >
        <HoverHint content={t("chat.activePanel.move")} showOnFocus>
          <button ref={gripRef} type="button" aria-label={t("chat.activePanel.move")}
            aria-keyshortcuts="ArrowLeft ArrowRight ArrowUp ArrowDown" onKeyDown={onGripKeyDown}
            className={cn(control, "cursor-grab active:cursor-grabbing")}>
            <GripVertical size={14} aria-hidden />
          </button>
        </HoverHint>
        <span className={floatingPanelTitleClassName}>{t("chat.activePanel.title")}</span>
        <ToolbarControls controls={floatingControls} />
        <HoverHint content={t("chat.activePanel.unpin")}>
          <button type="button" className={control} onPointerDown={e => e.stopPropagation()} onClick={onUnpin}
            aria-label={t("chat.activePanel.unpin")}>
            <PinOff size={13.5} aria-hidden />
          </button>
        </HoverHint>
      </header>
      <PanelList {...actions} controls={floatingControls} alignedToGrip />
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

export type ActivePanelSurface =
  | "hidden"
  | "capsule"
  | "holding-auto-pin"
  | "floating-auto"
  | "floating-pinned";

export type DesiredActivePanelSurface = Exclude<ActivePanelSurface, "holding-auto-pin">;

export function resolveActivePanelSurface(
  desired: DesiredActivePanelSurface,
  transitionActive: boolean,
  alreadyFloating: boolean,
): ActivePanelSurface {
  if (desired !== "floating-auto") return desired;
  if (alreadyFloating || !transitionActive) return "floating-auto";
  return "holding-auto-pin";
}

function Panel({ items, activeKey, visibleKeys, allowAutoPin = true, onSelectSession, onTogglePinTopic, onOpenOverview, onPinnedChange, mobile }: ActiveDialoguesPanelProps) {
  const { t } = useTranslation();
  const [prefs, setPrefs] = useState(readPanelPreferences);
  const [filter, setFilter] = useState<ActiveDialogueFilter>(EMPTY_ACTIVE_DIALOGUE_FILTER);
  const [activeToolbarMenu, setActiveToolbarMenu] = useState<ToolbarMenuKind>(null);
  const [mobileGroupId, setMobileGroupId] = useState<string | null>(null);
  const [{ open, preview }, setPanel] = useState({ open: false, preview: false });
  const fitsViewport = useCanFloatPanel();
  const hasRightDrawer = useHasOpenSidebarPanel();
  const transitionActive = useShellTransitionActive();
  const canAutoPin = allowAutoPin && fitsViewport && !hasRightDrawer;
  const desiredSurface: DesiredActivePanelSurface =
    !mobile && prefs.pinned === true
      ? "floating-pinned"
      : !mobile && prefs.pinned === null && canAutoPin && items.length > 0
        ? "floating-auto"
        : items.length > 0 || open
          ? "capsule"
          : "hidden";
  const [settledFloating, setSettledFloating] = useState(
    () => desiredSurface === "floating-auto" && !transitionActive,
  );
  const activeSurface = resolveActivePanelSurface(
    desiredSurface,
    transitionActive,
    settledFloating,
  );
  const isFloating = activeSurface === "floating-auto" || activeSurface === "floating-pinned";
  useLayoutEffect(() => {
    setSettledFloating(isFloating);
  }, [isFloating]);
  const pinned = desiredSurface === "floating-auto" || desiredSurface === "floating-pinned";
  const triggerRef = useRef<HTMLButtonElement>(null);
  const gripRef = useRef<HTMLButtonElement>(null);
  const popoverRef = useRef<HTMLDivElement>(null);
  const submenuGraceActiveRef = useRef<((point: { x: number; y: number }) => boolean) | null>(null);
  const changingMode = useRef(false);
  function focusPopover() {
    const panel = popoverRef.current;
    if (panel && !panel.contains(document.activeElement)) panel.focus({ preventScroll: true });
  }
  const setOpen = useCallback((nextOpen: boolean) => {
    setPanel(last => nextOpen ? { open: nextOpen, preview: false } : { ...last, open: nextOpen });
    if (nextOpen) focusPopover();
  }, []);
  const adoptPreview = useCallback(() => setPanel(last => last.open && last.preview ? { open: true, preview: false } : last), []);
  const closePreviewIfHovering = useCallback(() => setPanel(last => last.open && last.preview ? { ...last, open: false } : last), []);
  const save = useCallback((value: PanelPreferences) => { setPrefs(value); writePanelPreferences(value); }, []);

  const filteredItems = useMemo(() => filterActiveDialogues(items, filter), [filter, items]);
  const splitTabKeys = useMemo(() => {
    const counts = new Map<string, number>();
    for (const item of items) if (item.workbenchTabKey) counts.set(item.workbenchTabKey, (counts.get(item.workbenchTabKey) ?? 0) + 1);
    return new Set(Array.from(counts).filter(([, n]) => n >= 2).map(([k]) => k));
  }, [items]);
  const groups = useMemo(() => (prefs.groupBy === "none" ? [] : buildActiveDialogueGroups(filteredItems, prefs.groupBy, {
    statusLabel: (status) => t(`chat.activePanel.${status}`), generalLabel: t("chat.groups.all"),
  }, items)), [filteredItems, items, prefs.groupBy, t]);

  useEffect(() => {
    if (!mobile || !open || prefs.groupBy === "none") setMobileGroupId(null);
    else setMobileGroupId(c => c && groups.some(g => g.id === c) ? c : null);
  }, [groups, mobile, open, prefs.groupBy]);
  useEffect(() => { if (!pinned && !open) setActiveToolbarMenu(null); }, [open, pinned]);
  useEffect(() => { setActiveToolbarMenu(null); }, [mobile, pinned]);

  const controls = useMemo<ViewControls>(() => ({
    allItems: items, filteredItems, groupBy: prefs.groupBy,
    setGroupBy: (groupBy) => { setMobileGroupId(null); save({ ...prefs, groupBy }); },
    filter,
    toggleStatus: (s) => setFilter(p => ({ ...p, statuses: toggleFilterValue(p.statuses, s) })),
    toggleProject: (k) => setFilter(p => ({ ...p, projects: toggleFilterValue(p.projects, k) })),
    clearFilters: () => setFilter(EMPTY_ACTIVE_DIALOGUE_FILTER),
    groups, splitTabKeys, activeToolbarMenu, setActiveToolbarMenu,
    onAdoptPreview: adoptPreview, onPreviewLeave: closePreviewIfHovering,
    submenuGraceActiveRef, panelRef: popoverRef, triggerRef,
  }), [activeToolbarMenu, adoptPreview, closePreviewIfHovering, filter, filteredItems, groups, items, prefs, save, splitTabKeys]);

  function togglePin() {
    changingMode.current = true;
    setOpen(false);
    const rect = popoverRef.current?.getBoundingClientRect();
    save({ ...prefs, pinned: !pinned, position: prefs.position ?? (rect ? { x: rect.left, y: rect.top } : null) });
  }
  useLayoutEffect(() => {
    onPinnedChange?.(pinned);
  }, [onPinnedChange, pinned]);

  useLayoutEffect(() => {
    if (pinned || (mobile && preview)) setOpen(false);
    if (changingMode.current) {
      (pinned ? gripRef : triggerRef).current?.focus({ preventScroll: true });
      changingMode.current = false;
    }
  }, [mobile, pinned, preview, setOpen]);

  const triggerVisible = activeSurface === "capsule";
  useLiquidGlass(triggerRef, { rim: "along", refract: true, enabled: triggerVisible });

  if (activeSurface === "floating-auto" || activeSurface === "floating-pinned") {
    return <FloatingPanel controls={controls} explicitPin={activeSurface === "floating-pinned"} position={prefs.position} onMove={position => save({ ...prefs, position })}
      onUnpin={togglePin} gripRef={gripRef} items={items} activeKey={activeKey} visibleKeys={visibleKeys} onSelectSession={onSelectSession} onTogglePinTopic={onTogglePinTopic} onOpenOverview={onOpenOverview} />;
  }
  if (activeSurface !== "capsule") return null;
  const count = t("chat.activePanel.count", { count: items.length });
  const reasons = new Set(items.map(item => item.reason));
  const dot = reasons.has("recovery") ? "bg-amber-500 dark:bg-amber-400"
    : reasons.has("updated") && !reasons.has("running") && !reasons.has("queued") ? "bg-[#d97742]/85 dark:bg-[#ea8c55]/85"
    : "bg-foreground/45 dark:bg-foreground/50";
  const trigger = <button type="button" ref={triggerRef} data-testid="live-pulse-trigger" aria-label={count}
    className="liquid-glass-capsule host-no-drag inline-flex h-9 items-center gap-1.5 rounded-full ps-2.5 pe-3 text-[12px] font-medium leading-[1.25] text-foreground/80 transition-colors duration-150 hover:text-foreground data-[state=open]:text-foreground motion-safe:animate-in motion-safe:fade-in-0 lg:ps-3 lg:pe-4">
    <span aria-hidden className={cn("h-1.5 w-1.5 shrink-0 rounded-full transition-colors duration-200 motion-reduce:transition-none", dot)} />
    <RollingNumber value={items.length} className={cn(!mobile && "lg:hidden")} />
    {!mobile && (
      <span className="hidden max-w-[14rem] truncate tabular-nums lg:inline">
        <RollingNumber value={count} numericValue={items.length} />
      </span>
    )}
  </button>;

  // WebKit can skip the desktop popover's actions without explicit tab stops.
  const list = <PanelList controls={controls} items={items} activeKey={activeKey} visibleKeys={visibleKeys} mobile={mobile}
    mobileGroupId={mobileGroupId} onSelectMobileGroup={setMobileGroupId} tabIndex={mobile ? undefined : 0}
    onSelectSession={key => { setOpen(false); onSelectSession(key); }}
    onTogglePinTopic={onTogglePinTopic}
    onOpenOverview={onOpenOverview ? () => { setOpen(false); onOpenOverview(); } : undefined} />;

  if (mobile) {
    const activeMobileGroup = prefs.groupBy !== "none" && mobileGroupId ? groups.find(g => g.id === mobileGroupId) ?? null : null;
    return (
      <Dialog open={open && !preview} onOpenChange={setOpen}>
        <DialogTrigger asChild>{trigger}</DialogTrigger>
        <DialogContent
          placement="bottom"
          aria-describedby={undefined}
          overlayClassName="bg-black/25 backdrop-blur-[8px]"
          className="gap-2 p-4 pt-5 pb-[max(1rem,env(safe-area-inset-bottom))] outline-none"
        >
          <header className="flex items-center justify-between gap-1.5 px-1 pb-0.5">
            {activeMobileGroup ? (
              <>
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
                <ToolbarControls controls={controls} mobile showGroupBy={false} />
              </>
            ) : (
              <>
                <DialogTitle className="min-w-0 flex-1 truncate px-1 text-sm font-medium text-muted-foreground">
                  {t("chat.activePanel.title")}
                </DialogTitle>
                <ToolbarControls controls={controls} mobile />
              </>
            )}
          </header>
          <div className="min-h-0 overflow-x-hidden">
            <SlideSwap
              contentKey={mobileGroupId ? `group:${mobileGroupId}` : `root:${prefs.groupBy}`}
              direction={mobileGroupId ? 1 : -1}
              className="flex min-h-0 flex-col"
            >
              {list}
            </SlideSwap>
          </div>
        </DialogContent>
      </Dialog>
    );
  }

  return <Popover modal={false} open={open} onOpenChange={setOpen}>
    <div className="contents" onPointerLeave={event => {
      if (event.pointerType === "mouse" && preview) {
        if (event.relatedTarget instanceof Element && event.relatedTarget.closest("[data-active-dialogue-submenu]")) return;
        if (submenuGraceActiveRef.current?.({ x: event.clientX, y: event.clientY })) return;
        setOpen(false);
      }
    }}>
      <PopoverTrigger asChild onPointerEnter={event => {
        if (event.pointerType === "mouse" && !open) setPanel({ open: true, preview: true });
      }} onClick={event => {
        if (!open || !preview) return;
        event.preventDefault();
        setOpen(true);
      }}>{trigger}</PopoverTrigger>
      <PopoverContent ref={popoverRef} align="start" sideOffset={8} collisionPadding={8} aria-label={t("chat.activePanel.title")}
        onOpenAutoFocus={event => {
          event.preventDefault();
          if (!preview) focusPopover();
        }}
        onCloseAutoFocus={event => { if (preview) event.preventDefault(); }}
        onInteractOutside={event => {
          if (event.target instanceof Node && (triggerRef.current?.contains(event.target)
            || (event.target instanceof Element && Boolean(event.target.closest("[data-active-dialogue-submenu]"))))) {
            event.preventDefault();
          }
        }}
        onFocusCapture={() => { if (open && preview) setOpen(true); }}
        className={cn(floatingPanelClassName, "liquid-glass-panel group/panel relative max-h-[var(--radix-popover-content-available-height)] overflow-visible data-[state=closed]:pointer-events-none",
          "before:absolute before:inset-x-0 before:h-[8px] data-[side=bottom]:before:bottom-full data-[side=top]:before:top-full")}>
        <header className={cn(floatingPanelHeaderClassName, "ps-2.5")}>
          <span className={floatingPanelTitleClassName}>{t("chat.activePanel.title")}</span>
          <ToolbarControls controls={controls} tabIndex={0} />
          <HoverHint content={t("chat.activePanel.pin")}>
            <button type="button" tabIndex={0} className={control} onClick={togglePin} aria-label={t("chat.activePanel.pin")}>
              <Pin size={13.5} aria-hidden />
            </button>
          </HoverHint>
        </header>
        {list}
      </PopoverContent>
    </div>
  </Popover>;
}
