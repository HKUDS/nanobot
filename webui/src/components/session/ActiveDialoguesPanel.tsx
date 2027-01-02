import {
  createContext, useCallback, useContext, useEffect, useId, useLayoutEffect, useMemo, useRef, useState,
  type KeyboardEvent, type PointerEvent as ReactPointerEvent, type ReactNode, type RefObject,
} from "react";
import { createPortal } from "react-dom";
import {
  ArchiveIcon, Check, ChevronLeft, ChevronRight, Columns2, ConversationIcon, ErrorTaskIcon, Eye,
  GripVertical, GroupByIcon, ListFilter, MoreHorizontal, Pin, PinOff, QueuedTaskIcon, WorkspaceIcon,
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
import type { ActiveDialogue } from "@/hooks/use-active-dialogues";
import { useMediaQuery } from "@/hooks/useMediaQuery";
import { useLiquidGlass } from "@/lib/liquid-glass";
import { cn } from "@/lib/utils";
import {
  buildActiveDialogueGroups, countActiveFilters, createSubmenuGraceArea, EMPTY_ACTIVE_DIALOGUE_FILTER,
  filterActiveDialogues, getActiveDialogueFilterFacets, isPointInPolygon, splitGroups, splitStatus, toggleFilterValue,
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
  getArchiveAction?(item: ActiveDialogue): (() => void) | undefined;
  onOpenOverview?: () => void;
  mobile: boolean;
}

type ToolbarMenuKind = "group" | "filter" | null;
type ViewControls = ReturnType<typeof usePanel>;
type Entries = ViewControls["list"] & { dimension?: ActiveDialogueGroup["kind"] };

const control = "host-no-drag inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-control text-muted-foreground transition-colors hover:bg-foreground/[0.055] hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring";
const hiddenScroll = "overflow-y-auto overscroll-contain [scrollbar-width:none] [&::-webkit-scrollbar]:hidden";
const submenuSurface = "liquid-glass-panel host-no-drag relative z-50 w-[16.5rem] overflow-visible rounded-floating p-1.5 text-popover-foreground before:absolute before:inset-y-0 before:w-[14px] data-[side=right]:before:right-full data-[side=left]:before:left-full";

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
    <HoverHint content={label} side="top" align="end">
      <span role="img" aria-label={label} className="inline-flex h-4 w-4 shrink-0 items-center justify-center">
        <StatusSymbol reason={reason} />
      </span>
    </HoverHint>
  );
}

