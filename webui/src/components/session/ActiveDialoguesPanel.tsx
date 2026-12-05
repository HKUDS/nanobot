import { useLayoutEffect, useRef, useState, type RefObject } from "react";
import { createPortal } from "react-dom";
import { ErrorTaskIcon, GripVertical, Pin, PinOff, QueuedTaskIcon } from "@/icons";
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
import { HoverHint } from "@/components/ui/hover-hint";
import { LoadingRing } from "@/components/ui/loading-ring";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { useHasOpenSidebarPanel } from "@/components/ui/sidebar-panel";
import type { ActiveDialogue } from "@/hooks/use-active-dialogues";
import { useLiquidGlass } from "@/lib/liquid-glass";
import { cn } from "@/lib/utils";
import { readPanelPreferences, useCanFloatPanel, usePanelPosition, writePanelPreferences, type PanelPoint, type PanelPreferences } from "./active-panel-position";

export interface ActiveDialoguesPanelProps {
  items: readonly ActiveDialogue[];
  activeKey?: string | null;
  visibleKeys?: ReadonlySet<string>;
  allowPin?: boolean;
  onSelectSession(key: string): void;
  onOpenOverview?: () => void;
  mobile: boolean;
}

type Actions = Pick<ActiveDialoguesPanelProps, "items" | "activeKey" | "visibleKeys" | "onSelectSession" | "onOpenOverview">;
const control = "host-no-drag inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-control text-muted-foreground hover:bg-foreground/[0.055] hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring";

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

function PanelList({ items, activeKey, visibleKeys, onSelectSession, onOpenOverview, tabIndex }: Actions & { tabIndex?: 0 }) {
  const { t } = useTranslation();
  return <>
    <ul className={floatingPanelListClassName}>
      {items.map(({ key, title, handle, projectName, reason }) => {
        const isVisible = Boolean(visibleKeys?.has(key));
        const isActive = activeKey !== undefined
          ? key === activeKey
          : isVisible && visibleKeys?.size === 1;
        const hasMeta = Boolean(projectName || handle);
        return <li key={key}>
          <button
            type="button"
            tabIndex={tabIndex}
            aria-current={isActive ? "page" : undefined}
            data-pane-state={isActive ? "active" : isVisible ? "visible" : undefined}
            className={cn(
              panelRow,
              isActive
                ? "relative bg-foreground/[0.08] text-foreground dark:bg-white/[0.10] before:pointer-events-none before:absolute before:inset-y-1.5 before:start-0.5 before:w-[2.5px] before:rounded-full before:bg-foreground/70"
                : isVisible
                  ? "bg-foreground/[0.03] text-foreground/90 ring-1 ring-inset ring-foreground/[0.08] dark:bg-white/[0.04] dark:ring-white/[0.10]"
                  : "text-foreground/80 hover:text-foreground",
            )}
            onClick={() => onSelectSession(key)}
          >
            <span className="flex min-w-0 flex-1 flex-col gap-0.5">
              <span
                className={cn(
                  "block truncate text-[13px] leading-[1.35]",
                  isActive ? "font-medium text-foreground" : isVisible ? "font-normal text-foreground/90" : "font-normal",
                )}
              >
                {title}
              </span>
              {hasMeta && (
                <span className={cn("flex min-w-0 items-center gap-2 text-[11.5px] leading-[1.3] text-muted-foreground/65", metaEmphasis)}>
                  {projectName && <span className="min-w-0 truncate">{projectName}</span>}
                  {handle && <span className="shrink-0">@{handle.name}</span>}
                </span>
              )}
            </span>
            <StatusGlyph reason={reason} />
          </button>
        </li>;
      })}
    </ul>
    {!items.length && <p className={floatingPanelEmptyClassName}>{t("chat.activePanel.empty")}</p>}
    {onOpenOverview && (
      <div className={floatingPanelFooterClassName}>
        <button type="button" tabIndex={tabIndex} className={floatingPanelRowClassName} onClick={onOpenOverview}>{t("common.viewAll")}</button>
      </div>
    )}
  </>;
}

function FloatingPanel({ position, onMove, onUnpin, gripRef, ...actions }: Actions & {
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
        "group/panel floating-panel-surface host-no-drag fixed z-40 max-h-[calc(100dvh-1rem)]",
      )}>
      <header
        className={cn(floatingPanelHeaderClassName, "touch-none cursor-grab select-none active:cursor-grabbing")}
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
        <HoverHint content={t("chat.activePanel.unpin")}>
          <button type="button" className={control} onPointerDown={e => e.stopPropagation()} onClick={onUnpin}
            aria-label={t("chat.activePanel.unpin")}>
            <PinOff size={13.5} aria-hidden />
          </button>
        </HoverHint>
      </header>
      <PanelList {...actions} />
    </section>, document.body,
  );
}

