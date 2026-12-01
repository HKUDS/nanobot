import { useId, useLayoutEffect, useRef, useState, type ReactNode, type RefObject } from "react";
import { createPortal } from "react-dom";
import { GripVertical, Pin, PinOff } from "lucide-react";
import { useTranslation } from "react-i18next";

import { floatingSurfaceVisualClassName } from "@/components/ui/floating-surface";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import type { ActiveDialogue } from "@/hooks/use-active-dialogues";
import { cn } from "@/lib/utils";
import { readPanelPreferences, usePanelPosition, writePanelPreferences, type PanelPoint, type PanelPreferences } from "./active-panel-position";

export interface ActiveDialoguesPanelProps {
  items: readonly ActiveDialogue[];
  onSelectSession(key: string): void;
  onOpenOverview(): void;
  mobile: boolean;
}

type Actions = Pick<ActiveDialoguesPanelProps, "items" | "onSelectSession" | "onOpenOverview">;
const control = "host-no-drag inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-control text-muted-foreground hover:bg-foreground/[0.055] hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring";
const row = "host-no-drag flex min-h-8 w-full items-center gap-2 rounded-control px-2.5 py-1.5 text-start text-[13px] hover:bg-foreground/[0.055] focus-visible:bg-foreground/[0.07]";
const panelSize = "flex w-[17rem] max-w-[calc(100vw-1rem)] flex-col overflow-hidden p-1.5";

function PanelHeader({ titleId, grip, children }: { titleId?: string; grip?: ReactNode; children: ReactNode }) {
  const { t } = useTranslation();
  return <header className={cn("flex min-h-7 shrink-0 items-center gap-1", !grip && "ps-2.5")}>
    {grip}
    <h2 id={titleId} className="min-w-0 flex-1 truncate text-[13px] font-medium">{t("chat.activePanel.title")}</h2>
    {children}
  </header>;
}

function PanelList({ items, onSelectSession, onOpenOverview }: Actions) {
  const { t } = useTranslation();
  return <>
    <ul className="min-h-0 overflow-y-auto overscroll-contain [overflow-anchor:none]">
      {items.map(({ key, title, reason }) => <li key={key}>
        <button type="button" className={row} onClick={() => onSelectSession(key)}>
          <span className="min-w-0 flex-1 truncate">{title}</span>
          <span className={cn("shrink-0 text-[11.5px] text-muted-foreground", reason === "recovery" && "text-amber-700 dark:text-amber-400")}>
            {t(`chat.activePanel.${reason}`)}
          </span>
        </button>
      </li>)}
    </ul>
    {!items.length && <p className="px-2.5 py-3 text-sm text-muted-foreground">{t("chat.activePanel.empty")}</p>}
    <div className="mt-1 shrink-0 border-t pt-1"><button type="button" className={row} onClick={onOpenOverview}>{t("common.viewAll")}</button></div>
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
  const { panel, style, grip } = usePanelPosition(position, onMove);
  return createPortal(
    <section ref={panel} id={id} aria-labelledby={`${id}-title`} style={style}
      className={cn(floatingSurfaceVisualClassName, panelSize, "host-no-drag fixed z-40 max-h-[min(20rem,calc(100dvh-1rem))]")}>
      <PanelHeader titleId={`${id}-title`} grip={
        <button ref={gripRef} type="button" aria-label={t("chat.activePanel.move")} title={t("chat.activePanel.move")}
          aria-keyshortcuts="ArrowLeft ArrowRight ArrowUp ArrowDown" className={cn(control, "touch-none cursor-grab select-none active:cursor-grabbing")} {...grip}>
          <GripVertical size={15} aria-hidden />
        </button>
      }>
        <button type="button" className={control} onClick={onUnpin} aria-label={t("chat.activePanel.unpin")} title={t("chat.activePanel.unpin")}>
          <PinOff size={14} aria-hidden />
        </button>
      </PanelHeader>
      <PanelList {...actions} />
    </section>, document.body,
  );
}

export function ActiveDialoguesPanel({ items, onSelectSession, onOpenOverview, mobile }: ActiveDialoguesPanelProps) {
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
    save({ pinned: !pinned, position: rect ? { x: rect.left, y: rect.top } : prefs.position });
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
    className="host-no-drag mr-0.5 inline-flex h-7 items-center gap-1.5 rounded-lg px-2 text-[12px] font-normal leading-none text-muted-foreground/80 transition-colors duration-150 hover:bg-foreground/[0.05] hover:text-foreground data-[state=open]:bg-foreground/[0.06] data-[state=open]:text-foreground sm:mr-1">
    <span aria-hidden className={cn("h-1.5 w-1.5 shrink-0 rounded-full", dot)} />
    <span className={cn("tabular-nums", !mobile && "xl:hidden")}>{items.length}</span>
    {!mobile && <span className="hidden max-w-[14rem] truncate tabular-nums xl:inline">{count}</span>}
  </button>;

  if (pinned) return <>{trigger}<FloatingPanel id={id} position={prefs.position} onMove={position => save({ ...prefs, position })}
    onUnpin={togglePin} gripRef={gripRef} items={items} onSelectSession={onSelectSession} onOpenOverview={onOpenOverview} /></>;

  return <Popover modal={false} open={open} onOpenChange={setOpen}>
    <PopoverTrigger asChild>{trigger}</PopoverTrigger>
    <PopoverContent ref={popoverRef} align="end" sideOffset={8} collisionPadding={8} aria-label={t("chat.activePanel.title")}
      className={cn(panelSize, "max-h-[min(var(--radix-popover-content-available-height),20rem)]")}>
      <PanelHeader>
        {!mobile && <button type="button" className={control} onClick={togglePin} aria-label={t("chat.activePanel.pin")} title={t("chat.activePanel.pin")}><Pin size={14} aria-hidden /></button>}
      </PanelHeader>
      <PanelList items={items} onSelectSession={key => { setOpen(false); onSelectSession(key); }} onOpenOverview={() => { setOpen(false); onOpenOverview(); }} />
    </PopoverContent>
  </Popover>;
}