function TopicActions({ item, list }: { item: ActiveDialogue; list: Entries }) {
  const { t } = useTranslation();
  const { touch, tabIndex, onTogglePinTopic, getArchiveAction, adoptPreview } = list;
  const [expanded, setExpanded] = useState(false);
  const group = useRef<HTMLDivElement>(null);
  const archive = getArchiveAction?.(item);
  const pinLabel = t(item.pinned ? "chat.activePanel.unpinTopic" : "chat.activePanel.pinTopic");
  const archiveLabel = t("workspace.navigation.archiveSession");
  const button = cn(control, "focus-visible:ring-inset", touch ? "h-11 w-11" : "h-7 w-7");

  useLayoutEffect(() => {
    if (!expanded) return;
    // More was replaced. Keep focus in the row instead of letting the sheet reset it.
    group.current?.querySelector("button")?.focus({ preventScroll: true });
    function outside(event: Event) {
      if (!group.current?.contains(event.target as Node)) setExpanded(false);
    }
    document.addEventListener("pointerdown", outside, true);
    document.addEventListener("focusin", outside, true);
    return () => {
      document.removeEventListener("pointerdown", outside, true);
      document.removeEventListener("focusin", outside, true);
    };
  }, [expanded]);

  if (!onTogglePinTopic && !archive) return null;
  return (
    <div ref={group} role="group" aria-label={item.title} className="shrink-0" onClick={adoptPreview}>
      {touch && !expanded ? (
        <button type="button" aria-label={t("common.more")} className={cn(button, "text-muted-foreground/70")} onClick={() => setExpanded(true)}>
          <MoreHorizontal size={16} aria-hidden />
        </button>
      ) : (
        <div className={touch ? "topic-touch-actions motion-safe:animate-in motion-safe:fade-in-0 motion-safe:duration-150" : "topic-actions"}>
          <div className="flex min-w-0 items-center">
            {onTogglePinTopic && <HoverHint content={pinLabel} enabled={!touch}>
              <button type="button" tabIndex={tabIndex} className={button} aria-pressed={!!item.pinned} aria-label={pinLabel}
                data-testid={`active-dialogue-pin-${item.key}`} onClick={() => { setExpanded(false); onTogglePinTopic(item.key, !item.pinned); }}>
                <Pin size={16} fill={item.pinned ? "currentColor" : "none"} aria-hidden />
              </button>
            </HoverHint>}
            {archive && <HoverHint content={archiveLabel} enabled={!touch}>
              <button type="button" tabIndex={tabIndex} className={button} aria-label={archiveLabel}
                data-testid={`active-dialogue-archive-${item.key}`} onClick={() => { setExpanded(false); archive(); }}>
                <ArchiveIcon size={16} aria-hidden />
              </button>
            </HoverHint>}
          </div>
        </div>
      )}
    </div>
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

function ToolbarControls({ controls }: { controls: ViewControls }) {
  const { t } = useTranslation();
  const { tabIndex, mobile } = controls.list;
  const { filterCount, groupBy, activeToolbarMenu, setActiveToolbarMenu } = controls;
  const facets = useMemo(
    () => getActiveDialogueFilterFacets(controls.allItems, controls.filter, t("chat.groups.all")),
    [controls.allItems, controls.filter, t],
  );
  const dimensions = {
    none: t("chat.activePanel.groupNone"),
    status: t("chat.activePanel.groupByStatus"),
    project: t("chat.activePanel.groupByProject"),
  };
  const groupLabel = groupBy === "none" ? t("chat.activePanel.groupBy")
    : t("chat.activePanel.groupByActive", { dimension: dimensions[groupBy] });
  const filterLabel = filterCount > 0 ? t("chat.activePanel.filterActive", { count: filterCount }) : t("chat.activePanel.filter");

  function toolbarMenu(kind: NonNullable<ToolbarMenuKind>, label: string, children: ReactNode) {
    const open = activeToolbarMenu === kind;
    const group = kind === "group";
    const active = group ? groupBy !== "none" : filterCount > 0;
    const Menu = group ? DropdownMenu : Popover;
    const Trigger = group ? DropdownMenuTrigger : PopoverTrigger;
    const Icon = group ? GroupByIcon : ListFilter;
    function onOpenChange(next: boolean) {
      if (next) {
        setActiveToolbarMenu(kind);
        controls.adoptPreview();
      } else if (open) setActiveToolbarMenu(null);
    }
    return <Menu modal={false} open={open} onOpenChange={onOpenChange}>
      <HoverHint content={label} enabled={!open}>
        <Trigger asChild>
          <button type="button" tabIndex={tabIndex} data-testid={`active-dialogues-${kind}-trigger`} aria-label={label}
            data-active={active || undefined} data-group-by={group ? groupBy : undefined} data-filter-count={group ? undefined : filterCount || undefined}
            onPointerDown={event => event.stopPropagation()}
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
  return (
    <div className="host-no-drag flex shrink-0 items-center gap-0.5">
      {!controls.activeMobileGroup && toolbarMenu("group", groupLabel,
        <DropdownMenuContent align="end" sideOffset={6} collisionPadding={8} data-active-dialogue-submenu=""
          data-testid="active-dialogues-group-menu" className="min-w-[9.5rem]">
          <DropdownMenuLabel>{t("chat.activePanel.groupBy")}</DropdownMenuLabel>
          <DropdownMenuRadioGroup value={groupBy} onValueChange={value => {
            if (value === "none" || value === "status" || value === "project") controls.setGroupBy(value);
          }}>
            {Object.entries(dimensions).map(([value, label]) => (
              <DropdownMenuRadioItem key={value} indicatorPosition="end" value={value}>{label}</DropdownMenuRadioItem>
            ))}
          </DropdownMenuRadioGroup>
        </DropdownMenuContent>
      )}
      {toolbarMenu("filter", filterLabel,
        <PopoverContent align="end" sideOffset={6} collisionPadding={8} data-active-dialogue-submenu=""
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
      )}
    </div>
  );
}

function paneState(items: readonly ActiveDialogue[], { activeKey, visibleKeys }: Entries, single = false) {
  const visible = items.some(item => visibleKeys?.has(item.key));
  const active = single && activeKey === undefined
    ? visible && visibleKeys?.size === 1
    : items.some(item => item.key === activeKey);
  return active ? "active" : visible ? "visible" : undefined;
}

function RowTitle({ active, title, children }: { active: boolean; title: string; children: ReactNode }) {
  return (
    <span className="flex min-w-0 flex-1 flex-col gap-0.5">
      <span className={cn("block truncate text-[13px] leading-[1.35]", active ? "font-medium text-foreground" : "font-normal")}>
        {title}
      </span>
      {children}
    </span>
  );
}

function DialogueRow({ item, list, close }: { item: ActiveDialogue; list: Entries; close?: () => void }) {
  const { key, title, handle, workbenchTabKey } = item;
  const { tabIndex, dimension, touch } = list;
  const state = paneState([item], list, !close);
  const active = state === "active";
  const project = dimension !== "project" && item.projectName;
  const split = !!(dimension && workbenchTabKey && list.splits.has(workbenchTabKey));
  const Wrapper = close ? "div" : "li";
  return (
    <Wrapper className={cn("topic-row group/row flex items-center rounded-control transition-colors",
      active ? "bg-foreground/[0.06] text-foreground" : "text-foreground/85 hover:bg-foreground/[0.045] hover:text-foreground")}>
      <button type="button" data-active-dialogue-item="" tabIndex={close ? undefined : tabIndex}
        aria-current={active ? "page" : undefined} data-pane-state={state}
        className={cn("host-no-drag flex min-w-0 flex-1 items-center gap-2.5 rounded-control px-2.5 py-1.5 text-start focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
          close && "min-h-8 gap-2 text-[13px] leading-[1.35]", close && active && "font-medium", touch && "min-h-11")}
        onClick={() => {
          close?.();
          list.onSelectSession(key);
        }}>
        {close ? <>
          {handle && <SessionHandleLabel id={handle.id} className="max-w-20 shrink-0 truncate font-mono text-[11px] font-normal">@{handle.name}</SessionHandleLabel>}
          <span className="min-w-0 flex-1 truncate">{title}</span>
        </> : (
          <RowTitle title={title} active={active}>
            {(project || handle || split) && (
              <span className="flex min-w-0 items-center gap-2 text-[11.5px] leading-[1.3] text-muted-foreground/65">
                {split && <Columns2 className={cn("h-3 w-3 shrink-0", metaEmphasis)} aria-hidden />}
                {project && <span className={cn("min-w-0 truncate", metaEmphasis)}>{project}</span>}
                {handle && <SessionHandleLabel id={handle.id} className="shrink-0 font-normal">@{handle.name}</SessionHandleLabel>}
              </span>
            )}
          </RowTitle>
        )}
        {item.pinned && <Pin size={12} fill="currentColor" className="topic-pin-mark shrink-0 text-foreground/55" aria-hidden />}
        {dimension !== "status" && <StatusGlyph reason={item.reason} />}
        {close && active && <Check className="h-3.5 w-3.5 shrink-0 text-foreground/85" aria-hidden />}
      </button>
      {item.pinnable !== false && <TopicActions item={item} list={list} />}
    </Wrapper>
  );
}

const itemSelector = "button[data-active-dialogue-item]";
const cascadePosition = { side: "right", align: "start", alignOffset: -6, sideOffset: 14, collisionPadding: 8 } as const;
const HOVER_OPEN_INTENT_MS = 200;
const SPLIT_SUBMENU_CLOSE_MS = 200;
const SUBMENU_SWITCH_DWELL_MS = 500;
const SUBMENU_BACKWARD_TOLERANCE_PX = 4;

function useCascade(open: boolean, close: () => void, focusFirst = false) {
  const trigger = useRef<HTMLButtonElement>(null);
  const content = useRef<HTMLDivElement>(null);
  const returnFocus = useRef(false);
  const focusOnOpen = useRef(false);
  useLiquidGlass(content, { rim: "diagonal", refract: true, enabled: open });
  const focus = () => content.current?.querySelector<HTMLButtonElement>(itemSelector)?.focus();
  function onKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    if (event.key === "ArrowLeft" || event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      returnFocus.current = true;
      close();
    } else if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      const buttons = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>(itemSelector));
      if (!buttons.length) return;
      event.preventDefault();
      const index = buttons.findIndex(button => button === document.activeElement);
      buttons[(index + (event.key === "ArrowDown" ? 1 : -1) + buttons.length) % buttons.length].focus();
    }
  }
  function onOpenAutoFocus(event: Event) {
    event.preventDefault();
    if (focusFirst || focusOnOpen.current) focus();
    focusOnOpen.current = false;
  }
  function onCloseAutoFocus(event: Event) {
    event.preventDefault();
    if (returnFocus.current) trigger.current?.focus({ preventScroll: true });
    returnFocus.current = false;
  }
  const surface = { ...cascadePosition, ref: content, onKeyDown, onOpenAutoFocus, onCloseAutoFocus };
  return { trigger, content, focus, focusOnOpen, surface };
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
  function leave(event: ReactPointerEvent) {
    if (event.pointerType !== "mouse") return;
    cancel();
    timer.current = window.setTimeout(close, SPLIT_SUBMENU_CLOSE_MS);
  }
  useEffect(() => cancel, []);
  useEffect(() => {
    if (!suspendSubmenus) return;
    cancel();
    close();
  }, [suspendSubmenus]);

  const anchor = items[0];
  const title = anchor.workbenchTabTitle || anchor.title;
  const state = paneState(items, list);
  const active = state === "active";
  const expandLabel = mobile ? t("workbench.panesInTab", { title })
    : t(open ? "chat.activePanel.collapseGroup" : "chat.activePanel.expandGroup", { title });
  const onKeyDown = (event: KeyboardEvent<HTMLButtonElement>) => {
    if (event.key !== "ArrowRight" && !(event.key === "Escape" && open)) return;
    event.preventDefault();
    event.stopPropagation();
    if (event.key === "Escape") return close();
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
      onClick={() => {
        if (!mobile) close();
        list.onSelectSession(active ? list.activeKey! : anchor.key);
      }}>
      <RowTitle title={title} active={active}>
        <span className="flex min-w-0 items-center gap-1.5 text-[11.5px] leading-[1.3] text-muted-foreground/65">
          <Columns2 className={cn("h-3 w-3 shrink-0", !mobile && metaEmphasis)} aria-hidden />
          <span className={mobile ? undefined : cn("shrink-0", metaEmphasis)}>{t("workbench.paneCount", { count: items.length })}</span>
          {!mobile && anchor.handle && <SessionHandleLabel id={anchor.handle.id} className="min-w-0 truncate font-normal">@{anchor.handle.name}</SessionHandleLabel>}
        </span>
      </RowTitle>
      <span className={cn("flex shrink-0 items-center", mobile ? "gap-1.5" : "gap-1")}>
        {items.some(item => item.pinned) && <Pin size={12} fill="currentColor" className="shrink-0 text-foreground/55" aria-hidden />}
        <StatusGlyph reason={splitStatus(items)} />
        {!touch && <CascadeChevron />}
      </span>
    </button>
    {touch && (
      <button type="button" aria-expanded={open} aria-label={expandLabel}
        onClick={event => {
          if (!mobile) {
            event.stopPropagation();
            cancel();
          }
          setOpen(value => !value);
        }}
        className={cn("host-no-drag mr-1 inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-control text-muted-foreground/75 transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
          !mobile && "hover:bg-foreground/[0.06]")}>
        <ChevronRight className={cn("h-3.5 w-3.5 transition-transform duration-150 ease-out motion-reduce:transition-none", open && "rotate-90")} aria-hidden />
      </button>
    )}
  </>;
  const children = items.map(item => <DialogueRow key={item.key} item={item} list={list} close={close} />);
  if (mobile) return (
    <li>
      <div className={cn("flex items-center rounded-control transition-colors",
        active && !open ? "bg-foreground/[0.055] text-foreground" : "text-foreground/85")}>
        {buttons}
      </div>
      <DisclosureContent open={open} className="mt-0.5 mb-1 ml-3.5 space-y-0.5 pl-2">{children}</DisclosureContent>
    </li>
  );
  return (
    <li>
      <Popover modal={false} open={open} onOpenChange={setOpen}>
        <PopoverAnchor asChild>
          <div ref={row} onPointerLeave={leave}
            className={cn(
              "group/row relative flex items-center rounded-control transition-colors",
              active ? "bg-foreground/[0.06] text-foreground" : "text-foreground/85 hover:text-foreground",
              open && !active && "bg-foreground/[0.045]",
            )}
            onPointerEnter={event => {
              if (event.pointerType !== "mouse" || suspendSubmenus) return;
              cancel();
              setOpen(true);
            }}>
            {buttons}
          </div>
        </PopoverAnchor>
        <PopoverContent {...cascade.surface} data-active-dialogue-submenu="" data-testid={`active-dialogue-group-menu-${anchor.workbenchTabKey}`}
          onPointerDownOutside={event => { if (row.current?.contains(event.target as Node)) event.preventDefault(); }}
          onPointerEnter={event => { if (event.pointerType === "mouse") cancel(); }}
          onPointerLeave={leave} className={submenuSurface}>
          <div className="space-y-0.5">{children}</div>
        </PopoverContent>
      </Popover>
    </li>
  );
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
    rows.push(group
      ? <SplitRow key={item.workbenchTabKey} items={group} list={list} />
      : <DialogueRow key={item.key} item={item} list={list} />);
    previousPinned = pinned;
  }
  return <>{rows}</>;
}