export function ActiveDialoguesPanel({ items, activeKey, visibleKeys, allowPin = true, onSelectSession, onOpenOverview, mobile }: ActiveDialoguesPanelProps) {
  const { t } = useTranslation();
  const [prefs, setPrefs] = useState(readPanelPreferences);
  const [{ open, preview }, setPanel] = useState({ open: false, preview: false });
  const fitsViewport = useCanFloatPanel();
  const hasRightDrawer = useHasOpenSidebarPanel();
  const canPin = !mobile && allowPin && fitsViewport && !hasRightDrawer;
  const pinned = canPin && prefs.pinned === true;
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
  function togglePin() {
    if (!pinned && !canPin) return;
    changingMode.current = true;
    setOpen(false);
    const rect = popoverRef.current?.getBoundingClientRect();
    save({ pinned: !pinned, position: prefs.position ?? (rect ? { x: rect.left, y: rect.top } : null) });
  }
  useLayoutEffect(() => {
    if (pinned || (mobile && preview)) setOpen(false);
    if (changingMode.current) {
      (pinned ? gripRef : triggerRef).current?.focus({ preventScroll: true });
      changingMode.current = false;
    }
  }, [mobile, pinned, preview]);

  const triggerVisible = !pinned && (items.length > 0 || open);
  useLiquidGlass(triggerRef, { rim: "along", refract: true, enabled: triggerVisible });

  if (pinned) return <FloatingPanel position={prefs.position} onMove={position => save({ ...prefs, position })}
    onUnpin={togglePin} gripRef={gripRef} items={items} activeKey={activeKey} visibleKeys={visibleKeys} onSelectSession={onSelectSession} onOpenOverview={onOpenOverview} />;
  if (!items.length && !open) return null;
  const count = t("chat.activePanel.count", { count: items.length });
  const reasons = new Set(items.map(item => item.reason));
  const dot = reasons.has("recovery") ? "bg-amber-500 dark:bg-amber-400"
    : reasons.has("updated") && !reasons.has("running") && !reasons.has("queued") ? "bg-[#d97742]/85 dark:bg-[#ea8c55]/85"
    : "bg-foreground/45 dark:bg-foreground/50";
  const trigger = <button type="button" ref={triggerRef} data-testid="live-pulse-trigger" aria-label={count}
    className="liquid-glass-capsule host-no-drag inline-flex h-9 items-center gap-1.5 rounded-full px-3 text-[12px] font-medium leading-none text-foreground/80 transition-colors duration-150 hover:text-foreground data-[state=open]:text-foreground">
    <span aria-hidden className={cn("h-1.5 w-1.5 shrink-0 rounded-full", dot)} />
    <span className={cn("tabular-nums", !mobile && "lg:hidden")}>{items.length}</span>
    {!mobile && <span className="hidden max-w-[14rem] truncate tabular-nums lg:inline">{count}</span>}
  </button>;

  // Explicit tab stops keep the desktop popover's actions reachable in WebKit.
  const list = <PanelList items={items} activeKey={activeKey} visibleKeys={visibleKeys} tabIndex={mobile ? undefined : 0}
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
          <DialogTitle className="px-2 pb-1 text-sm font-medium text-muted-foreground">
            {t("chat.activePanel.title")}
          </DialogTitle>
          {list}
        </DialogContent>
      </Dialog>
    );
  }

  return <Popover modal={false} open={open} onOpenChange={setOpen}>
    <div className="contents" onPointerLeave={event => {
      if (event.pointerType === "mouse" && preview) setOpen(false);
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
        className={cn(floatingPanelClassName, "liquid-glass-panel group/panel relative max-h-[var(--radix-popover-content-available-height)] overflow-visible data-[state=closed]:pointer-events-none",
          // Keep the visual gap traversable even if the pointer stops halfway.
          "before:absolute before:inset-x-0 before:h-[8px] data-[side=bottom]:before:bottom-full data-[side=top]:before:top-full")}>
        <header className={cn(floatingPanelHeaderClassName, "ps-2.5")}>
          <span className={floatingPanelTitleClassName}>{t("chat.activePanel.title")}</span>
          {canPin && (
            <HoverHint content={t("chat.activePanel.pin")}>
              <button type="button" tabIndex={0} className={control} onClick={togglePin} aria-label={t("chat.activePanel.pin")}>
                <Pin size={13.5} aria-hidden />
              </button>
            </HoverHint>
          )}
        </header>
        {list}
      </PopoverContent>
    </div>
  </Popover>;
}
