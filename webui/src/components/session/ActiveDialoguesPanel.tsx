import { useId, useLayoutEffect, useRef, useState, type RefObject } from "react";
import { createPortal } from "react-dom";
import { GripVertical, Pin, PinOff } from "lucide-react";
import { useTranslation } from "react-i18next";

import { floatingSurfaceVisualClassName } from "@/components/ui/floating-surface";
import { LoadingRing } from "@/components/ui/loading-ring";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import type { ActiveDialogue } from "@/hooks/use-active-dialogues";
import { cn } from "@/lib/utils";
import { MutedHandleBadge } from "./SessionVisuals";
import { readPanelPreferences, usePanelPosition, writePanelPreferences, type PanelPoint, type PanelPreferences } from "./active-panel-position";

export interface ActiveDialoguesPanelProps {
  items: readonly ActiveDialogue[];
  visibleKeys?: ReadonlySet<string>;
  onSelectSession(key: string): void;
  onOpenOverview?: () => void;
  mobile: boolean;
}

type Actions = Pick<ActiveDialoguesPanelProps, "items" | "visibleKeys" | "onSelectSession" | "onOpenOverview">;
const control = "host-no-drag inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-control text-muted-foreground hover:bg-foreground/[0.055] hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring";
const row = "host-no-drag flex min-h-8 w-full items-center gap-2 rounded-control px-2.5 py-1.5 text-start text-[13px] text-foreground/80 transition-colors hover:bg-foreground/[0.055] hover:text-foreground focus-visible:bg-foreground/[0.07] focus-visible:text-foreground";
const panelSize = "flex w-[17.5rem] max-w-[calc(100vw-1rem)] flex-col overflow-hidden p-1.5";
const headerTitle = "min-w-0 flex-1 truncate text-[11.5px] font-medium text-muted-foreground";

function ReasonBadge({ reason }: { reason: ActiveDialogue["reason"] }) {
  const { t } = useTranslation();
  return (
    <span
      className={cn(
        "inline-flex shrink-0 items-center gap-1.5 text-[11.5px]",
        reason === "recovery"
          ? "font-medium text-amber-700 dark:text-amber-400"
          : reason === "updated"
            ? "font-medium text-[#b85a27] dark:text-[#ea8c55]"
            : reason === "running"
              ? "text-foreground/75"
              : reason === "queued"
                ? "text-muted-foreground"
                : "text-muted-foreground/70",
      )}
    >
      {reason === "running" ? (
        <LoadingRing className="h-3 w-3 text-foreground/65" />
      ) : reason === "recovery" ? (
        <span aria-hidden className="h-1.5 w-1.5 shrink-0 rounded-full bg-amber-500 dark:bg-amber-400" />
      ) : reason === "updated" ? (
        <span aria-hidden className="h-1.5 w-1.5 shrink-0 rounded-full bg-[#d97742] dark:bg-[#ea8c55]" />
      ) : reason === "queued" ? (
        <span aria-hidden className="h-1.5 w-1.5 shrink-0 rounded-full bg-foreground/35" />
      ) : null}
      <span>{t(`chat.activePanel.${reason}`)}</span>
    </span>
  );
}

function PanelList({ items, visibleKeys, onSelectSession, onOpenOverview }: Actions) {
  const { t } = useTranslation();
  return <>
    <ul className="min-h-0 space-y-0.5 overflow-y-auto overscroll-contain [overflow-anchor:none]">
      {items.map(({ key, title, handle, reason }) => {
        const isVisible = Boolean(visibleKeys?.has(key));
        return <li key={key}>
          <button
            type="button"
            aria-current={isVisible ? "page" : undefined}
            className={cn(row, isVisible && "bg-foreground/[0.06] font-medium text-foreground")}
            onClick={() => onSelectSession(key)}
          >
            <MutedHandleBadge handle={handle} />
            <span className="min-w-0 flex-1 truncate">{title}</span>
            <ReasonBadge reason={reason} />
          </button>
        </li>;
      })}
    </ul>
    {!items.length && <p className="px-2.5 py-3 text-sm text-muted-foreground">{t("chat.activePanel.empty")}</p>}
    {onOpenOverview && (
      <div className="mt-1 shrink-0 border-t border-border/60 pt-1">
        <button type="button" className={row} onClick={onOpenOverview}>{t("common.viewAll")}</button>
      </div>
    )}
  </>;
}