function CascadeChevron() {
  return <ChevronRight className="h-3.5 w-3.5 text-muted-foreground/65 transition-transform duration-150 [transition-timing-function:cubic-bezier(0.22,1,0.36,1)] motion-safe:group-hover/row:translate-x-0.5 motion-reduce:transition-none" aria-hidden />;
}

function GroupRowSummary({ group }: { group: ActiveDialogueGroup }) {
  return <>
    <GroupIcon group={group} />
    <span className="min-w-0 flex-1 truncate">{group.label}</span>
    <span className="shrink-0 text-xs font-normal tabular-nums text-muted-foreground">{group.items.length}</span>
    <span className="inline-flex h-4 w-4 shrink-0 items-center justify-center" aria-hidden>
      <CascadeChevron />
    </span>
  </>;
}

function useDimensionSubmenu(controls: ViewControls, panelRef: RefObject<HTMLElement>) {
  const [openGroup, setOpenGroup] = useState<{ id: string; focusFirst: boolean; pinnedOpen: boolean } | null>(null);
  const { triggerRef, submenuGraceActiveRef, closePreviewIfHovering } = controls;
  const hoveredRef = useRef<string | null>(null);
  const lastPointRef = useRef<{ x: number; y: number } | null>(null);
  const graceRef = useRef<{
    intent: SubmenuGraceIntent;
    furthestX: number;
    controller: AbortController;
    onSiblingHover: () => void;
  } | null>(null);
  const closeTimer = useRef<number>();
  const clearGrace = useCallback(() => {
    graceRef.current?.controller.abort();
    graceRef.current = null;
  }, []);
  const clearAll = useCallback(() => {
    clearGrace();
    window.clearTimeout(closeTimer.current);
  }, [clearGrace]);

  const isInsidePanel = (target: Node | null, includeSubmenu = false) => Boolean(target && (
    panelRef.current?.contains(target)
    || triggerRef.current?.contains(target)
    || (includeSubmenu && target instanceof Element && target.closest("[data-active-dialogue-submenu]"))
  ));

  const scheduleClose = (closePreview = false) => {
    window.clearTimeout(closeTimer.current);
    closeTimer.current = window.setTimeout(() => {
      setOpenGroup(null);
      if (closePreview) closePreviewIfHovering();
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
      else if (!hovered) scheduleClose(fromOutside);
    };
    const dir = intent.side === "right" ? 1 : -1;
    let dwell: number | undefined;
    const clearDwell = () => {
      window.clearTimeout(dwell);
      dwell = undefined;
    };
    const scheduleSiblingSwitch = () => {
      clearDwell();
      dwell = window.setTimeout(() => {
        dwell = undefined;
        if (hoveredRef.current && hoveredRef.current !== intent.groupId) finish(false);
      }, SUBMENU_SWITCH_DWELL_MS);
    };
    const grace = {
      intent,
      furthestX: exitX,
      controller: new AbortController(),
      onSiblingHover: scheduleSiblingSwitch,
    };
    graceRef.current = grace;
    const { signal } = grace.controller;
    const onExit = () => finish(true);
    signal.addEventListener("abort", clearDwell);
    document.documentElement.addEventListener("pointerleave", onExit, { signal });
    window.addEventListener("blur", onExit, { signal });
    document.addEventListener("pointermove", e => {
      if (e.pointerType !== "mouse") return;
      const target = e.target instanceof Node ? e.target : null;
      if (target && submenuEl.contains(target)) return clearAll();
      if (!isPointInPolygon({ x: e.clientX, y: e.clientY }, intent.area)) return finish(!isInsidePanel(target));
      const deltaFromFurthest = (e.clientX - grace.furthestX) * dir;
      if (deltaFromFurthest < -SUBMENU_BACKWARD_TOLERANCE_PX) return finish(!isInsidePanel(target));
      if (deltaFromFurthest > 0) grace.furthestX = e.clientX;
      if (hoveredRef.current && hoveredRef.current !== intent.groupId) scheduleSiblingSwitch();
      else clearDwell();
    }, { signal });
  };

  const onTriggerMove = (groupId: string, e: ReactPointerEvent<HTMLButtonElement>) => {
    if (controls.activeToolbarMenu !== null) return;
    hoveredRef.current = groupId;
    const point = { x: e.clientX, y: e.clientY };
    const grace = graceRef.current;
    if (openGroup?.id !== groupId && grace && grace.intent.groupId !== groupId) {
      const dir = grace.intent.side === "right" ? 1 : -1;
      const deltaFromFurthest = (point.x - grace.furthestX) * dir;
      if (deltaFromFurthest >= -SUBMENU_BACKWARD_TOLERANCE_PX && isPointInPolygon(point, grace.intent.area)) {
        grace.onSiblingHover();
        return;
      }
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
      if (isPointInPolygon({ x: e.clientX, y: e.clientY }, area)) {
        startGrace({ groupId, side, area }, e.clientX, submenuEl);
        return;
      }
    }
    scheduleClose(false);
  };

  const onSubmenuEnter = (groupId: string) => {
    if (openGroup?.id !== groupId) return;
    hoveredRef.current = null;
    clearAll();
  };
  const onSubmenuLeave = (groupId: string, e: ReactPointerEvent<HTMLDivElement>) => {
    if (openGroup?.id !== groupId || openGroup.pinnedOpen) return;
    scheduleClose(!isInsidePanel(e.relatedTarget instanceof Node ? e.relatedTarget : null, true));
  };

  useEffect(() => {
    submenuGraceActiveRef.current = pt => Boolean(graceRef.current && isPointInPolygon(pt, graceRef.current.intent.area));
    return () => { submenuGraceActiveRef.current = null; };
  }, [submenuGraceActiveRef]);
  useEffect(() => clearAll, [clearAll]);
  useEffect(() => {
    if (controls.activeToolbarMenu !== null) { hoveredRef.current = null; clearAll(); setOpenGroup(null); }
  }, [clearAll, controls.activeToolbarMenu]);
  useEffect(() => {
    setOpenGroup((c) => (c && controls.groups.some((g) => g.id === c.id) ? c : null));
  }, [controls.groups, controls.groupBy]);

  return { openGroup, openNow, closeNow, onTriggerMove, onTriggerLeave, onSubmenuEnter, onSubmenuLeave };
}

function DimensionRow({ group, menu, controls }: {
  group: ActiveDialogueGroup;
  menu: ReturnType<typeof useDimensionSubmenu>;
  controls: ViewControls;
}) {
  const { list, adoptPreview, setMobileGroupId, pinned } = controls;
  const { id, label } = group;
  const open = menu.openGroup?.id === id;
  const close = () => menu.closeNow(id);
  const show = (focusFirst: boolean) => menu.openNow(id, { focusFirst, pinnedOpen: true });
  const cascade = useCascade(open, close, open && menu.openGroup?.focusFirst);
  const state = paneState(group.items, list);
  const move = (event: ReactPointerEvent<HTMLButtonElement>) => {
    if (event.pointerType === "mouse") menu.onTriggerMove(id, event);
  };
  const button = {
    "data-testid": `active-dialogue-${list.mobile ? "mobile" : "dimension"}-group-${id}`,
    "data-pane-state": state,
    "data-needs-attention": group.kind === "project" && group.needsAttention ? "true" : undefined,
    className: cn(
      floatingPanelRowClassName, "group/row", list.mobile ? "min-h-11 gap-2" : pinned ? "gap-2 px-1" : "gap-2 px-0 ps-2.5 pe-1",
      state === "active" ? "bg-foreground/[0.06] font-medium text-foreground" : "text-foreground/85 hover:text-foreground",
      open && state !== "active" && "bg-foreground/[0.05] text-foreground",
    ),
    children: <GroupRowSummary group={group} />,
  };
  if (list.mobile) return <li><button type="button" {...button} onClick={() => setMobileGroupId(id)} /></li>;
  return (
    <li>
      <Popover modal={false} open={open} onOpenChange={next => {
        if (next) show(false);
        else if (open) close();
      }}>
        <PopoverTrigger asChild>
          <button {...button} ref={cascade.trigger} type="button" tabIndex={list.tabIndex} aria-haspopup="menu" aria-expanded={open}
            onPointerEnter={move} onPointerMove={move}
            onPointerLeave={e => { if (e.pointerType === "mouse") menu.onTriggerLeave(id, e, cascade.content.current); }}
            onKeyDown={event => {
              if (event.key !== "ArrowRight") return;
              event.preventDefault();
              event.stopPropagation();
              adoptPreview();
              show(true);
            }}
            onClick={event => {
              event.preventDefault();
              adoptPreview();
              if (open && menu.openGroup?.pinnedOpen) close();
              else show(event.detail === 0);
            }} />
        </PopoverTrigger>
        <PopoverContent {...cascade.surface} className={cn(submenuSurface, "max-w-[calc(100vw-1rem)]")}
          data-active-dialogue-submenu="" data-testid={`active-dialogue-dimension-menu-${id}`} aria-label={label}
          onPointerEnter={e => { if (e.pointerType === "mouse") menu.onSubmenuEnter(id); }}
          onPointerLeave={e => { if (e.pointerType === "mouse") menu.onSubmenuLeave(id, e); }}>
          <ul aria-label={label} className={cn("max-h-[min(22rem,calc(100dvh-2rem))] space-y-0.5", hiddenScroll)}>
            <PanelEntries {...list} items={group.items} dimension={group.kind} onSelectSession={key => {
              close();
              list.onSelectSession(key);
            }} />
          </ul>
        </PopoverContent>
      </Popover>
    </li>
  );
}

function PanelList({ controls, panelRef = controls.popoverRef }: { controls: ViewControls; panelRef?: RefObject<HTMLElement> }) {
  const { t } = useTranslation();
  const { activeMobileGroup, list, onOpenOverview, pinned } = controls;
  const { tabIndex, mobile, suspendSubmenus: toolbarMenuOpen } = list;
  const listEnd = useFloatingListEnd();
  const menu = useDimensionSubmenu(controls, panelRef);
  const isFilteredEmpty = controls.allItems.length > 0 && !controls.filteredItems.length && controls.filterCount > 0;
  return <>
    <ul aria-label={activeMobileGroup?.label} className={cn(
      fadingPanelListClassName, "max-h-[min(23rem,55dvh)]",
      toolbarMenuOpen && "pointer-events-none",
    )}>
      {controls.groupBy === "none" || activeMobileGroup ? (
        <PanelEntries {...list} items={activeMobileGroup?.items ?? controls.filteredItems}
          dimension={activeMobileGroup?.kind} />
      ) : controls.groups.map(group => (
        <DimensionRow key={group.id} group={group} menu={menu} controls={controls} />
      ))}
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
          className={cn(floatingPanelRowClassName, !mobile && "min-h-6 py-0", pinned && controls.groupBy !== "none" && "px-0 ps-7 pe-2.5")}>
          {t("common.viewAll")}
        </button>
      </div>
    )}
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
        onPointerDown={pinned ? event => event.stopPropagation() : undefined}>
        <Icon size={13.5} aria-hidden />
      </button>
    </HoverHint>
  </>;
}

