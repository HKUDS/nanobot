import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type ReactNode, type RefObject } from "react";
import { createPortal } from "react-dom";
import { Check, ChevronRight, Columns2, ErrorTaskIcon, FolderOpen, GripVertical, Pin, PinOff, QueuedTaskIcon, WorkspaceIcon } from "@/icons";
import { useTranslation } from "react-i18next";

import {
  floatingPanelClassName,
  floatingPanelEmptyClassName,
  floatingPanelFooterClassName,
  floatingPanelHeaderClassName,
  floatingPanelListClassName,
  floatingPanelRowClassName,
  floatingPanelTitleClassName,
} from "@/components/ui/floating-surface";
import { Dialog, DialogContent, DialogTitle, DialogTrigger } from "@/components/ui/dialog";
import { DisclosureContent } from "@/components/ui/disclosure";
import { HoverHint } from "@/components/ui/hover-hint";
import { LoadingRing } from "@/components/ui/loading-ring";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { SegmentedControl } from "@/components/ui/segmented-control";
import { useHasOpenSidebarPanel } from "@/components/ui/sidebar-panel";
import type { ActiveDialogue } from "@/hooks/use-active-dialogues";
import { useLiquidGlass } from "@/lib/liquid-glass";
import { cn } from "@/lib/utils";
import { readPanelPreferences, useCanFloatPanel, usePanelPosition, writePanelPreferences, type PanelPoint, type PanelPreferences } from "./active-panel-position";

export interface ActiveDialoguesPanelProps {
  items: readonly ActiveDialogue[];
  activeKey?: string | null;
  visibleKeys?: ReadonlySet<string>;
  allowAutoPin?: boolean;
  onSelectSession(key: string): void;
  onOpenOverview?: () => void;
  onPinnedChange?: (pinned: boolean) => void;
  mobile: boolean;
}

type Actions = Pick<ActiveDialoguesPanelProps, "items" | "activeKey" | "visibleKeys" | "onSelectSession" | "onOpenOverview">;
type ProjectView = {
  view: PanelPreferences["view"];
  setView(view: PanelPreferences["view"]): void;
  open: ReadonlyMap<string, boolean>;
  toggle(key: string, expanded: boolean): void;
};
const control = "host-no-drag inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-control text-muted-foreground hover:bg-foreground/[0.055] hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring";

function PanelViewSelector({ view, setView }: Pick<ProjectView, "view" | "setView">) {
  const { t } = useTranslation();
  return (
    <div className="host-no-drag min-w-0" onPointerDown={event => event.stopPropagation()}>
      <SegmentedControl mode="radio" ariaLabel={t("chat.activePanel.viewMode")} value={view} onChange={setView}
        options={[
          { value: "list", label: t("chat.activePanel.byChat") },
          { value: "project", label: t("chat.activePanel.byProject") },
        ]}
        className="flex min-h-0 gap-0.5 p-0.5 text-xs"
        itemClassName="px-2 py-1 leading-4 [@media(pointer:coarse)]:min-h-11" />
    </div>
  );
}

const panelRow =
  "group/row host-no-drag flex w-full items-center justify-between gap-2.5 rounded-control px-2.5 py-1.5 text-start transition-colors hover:bg-foreground/[0.045] focus-visible:bg-foreground/[0.06] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring";
const metaEmphasis =
  "transition-opacity duration-150 media-hover:opacity-75 media-hover:group-hover/panel:opacity-90 media-hover:group-hover/row:opacity-100 media-hover:group-focus-visible/row:opacity-100";

function StatusGlyph({ reason }: { reason: ActiveDialogue["reason"] }) {
  const { t } = useTranslation();
  if (reason === "recent" || reason === "viewed") return null;
  const label = t(`chat.activePanel.${reason}`);
  return (
    <HoverHint content={label} side="left">
      <span
        role="img"
        aria-label={label}
        className="inline-flex h-4 w-4 shrink-0 items-center justify-center"
      >
        {reason === "running" ? (
          <LoadingRing className="h-3 w-3 text-foreground/65" />
        ) : reason === "recovery" ? (
          <ErrorTaskIcon className="h-3.5 w-3.5 text-amber-600 dark:text-amber-400" aria-hidden />
        ) : reason === "queued" ? (
          <QueuedTaskIcon className="h-3.5 w-3.5 text-muted-foreground/70" aria-hidden />
        ) : (
          <svg viewBox="0 0 16 16" fill="none" className="h-3.5 w-3.5 text-[#d97742] dark:text-[#ea8c55]" aria-hidden>
            <circle cx="8" cy="8" r="5.65" stroke="currentColor" strokeWidth="1.25" strokeOpacity="0.28" />
            <circle cx="8" cy="8" r="2.55" fill="currentColor" />
          </svg>
        )}
      </span>
    </HoverHint>
  );
}