function FloatingPanel({ id, position, onMove, onUnpin, gripRef, ...actions }: Actions & {
  id: string;
  position: PanelPoint | null;
  onMove(point: PanelPoint): void;
  onUnpin(): void;
  gripRef: RefObject<HTMLButtonElement>;
}) {
  const { t } = useTranslation();
  const { panel, style, dragHandle, onGripKeyDown } = usePanelPosition(position, onMove);
  return createPortal(
    <section ref={panel} id={id} aria-label={t("chat.activePanel.title")} style={style}
      className={cn(floatingSurfaceVisualClassName, panelSize, "host-no-drag fixed z-40 max-h-[min(20rem,calc(100dvh-1rem))]")}>
      <header
        className="mb-1 flex shrink-0 touch-none cursor-grab select-none items-center gap-1 border-b border-border/60 pb-1 active:cursor-grabbing"
        {...dragHandle}
      >
        <button ref={gripRef} type="button" aria-label={t("chat.activePanel.move")} title={t("chat.activePanel.move")}
          aria-keyshortcuts="ArrowLeft ArrowRight ArrowUp ArrowDown" onKeyDown={onGripKeyDown}
          className={cn(control, "cursor-grab active:cursor-grabbing")}>
          <GripVertical size={14} aria-hidden />
        </button>
        <span className={headerTitle}>{t("chat.activePanel.title")}</span>
        <button type="button" className={control} onPointerDown={e => e.stopPropagation()} onClick={onUnpin}
          aria-label={t("chat.activePanel.unpin")} title={t("chat.activePanel.unpin")}>
          <PinOff size={13.5} aria-hidden />
        </button>
      </header>
      <PanelList {...actions} />
    </section>, document.body,
  );
}

export function ActiveDialoguesPanel({ items, visibleKeys, onSelectSession, onOpenOverview, mobile }: ActiveDialoguesPanelProps) {
  const { t } = useTranslation();
  const [prefs, setPrefs] = useState(readPanelPreferences);
  const [open, setOpen] = useState(false);
  const pinned = prefs.pinned && !mobile;
  const id = useId();
  const triggerRef = useRef<HTMLButtonElement>(null);
  const gripRef = useRef<HTMLButtonElement>(null);
  const popoverRef = useRef<HTMLDivElement>(null);
  const changingMode = useRef(false);
  function save(value: PanelPreferences) { setPrefs(value); writePanelPreferences(value); }
  function togglePin() {
    changingMode.current = true;
    setOpen(false);
    const rect = popoverRef.current?.getBoundingClientRect();
    save({ pinned: !pinned, position: prefs.position ?? (rect ? { x: rect.left, y: rect.top } : null) });
  }
  useLayoutEffect(() => {
    if (pinned) setOpen(false);
    if (changingMode.current) {
      (pinned ? gripRef : triggerRef).current?.focus({ preventScroll: true });
      changingMode.current = false;
    }
  }, [pinned]);

  if (!items.length && !pinned && !open) return null;
  const count = t("chat.activePanel.count", { count: items.length });
  const reasons = new Set(items.map(item => item.reason));
  const dot = reasons.has("recovery") ? "bg-amber-500 dark:bg-amber-400"
    : reasons.has("updated") && !reasons.has("running") && !reasons.has("queued") ? "bg-[#d97742]/85 dark:bg-[#ea8c55]/85"
    : "bg-foreground/45 dark:bg-foreground/50";
  const trigger = <button type="button" ref={triggerRef} data-testid="live-pulse-trigger" aria-label={count}
    {...(pinned && { "aria-expanded": true, "aria-controls": id, onClick: () => gripRef.current?.focus({ preventScroll: true }) })}
    className={cn(
      "host-no-drag mr-0.5 inline-flex h-7 items-center gap-1.5 rounded-lg px-2 text-[12px] font-normal leading-none text-muted-foreground/80 transition-colors duration-150 hover:bg-foreground/[0.05] hover:text-foreground data-[state=open]:bg-foreground/[0.06] data-[state=open]:text-foreground sm:mr-1",
      pinned && "bg-foreground/[0.06] text-foreground",
    )}>
    <span aria-hidden className={cn("h-1.5 w-1.5 shrink-0 rounded-full", dot)} />
    <span className={cn("tabular-nums", !mobile && "lg:hidden")}>{items.length}</span>
    {!mobile && <span className="hidden max-w-[14rem] truncate tabular-nums lg:inline">{count}</span>}
  </button>;

  if (pinned) return <>{trigger}<FloatingPanel id={id} position={prefs.position} onMove={position => save({ ...prefs, position })}
    onUnpin={togglePin} gripRef={gripRef} items={items} visibleKeys={visibleKeys} onSelectSession={onSelectSession} onOpenOverview={onOpenOverview} /></>;

  return <Popover modal={false} open={open} onOpenChange={setOpen}>
    <PopoverTrigger asChild>{trigger}</PopoverTrigger>
    <PopoverContent ref={popoverRef} align="end" sideOffset={8} collisionPadding={8} aria-label={t("chat.activePanel.title")}
      className={cn(panelSize, "max-h-[min(var(--radix-popover-content-available-height),20rem)]")}>
      {!mobile && (
        <header className="mb-1 flex shrink-0 items-center justify-between gap-1 border-b border-border/60 pb-1 ps-2.5">
          <span className={headerTitle}>{t("chat.activePanel.title")}</span>
          <button type="button" className={control} onClick={togglePin} aria-label={t("chat.activePanel.pin")} title={t("chat.activePanel.pin")}>
            <Pin size={13.5} aria-hidden />
          </button>
        </header>
      )}
      <PanelList items={items} visibleKeys={visibleKeys} onSelectSession={key => { setOpen(false); onSelectSession(key); }}
        onOpenOverview={onOpenOverview ? () => { setOpen(false); onOpenOverview(); } : undefined} />
    </PopoverContent>
  </Popover>;
}