function FloatingPanel({ controls }: { controls: ViewControls }) {
  const { t } = useTranslation();
  const { position, onMove, gripRef } = controls;
  const { panel, style, dragHandle, onGripKeyDown } = usePanelPosition(position, onMove);
  useLiquidGlass(panel, { rim: "diagonal", refract: true });
  return createPortal(
    <section ref={panel} aria-label={t("chat.activePanel.title")} style={style}
      className={cn(
        "rounded-floating text-popover-foreground liquid-glass-panel",
        floatingPanelClassName,
        "group/panel floating-panel-surface host-no-drag fixed z-40 max-h-[calc(100dvh-1rem)]",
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
  const [filter, setFilter] = useState<ActiveDialogueFilter>(EMPTY_ACTIVE_DIALOGUE_FILTER);
  const [activeToolbarMenu, setActiveToolbarMenu] = useState<ToolbarMenuKind>(null);
  const [mobileGroupId, setMobileGroupId] = useState<string | null>(null);
  const [{ open, preview }, setPanel] = useState({ open: false, preview: false });
  const coarse = useMediaQuery("(pointer: coarse)");
  const fitsViewport = useCanFloatPanel();
  const hasRightDrawer = useHasOpenSidebarPanel();
  const canAutoPin = allowAutoPin && fitsViewport && !hasRightDrawer;
  const pinned = !mobile && (prefs.pinned ?? (canAutoPin && items.length > 0));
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
  // Flat mode folds visible siblings. Grouped rows retain split badges even when a sibling is filtered out.
  const splitSource = prefs.groupBy === "none" ? filteredItems : items;
  const splits = useMemo(() => splitGroups(splitSource), [splitSource]);
  const groups = useMemo(() => (prefs.groupBy === "none" ? [] : buildActiveDialogueGroups(filteredItems, prefs.groupBy, {
    statusLabel: (status) => t(`chat.activePanel.${status}`), generalLabel: t("chat.groups.all"),
  }, items)), [filteredItems, items, prefs.groupBy, t]);

  useEffect(() => {
    if (!mobile || !open || prefs.groupBy === "none") setMobileGroupId(null);
    else setMobileGroupId(c => c && groups.some(g => g.id === c) ? c : null);
  }, [groups, mobile, open, prefs.groupBy]);
  useEffect(() => { if (!pinned && !open) setActiveToolbarMenu(null); }, [open, pinned]);
  useEffect(() => { setActiveToolbarMenu(null); }, [mobile, pinned]);

  function togglePin() {
    changingMode.current = true;
    setOpen(false);
    const rect = popoverRef.current?.getBoundingClientRect();
    save({ ...prefs, pinned: !pinned, position: prefs.position ?? (rect ? { x: rect.left, y: rect.top } : null) });
  }

  useLayoutEffect(() => {
    if (pinned || (mobile && preview)) setOpen(false);
    if (changingMode.current) {
      (pinned ? gripRef : triggerRef).current?.focus({ preventScroll: true });
      changingMode.current = false;
    }
  }, [mobile, pinned, preview, setOpen]);

  const triggerVisible = !pinned && (items.length > 0 || open);
  useLiquidGlass(triggerRef, { rim: "along", refract: true, enabled: triggerVisible });

  const activeMobileGroup = mobile && mobileGroupId ? groups.find(group => group.id === mobileGroupId) : undefined;
  const dismiss = () => { if (!pinned) setOpen(false); };
  return {
    t, pinned, togglePin, open, setOpen, preview, setPanel, focusPopover, adoptPreview, closePreviewIfHovering,
    submenuGraceActiveRef, triggerRef, popoverRef, gripRef,
    position: prefs.position, onMove: (position: PanelPoint) => save({ ...prefs, position }),
    allItems: items, filteredItems, groups, groupBy: prefs.groupBy,
    setGroupBy(groupBy: ActiveDialogueGroupBy) {
      setMobileGroupId(null);
      save({ ...prefs, groupBy });
    },
    mobileGroupId, setMobileGroupId, activeMobileGroup, activeToolbarMenu, setActiveToolbarMenu,
    filter, filterCount: countActiveFilters(filter),
    toggleStatus: (status: ActiveDialogueStatus) => setFilter(p => ({ ...p, statuses: toggleFilterValue(p.statuses, status) })),
    toggleProject: (key: string) => setFilter(p => ({ ...p, projects: toggleFilterValue(p.projects, key) })),
    clearFilters: () => setFilter(EMPTY_ACTIVE_DIALOGUE_FILTER),
    onOpenOverview: pinned || !onOpenOverview ? onOpenOverview : () => { dismiss(); onOpenOverview(); },
    list: {
      activeKey, visibleKeys, mobile, splits, suspendSubmenus: activeToolbarMenu !== null,
      touch: mobile || coarse, onTogglePinTopic, getArchiveAction, adoptPreview,
      // WebKit can skip the desktop popover's actions without explicit tab stops.
      tabIndex: mobile || pinned ? undefined : 0 as const,
      onSelectSession(key: string) {
        dismiss();
        onSelectSession(key);
      },
    },
  };
}

function Panel(props: ActiveDialoguesPanelProps) {
  const { items, mobile } = props;
  const controls = usePanel(props);
  const { t, open, preview, setOpen, setPanel, focusPopover, triggerRef, popoverRef, submenuGraceActiveRef } = controls;
  const hoverOpenTimerRef = useRef<number>();
  const cancelHoverOpen = useCallback(() => {
    window.clearTimeout(hoverOpenTimerRef.current);
    hoverOpenTimerRef.current = undefined;
  }, []);
  useEffect(() => cancelHoverOpen, [cancelHoverOpen]);
  useEffect(() => {
    if (open || controls.pinned) cancelHoverOpen();
  }, [cancelHoverOpen, controls.pinned, open]);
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
    {!mobile && (
      <span className="hidden max-w-[14rem] truncate tabular-nums lg:inline">
        <RollingNumber value={count} numericValue={items.length} />
      </span>
    )}
  </button>;

  const list = <PanelList controls={controls} />;
  if (mobile) {
    const { activeMobileGroup, mobileGroupId, setMobileGroupId } = controls;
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
                <ToolbarControls controls={controls} />
              </>
            ) : (
              <>
                <DialogTitle className="min-w-0 flex-1 truncate px-1 text-sm font-medium text-muted-foreground">
                  {t("chat.activePanel.title")}
                </DialogTitle>
                <ToolbarControls controls={controls} />
              </>
            )}
          </header>
          <div className="min-h-0 overflow-x-hidden">
            <SlideSwap
              contentKey={mobileGroupId ?? "root"}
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

  return <Popover modal={false} open={open} onOpenChange={next => {
    cancelHoverOpen();
    setOpen(next);
  }}>
    <div className="contents" onPointerLeave={event => {
      cancelHoverOpen();
      if (event.pointerType === "mouse" && preview) {
        if (event.relatedTarget instanceof Element && event.relatedTarget.closest("[data-active-dialogue-submenu]")) return;
        if (submenuGraceActiveRef.current?.({ x: event.clientX, y: event.clientY })) return;
        setOpen(false);
      }
    }}>
      <PopoverTrigger asChild onPointerEnter={event => {
        if (event.pointerType !== "mouse" || open) return;
        cancelHoverOpen();
        hoverOpenTimerRef.current = window.setTimeout(() => {
          hoverOpenTimerRef.current = undefined;
          setPanel(last => last.open ? last : { open: true, preview: true });
        }, HOVER_OPEN_INTENT_MS);
      }} onPointerLeave={() => {
        cancelHoverOpen();
      }} onPointerDown={() => {
        cancelHoverOpen();
      }} onClick={event => {
        cancelHoverOpen();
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
          <DesktopControls controls={controls} />
        </header>
        {list}
      </PopoverContent>
    </div>
  </Popover>;
}