const REASON_PRIORITY: Record<ActiveDialogue["reason"], number> = {
  recovery: 5,
  running: 4,
  queued: 3,
  updated: 2,
  recent: 1,
  viewed: 0,
};

type PanelEntry =
  | { kind: "single"; item: ActiveDialogue }
  | { kind: "group"; tabKey: string; title: string; items: ActiveDialogue[]; reason: ActiveDialogue["reason"] };

/**
 * Fold split-pane siblings into the slot of the earliest-joined session in the group,
 * preserving append-only order stability for all top-level rows.
 */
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

/** Keep rows (including running status indicators) only while open or sliding closed. */
function SessionRowsDisclosure({ id, open, className, children }: {
  id: string; open: boolean; className?: string; children: () => ReactNode;
}) {
  const [retained, setRetained] = useState(open);
  useEffect(() => { if (open) setRetained(true); }, [open]);
  const release = useCallback(() => setRetained(false), []);
  return <DisclosureContent id={id} open={open} className={className} onExitComplete={retained ? release : undefined}>
    {(open || retained) && children()}
  </DisclosureContent>;
}

function GroupCascadingRow({
  entry,
  activeKey,
  visibleKeys,
  onSelectSession,
  tabIndex,
  mobile,
}: {
  entry: Extract<PanelEntry, { kind: "group" }>;
  activeKey?: string | null;
  visibleKeys?: ReadonlySet<string>;
  onSelectSession(key: string): void;
  tabIndex?: 0;
  mobile: boolean;
}) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const panesId = useId();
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

  const anchor = entry.items[0];
  const activeChild = entry.items.find((item) => item.key === activeKey);
  const isVisible = entry.items.some((item) => Boolean(visibleKeys?.has(item.key)));
  const isActive = Boolean(activeChild);
  const targetKey = activeChild?.key ?? anchor.key;
  const paneCountLabel = t("workbench.paneCount", { count: entry.items.length });

  const renderChildButton = (child: ActiveDialogue) => {
    const childActive = activeKey !== undefined ? child.key === activeKey : false;
    const childVisible = Boolean(visibleKeys?.has(child.key));
    return (
      <button
        key={child.key}
        type="button"
        aria-current={childActive ? "page" : undefined}
        data-pane-state={childActive ? "active" : childVisible ? "visible" : undefined}
        className={cn(
          "host-no-drag flex min-h-8 w-full items-center gap-2 rounded-control px-2.5 py-1.5 text-start text-[13px] leading-[1.35] transition-colors hover:bg-foreground/[0.055] focus-visible:bg-foreground/[0.06] focus-visible:outline-none",
          childActive ? "bg-foreground/[0.06] font-medium text-foreground" : "text-foreground/80 hover:text-foreground",
        )}
        onClick={() => {
          setOpen(false);
          onSelectSession(child.key);
        }}
      >
        {child.handle ? (
          <span className="max-w-20 shrink-0 truncate font-mono text-[11px] font-normal text-muted-foreground/60">
            @{child.handle.name}
          </span>
        ) : null}
        <span className="min-w-0 flex-1 truncate">{child.title}</span>
        <StatusGlyph reason={child.reason} />
        {childActive ? <Check className="h-3.5 w-3.5 shrink-0 text-foreground/85" aria-hidden /> : null}
      </button>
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
            <StatusGlyph reason={entry.reason} />
          </button>
          <button
            type="button"
            aria-expanded={open}
            aria-controls={panesId}
            aria-label={t("workbench.panesInTab", { title: entry.title })}
            onClick={() => setOpen((current) => !current)}
            className="host-no-drag mr-1 inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-control text-muted-foreground/75 transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          >
            <ChevronRight className={cn("h-3.5 w-3.5 transition-transform duration-150 ease-out motion-reduce:transition-none", open && "rotate-90")} aria-hidden />
          </button>
        </div>
        <SessionRowsDisclosure id={panesId} open={open} className="ms-3.5 space-y-0.5 ps-2 pb-1 pt-0.5">
          {() => entry.items.map(renderChildButton)}
        </SessionRowsDisclosure>
      </li>
    );
  }

  return (
    <li>
      <Popover modal={false} open={open} onOpenChange={setOpen}>
        <PopoverTrigger asChild>
          <button
            type="button"
            tabIndex={tabIndex}
            data-testid={`active-dialogue-group-${entry.tabKey}`}
            aria-current={isActive ? "page" : undefined}
            data-pane-state={isActive ? "active" : isVisible ? "visible" : undefined}
            className={cn(
              panelRow,
              isActive ? "bg-foreground/[0.06] text-foreground" : "text-foreground/85 hover:text-foreground",
              open && !isActive && "bg-foreground/[0.045]",
            )}
            onPointerEnter={(event) => {
              if (event.pointerType === "mouse") {
                cancelClose();
                setOpen(true);
              }
            }}
            onPointerLeave={(event) => {
              if (event.pointerType === "mouse") scheduleClose();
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
              <span className={cn("flex min-w-0 items-center gap-1.5 text-[11.5px] leading-[1.3] text-muted-foreground/65", metaEmphasis)}>
                <Columns2 className="h-3 w-3 shrink-0" aria-hidden />
                <span className="shrink-0">{paneCountLabel}</span>
                {anchor.handle ? <span className="min-w-0 truncate">@{anchor.handle.name}</span> : null}
              </span>
            </span>
            <span className="flex shrink-0 items-center gap-1">
              <StatusGlyph reason={entry.reason} />
              <ChevronRight className="h-3.5 w-3.5 text-muted-foreground/65" aria-hidden />
            </span>
          </button>
        </PopoverTrigger>
        <PopoverContent
          ref={submenuRef}
          side="right"
          align="start"
          alignOffset={-6}
          sideOffset={14}
          collisionPadding={8}
          data-active-dialogue-submenu=""
          data-testid={`active-dialogue-group-menu-${entry.tabKey}`}
          onOpenAutoFocus={(event) => event.preventDefault()}
          onCloseAutoFocus={(event) => event.preventDefault()}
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
          <div className="space-y-0.5">
            {entry.items.map(renderChildButton)}
          </div>
        </PopoverContent>
      </Popover>
    </li>
  );
}

type ListProps = Actions & { tabIndex?: 0; mobile?: boolean };

function PanelEntries({ items, activeKey, visibleKeys, onSelectSession, tabIndex, mobile = false, grouped = false }: ListProps & { grouped?: boolean }) {
  const entries = useMemo(() => groupActiveDialogues(items), [items]);
  return <>{entries.map((entry) => {
        if (entry.kind === "group") {
          return (
            <GroupCascadingRow
              key={entry.tabKey}
              entry={entry}
              activeKey={activeKey}
              visibleKeys={visibleKeys}
              onSelectSession={onSelectSession}
              tabIndex={tabIndex}
              mobile={mobile}
            />
          );
        }
        const { key, title, handle, projectName, reason } = entry.item;
        const isVisible = Boolean(visibleKeys?.has(key));
        const isActive = activeKey !== undefined
          ? key === activeKey
          : isVisible && visibleKeys?.size === 1;
        const hasMeta = Boolean((!grouped && projectName) || handle);
        return <li key={key}>
          <button
            type="button"
            tabIndex={tabIndex}
            aria-current={isActive ? "page" : undefined}
            data-pane-state={isActive ? "active" : isVisible ? "visible" : undefined}
            className={cn(
              panelRow,
              isActive ? "bg-foreground/[0.06] text-foreground" : "text-foreground/85 hover:text-foreground",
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
                <span className={cn("flex min-w-0 items-center gap-2 text-[11.5px] leading-[1.3] text-muted-foreground/65", metaEmphasis)}>
                  {!grouped && projectName && <span className="min-w-0 truncate">{projectName}</span>}
                  {handle && <span className="shrink-0">@{handle.name}</span>}
                </span>
              )}
            </span>
            <StatusGlyph reason={reason} />
          </button>
        </li>;
      })}</>;
}

const projectIconMotion = "transition-[transform,opacity] duration-200 ease-in-out motion-reduce:transition-none";

function ProjectGroup({ projectKey, expanded, onToggle, ...props }: ListProps & {
  projectKey: string;
  expanded: boolean;
  onToggle(): void;
}) {
  const { t } = useTranslation();
  const id = useId();
  const name = props.items[0].projectName ?? t("chat.activePanel.general");

  return <li>
    <button type="button" tabIndex={props.tabIndex} aria-expanded={expanded} aria-controls={id} title={projectKey || undefined}
      className={cn(floatingPanelRowClassName, "gap-1.5 font-medium")} onClick={onToggle}>
      <ChevronRight aria-hidden className={cn("size-3 shrink-0 text-muted-foreground", projectIconMotion, expanded && "rotate-90")} />
      <span aria-hidden className="grid size-3.5 shrink-0 text-muted-foreground [&>svg]:col-start-1 [&>svg]:row-start-1 [&>svg]:size-full">
        <WorkspaceIcon className={cn(projectIconMotion, expanded && "opacity-0")} />
        <FolderOpen className={cn("origin-bottom-left", projectIconMotion, !expanded && "scale-y-75 opacity-0")} />
      </span>
      <span className="min-w-0 truncate">{name}</span>
      <span className="ms-auto shrink-0 text-xs font-normal tabular-nums text-muted-foreground">{props.items.length}</span>
    </button>
    <SessionRowsDisclosure id={id} open={expanded}>
      {() => <ul aria-label={name} className="ms-8 space-y-0.5 pb-1">
        <PanelEntries {...props} grouped />
      </ul>}
    </SessionRowsDisclosure>
  </li>;
}

function PanelList({ projects, ...props }: ListProps & { projects: ProjectView }) {
  const { t } = useTranslation();
  const { items, activeKey, tabIndex, onOpenOverview } = props;
  const listEnd = useRef<HTMLLIElement>(null);
  const groups = useMemo(() => {
    const map = new Map<string, ActiveDialogue[]>();
    if (projects.view === "project") for (const item of items) {
      const key = item.projectKey ?? "";
      const group = map.get(key);
      if (group) group.push(item);
      else map.set(key, [item]);
    }
    return map;
  }, [items, projects.view]);
  const currentProject = (items.find(item => item.key === activeKey) ?? items[0])?.projectKey ?? "";
  useEffect(() => {
    const end = listEnd.current;
    const list = end?.parentElement;
    if (!end || !list) return;
    const observer = new IntersectionObserver(entries => {
      list.toggleAttribute("data-more-below", !entries[entries.length - 1].isIntersecting);
    }, { root: list, rootMargin: "0px 0px 1px" });
    observer.observe(end);
    return () => observer.disconnect();
  }, []);
  return <>
    <ul className={cn(floatingPanelListClassName, "max-h-[min(23rem,55dvh)]",
      "data-[more-below]:[mask-image:linear-gradient(to_bottom,black_calc(100%-16px),transparent)]",
      "forced-colors:![mask-image:none] forced-colors:[scrollbar-width:auto] forced-colors:[&::-webkit-scrollbar]:block")}>
      {projects.view === "list" ? <PanelEntries {...props} /> : Array.from(groups, ([key, rows]) => {
        const expanded = projects.open.get(key) ?? (key === currentProject);
        return <ProjectGroup key={key} {...props} items={rows} projectKey={key} expanded={expanded}
          onToggle={() => projects.toggle(key, !expanded)} />;
      })}
      <li ref={listEnd} aria-hidden="true" className="!mt-0 h-px" />
    </ul>
    {!items.length && <p className={floatingPanelEmptyClassName}>{t("chat.activePanel.empty")}</p>}
    {onOpenOverview && (
      <div className={cn(floatingPanelFooterClassName, "border-0")}>
        <button type="button" tabIndex={tabIndex} className={floatingPanelRowClassName} onClick={onOpenOverview}>{t("common.viewAll")}</button>
      </div>
    )}
  </>;
}

function FloatingPanel({ position, onMove, onUnpin, gripRef, projects, ...actions }: Actions & {
  projects: ProjectView;
  position: PanelPoint | null;
  onMove(point: PanelPoint): void;
  onUnpin(): void;
  gripRef: RefObject<HTMLButtonElement>;
}) {
  const { t } = useTranslation();
  const { panel, style, dragHandle, onGripKeyDown } = usePanelPosition(position, onMove);
  useLiquidGlass(panel, { rim: "diagonal", refract: true });
  return createPortal(
    <section ref={panel} aria-label={t("chat.activePanel.title")} style={style}
      className={cn(
        "rounded-floating text-popover-foreground liquid-glass-panel",
        floatingPanelClassName,
        "group/panel floating-panel-surface host-no-drag fixed z-40 w-[21.5rem] max-h-[calc(100dvh-1rem)]",
      )}>
      <header
        className={cn(floatingPanelHeaderClassName, "border-0 touch-none cursor-grab select-none active:cursor-grabbing")}
        {...dragHandle}
      >
        <HoverHint content={t("chat.activePanel.move")}>
          <button ref={gripRef} type="button" aria-label={t("chat.activePanel.move")}
            aria-keyshortcuts="ArrowLeft ArrowRight ArrowUp ArrowDown" onKeyDown={onGripKeyDown}
            className={cn(control, "cursor-grab active:cursor-grabbing")}>
            <GripVertical size={14} aria-hidden />
          </button>
        </HoverHint>
        <span className={floatingPanelTitleClassName}>{t("chat.activePanel.title")}</span>
        <PanelViewSelector {...projects} />
        <HoverHint content={t("chat.activePanel.unpin")}>
          <button type="button" className={control} onPointerDown={e => e.stopPropagation()} onClick={onUnpin}
            aria-label={t("chat.activePanel.unpin")}>
            <PinOff size={13.5} aria-hidden />
          </button>
        </HoverHint>
      </header>
      <PanelList {...actions} projects={projects} />
    </section>, document.body,
  );
}

export function ActiveDialoguesPanel({ items, activeKey, visibleKeys, allowAutoPin = true, onSelectSession, onOpenOverview, onPinnedChange, mobile }: ActiveDialoguesPanelProps) {
  const { t } = useTranslation();
  const [prefs, setPrefs] = useState(readPanelPreferences);
  const [openProjects, setOpenProjects] = useState<ReadonlyMap<string, boolean>>(() => new Map());
  const [{ open, preview }, setPanel] = useState({ open: false, preview: false });
  const fitsViewport = useCanFloatPanel();
  const hasRightDrawer = useHasOpenSidebarPanel();
  const canAutoPin = allowAutoPin && fitsViewport && !hasRightDrawer;
  const pinned = !mobile && (prefs.pinned ?? (canAutoPin && items.length > 0));
  const triggerRef = useRef<HTMLButtonElement>(null);
  const gripRef = useRef<HTMLButtonElement>(null);
  const popoverRef = useRef<HTMLDivElement>(null);
  const changingMode = useRef(false);
  function focusPopover() {
    const panel = popoverRef.current;
    if (panel && !panel.contains(document.activeElement)) panel.focus({ preventScroll: true });
  }
  function setOpen(open: boolean) {
    // Radix restores focus after closing; remember if this was only a preview.
    setPanel(last => open ? { open, preview: false } : { ...last, open });
    if (open) focusPopover(); // A preview can still be mounted during its exit animation.
  }
  function save(value: PanelPreferences) { setPrefs(value); writePanelPreferences(value); }
  const projects: ProjectView = {
    view: prefs.view, setView: view => save({ ...prefs, view }), open: openProjects,
    toggle: (key, expanded) => setOpenProjects(previous => new Map(previous).set(key, expanded)),
  };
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
  }, [mobile, pinned, preview]);

  const triggerVisible = !pinned && (items.length > 0 || open);
  useLiquidGlass(triggerRef, { rim: "along", refract: true, enabled: triggerVisible });

  if (pinned) return <FloatingPanel projects={projects} position={prefs.position} onMove={position => save({ ...prefs, position })}
    onUnpin={togglePin} gripRef={gripRef} items={items} activeKey={activeKey} visibleKeys={visibleKeys} onSelectSession={onSelectSession} onOpenOverview={onOpenOverview} />;
  if (!items.length && !open) return null;
  const count = t("chat.activePanel.count", { count: items.length });
  const reasons = new Set(items.map(item => item.reason));
  const dot = reasons.has("recovery") ? "bg-amber-500 dark:bg-amber-400"
    : reasons.has("updated") && !reasons.has("running") && !reasons.has("queued") ? "bg-[#d97742]/85 dark:bg-[#ea8c55]/85"
    : "bg-foreground/45 dark:bg-foreground/50";
  const trigger = <button type="button" ref={triggerRef} data-testid="live-pulse-trigger" aria-label={count}
    className="liquid-glass-capsule host-no-drag inline-flex h-9 items-center gap-1.5 rounded-full ps-2.5 pe-3 text-[12px] font-medium leading-[1.25] text-foreground/80 transition-colors duration-150 hover:text-foreground data-[state=open]:text-foreground lg:ps-3 lg:pe-4">
    <span aria-hidden className={cn("h-1.5 w-1.5 shrink-0 rounded-full", dot)} />
    <span className={cn("tabular-nums", !mobile && "lg:hidden")}>{items.length}</span>
    {!mobile && <span className="hidden max-w-[14rem] truncate tabular-nums lg:inline">{count}</span>}
  </button>;

  // Explicit tab stops keep the desktop popover's actions reachable in WebKit.
  const list = <PanelList projects={projects} items={items} activeKey={activeKey} visibleKeys={visibleKeys} mobile={mobile} tabIndex={mobile ? undefined : 0}
    onSelectSession={key => { setOpen(false); onSelectSession(key); }}
    onOpenOverview={onOpenOverview ? () => { setOpen(false); onOpenOverview(); } : undefined} />;

  if (mobile) {
    return (
      <Dialog open={open && !preview} onOpenChange={setOpen}>
        <DialogTrigger asChild>{trigger}</DialogTrigger>
        <DialogContent
          placement="bottom"
          aria-describedby={undefined}
          overlayClassName="bg-black/25 backdrop-blur-[8px]"
          className="gap-2 p-4 pt-5 pb-[max(1rem,env(safe-area-inset-bottom))] outline-none"
        >
          <header className="flex items-center justify-between gap-2 px-2">
            <DialogTitle className="text-sm font-medium text-muted-foreground">
              {t("chat.activePanel.title")}
            </DialogTitle>
            <PanelViewSelector {...projects} />
          </header>
          {list}
        </DialogContent>
      </Dialog>
    );
  }

  return <Popover modal={false} open={open} onOpenChange={setOpen}>
    <div className="contents" onPointerLeave={event => {
      if (event.pointerType === "mouse" && preview) {
        if (event.relatedTarget instanceof Element && event.relatedTarget.closest("[data-active-dialogue-submenu]")) return;
        setOpen(false);
      }
    }}>
      <PopoverTrigger asChild onPointerEnter={event => {
        if (event.pointerType === "mouse" && !open) setPanel({ open: true, preview: true });
      }} onClick={event => {
        if (!open || !preview) return;
        event.preventDefault(); // A click keeps an already previewed panel open.
        setOpen(true);
      }}>{trigger}</PopoverTrigger>
      <PopoverContent ref={popoverRef} align="start" sideOffset={8} collisionPadding={8} aria-label={t("chat.activePanel.title")}
        onOpenAutoFocus={event => {
          event.preventDefault();
          if (!preview) focusPopover();
        }}
        onCloseAutoFocus={event => { if (preview) event.preventDefault(); }}
        onInteractOutside={event => {
          // Clicking the trigger adopts the preview; it is not an outside interaction.
          if (event.target instanceof Node && triggerRef.current?.contains(event.target)) event.preventDefault();
        }}
        onFocusCapture={() => { if (open && preview) setOpen(true); }}
        className={cn(floatingPanelClassName, "liquid-glass-panel group/panel relative w-80 max-h-[var(--radix-popover-content-available-height)] overflow-visible data-[state=closed]:pointer-events-none",
          // Keep the visual gap traversable even if the pointer stops halfway.
          "before:absolute before:inset-x-0 before:h-[8px] data-[side=bottom]:before:bottom-full data-[side=top]:before:top-full")}>
        <header className={cn(floatingPanelHeaderClassName, "border-0 ps-2.5")}>
          <span className={cn(floatingPanelTitleClassName, "lg:hidden")}>{t("chat.activePanel.title")}</span>
          <PanelViewSelector {...projects} />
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
