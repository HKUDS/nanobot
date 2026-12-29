import { Suspense, useCallback, useEffect, useId, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { useTranslation } from "react-i18next";
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@/components/ui/tooltip";
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog";
import { RollingNumber } from "@/components/ui/motion-primitives";
import { SidebarPanel } from "@/components/ui/sidebar-panel";
import type { ContextSnapshot } from "@/lib/types";
import { lazyNamed } from "@/lib/lazy-with-preload";
import { cn } from "@/lib/utils";
import { watchComposerSize } from "./useComposerSizing";

const ContextInspector = lazyNamed(() => import("./ContextInspector"), m => m.ContextInspector);

export async function preloadContextInspector(): Promise<void> {
  const [mod] = await Promise.all([import("./ContextInspector"), ContextInspector.preload()]);
  await mod.preloadContextGraphScene();
}

export interface ComposerContextUsage {
  estimated?: boolean;
  contextTokens: number;
  contextWindowTokens?: number;
}

export interface ComposerRoundUsage {
  inputTokens: number;
  cachedTokens?: number;
  generationMs?: number;
}

export type ComposerUsageControl = (layout: { showLabel: boolean; compactLabel: boolean }) => ReactNode;

const meterCircle = { cx: 8, cy: 8, r: 6, fill: "none", stroke: "currentColor", strokeWidth: 1.5 };
const RING_CIRCUMFERENCE = 2 * Math.PI * meterCircle.r;

export function ComposerUsagePopover({
  context, rounds, snapshots = [], hasHistory = false, forceDrawer = false, onOpenFile,
  showLabel = false, sidebarHost, sessionKey, children, open: controlledOpen, onOpenChange,
}: {
  context: ComposerContextUsage | null;
  rounds: readonly ComposerRoundUsage[];
  snapshots?: readonly ContextSnapshot[];
  hasHistory?: boolean;
  forceDrawer?: boolean;
  onOpenFile?: (path: string) => void;
  showLabel?: boolean;
  sidebarHost?: HTMLElement | null;
  sessionKey?: string | null;
  children?: (renderControl: ComposerUsageControl | undefined) => ReactNode;
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
}) {
  const { t } = useTranslation();
  const [localOpen, setLocalOpen] = useState(false);
  const open = controlledOpen ?? localOpen;
  const [inspectorMounted, setInspectorMounted] = useState(open);
  if (open && !inspectorMounted) setInspectorMounted(true);
  const interactedOutside = useRef(false);
  const setOpen = useCallback((next: boolean) => {
    if (next) interactedOutside.current = false;
    setLocalOpen(next);
    onOpenChange?.(next);
  }, [onOpenChange]);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const panelId = useId();
  const panel = { id: panelId, "data-testid": "context-sidebar" };
  const title = t("thread.composer.context.panelTitle");
  const [narrow, setNarrow] = useState(false);
  useEffect(() => {
    const measure = () => setNarrow((sidebarHost?.clientWidth ?? window.innerWidth) < 780);
    return watchComposerSize(measure, sidebarHost);
  }, [sidebarHost]);
  const close = () => { setOpen(false); requestAnimationFrame(() => triggerRef.current?.focus()); };
  const { contextTokens: tokens = -1, contextWindowTokens: windowTokens = 0, estimated } = context ?? {};
  const contextPercentage = Number.isFinite(tokens) && tokens >= 0 && Number.isFinite(windowTokens) && windowTokens > 0
    ? Math.min(100, Math.round(tokens / windowTokens * 100)) : null;
  const available = open || contextPercentage !== null || snapshots.length > 0 || hasHistory
    || rounds.some(({ inputTokens }) => Number.isFinite(inputTokens) && inputTokens > 0);
  const percent = `${estimated ? "≈" : ""}${contextPercentage}`;
  const detailsLabel = t("thread.composer.context.detailsLabel", { defaultValue: "Open context usage" });
  const contextDescription = contextPercentage === null ? detailsLabel
    : t("thread.composer.context.tooltip", { defaultValue: "Context {{percent}}%", percent });
  const triggerLabel = contextPercentage === null ? detailsLabel : `${contextDescription}. ${detailsLabel}`;
  const renderControl = useCallback<ComposerUsageControl>(({ showLabel, compactLabel }) => {
    const showTextLabel = showLabel && (!compactLabel || contextPercentage !== null);
    const meter = contextPercentage ?? 0;
    const color = meter >= 90 ? "text-destructive" : meter >= 75 ? "text-amber-600 dark:text-amber-400" : "text-muted-foreground";
    const trigger = (
      <button ref={triggerRef} type="button" data-testid="composer-context-usage" onClick={() => setOpen(!open)}
        aria-expanded={open} aria-controls={open ? panelId : undefined} aria-label={triggerLabel}
        className={cn(
          "touch-target inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-full",
          "text-muted-foreground transition-colors hover:bg-foreground/[0.06] hover:text-foreground dark:hover:bg-white/[0.09]",
          "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
          showTextLabel && "w-auto gap-1.5 px-2 text-xs",
        )}
      >
        <svg viewBox="0 0 16 16" aria-hidden="true"
          className={cn("size-[15px] shrink-0 -rotate-90 transition-colors duration-300 motion-reduce:transition-none", color)}>
          <circle {...meterCircle} className="opacity-25" />
          {contextPercentage !== null && (
            <circle {...meterCircle} data-testid="composer-context-meter" strokeLinecap="round"
              strokeDasharray={RING_CIRCUMFERENCE} strokeDashoffset={RING_CIRCUMFERENCE - RING_CIRCUMFERENCE * meter / 100}
              className="transition-[stroke-dashoffset,stroke] duration-300 ease-out motion-reduce:transition-none" />
          )}
        </svg>
        {showTextLabel ? (
          <span aria-hidden className="whitespace-nowrap tabular-nums">
            {contextPercentage === null ? contextDescription : (
              <RollingNumber value={compactLabel ? `${percent}%` : contextDescription} numericValue={contextPercentage} />
            )}
          </span>
        ) : null}
      </button>
    );

    return <TooltipProvider>
      <Tooltip>
        <TooltipTrigger asChild>{trigger}</TooltipTrigger>
        <TooltipContent side="top" className="text-xs">{contextDescription}</TooltipContent>
      </Tooltip>
    </TooltipProvider>;
  }, [contextDescription, contextPercentage, open, panelId, percent, setOpen, triggerLabel]);

  const useDrawer = forceDrawer || narrow;
  const inspector = inspectorMounted ? (
    <Suspense fallback={null}>
      <ContextInspector key={sessionKey} sidebar expandable={!useDrawer} context={context} rounds={rounds} snapshots={snapshots}
        onClose={useDrawer ? undefined : close} onOpenFile={onOpenFile ? (path) => { setOpen(false); onOpenFile(path); } : undefined} />
    </Suspense>
  ) : null;
  const onPanelKeyDown = (event: KeyboardEvent<HTMLElement>) => {
    if (event.key === "Escape" && !event.defaultPrevented) { event.preventDefault(); close(); }
  };

  return <>
    {children ? children(available ? renderControl : undefined) : available && renderControl({ showLabel, compactLabel: false })}
    {available && (useDrawer ? <Dialog open={open} onOpenChange={setOpen} modal={!sidebarHost}>
      <DialogContent {...panel} portalContainer={sidebarHost} placement="bottom" aria-describedby={undefined}
        overlayClassName={cn("context-drawer-backdrop", sidebarHost && "absolute bg-black/25 backdrop-blur-[8px] sm:bg-transparent sm:backdrop-blur-none")}
        className={cn(
          "context-drawer-panel flex h-[85%] min-h-0 max-w-none flex-col gap-2 p-4 pt-5",
          forceDrawer
            ? "pb-[calc(var(--pane-composer-overlap,0px)+max(1rem,env(safe-area-inset-bottom)))]"
            : "pb-[max(1rem,env(safe-area-inset-bottom))]",
        )}
        onCloseAutoFocus={(event) => { event.preventDefault(); if (!interactedOutside.current) triggerRef.current?.focus({ preventScroll: true }); }}
        onInteractOutside={(event) => {
          if (event.target instanceof Node && triggerRef.current?.contains(event.target)) event.preventDefault();
          else interactedOutside.current = true;
        }}>
        <DialogTitle className="sr-only">{title}</DialogTitle>
        {inspector}
      </DialogContent>
    </Dialog> : createPortal(<SidebarPanel {...panel} open={open} width={420} floating={!sidebarHost}
      aria-label={title} onKeyDown={onPanelKeyDown}>
      {inspector}
    </SidebarPanel>, sidebarHost ?? document.body))}
  </>;
}
