import { Suspense, useCallback, useEffect, useId, useRef, useState } from "react";
import { AnimatePresence, LayoutGroup, m, useReducedMotion } from "motion/react";
import { useTranslation } from "react-i18next";
import { ChevronLeft, ChevronRight, X } from "@/icons";
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog";
import { MOTION_SPRINGS } from "@/components/ui/motion-presets";
import { RollingNumber, useMotionAllowed } from "@/components/ui/motion-primitives";
import { Popover, PopoverAnchor, PopoverContent } from "@/components/ui/popover";
import { hasTouchFocusIntent } from "@/lib/focus-modality";
import { cn } from "@/lib/utils";
import { formatTurnLatency } from "@/lib/format-time";
import type { ContextGraph, ContextSnapshot } from "@/lib/types";
import type { ComposerContextUsage, ComposerRoundUsage } from "./ComposerUsagePopover";

import { lazyWithPreload } from "@/lib/lazy-with-preload";
import { ContextReplayButton } from "./ContextReplayButton";

const ContextGraphScene = lazyWithPreload(() => import("./ContextGraphScene").then(module => ({ default: module.ContextGraphScene })));

export function preloadContextGraphScene(): Promise<void> {
  return ContextGraphScene.preload();
}

const EMPTY_GRAPH: ContextGraph = { nodes: [], edges: [] };
const surface = "context-inspector-surface liquid-glass-modal select-none rounded-[20px]";

function latestUsageSnapshot(snapshots: readonly ContextSnapshot[]) {
  for (let index = snapshots.length - 1; index >= 0; index -= 1) {
    const snapshot = snapshots[index];
    if (snapshot.estimatedTokens !== undefined || snapshot.usage !== undefined) return snapshot;
  }
}

export function ContextInspector({ context, rounds, snapshots, onOpenFile, sidebar = false, expandable = true, onClose }: {
  context: ComposerContextUsage | null; rounds: readonly ComposerRoundUsage[];
  snapshots: readonly ContextSnapshot[]; onOpenFile?: (path: string) => void; sidebar?: boolean; expandable?: boolean; onClose?: () => void;
}) {
  const { t, i18n } = useTranslation();
  const panelId = useId();
  const reducedMotion = useReducedMotion();
  const motionAllowed = useMotionAllowed();
  const layoutId = reducedMotion ? undefined : panelId;
  const [expanded, setExpanded] = useState(false);
  const [replay, setReplay] = useState<{
    frames: readonly ContextSnapshot[];
    index: number;
    startedAt: number;
    interval: number;
    paused: boolean;
  } | null>(null);
  const [readyGraph, setReadyGraph] = useState<ContextGraph | null>(null);
  const [meterHover, setMeterHover] = useState(false);
  const [meterFocus, setMeterFocus] = useState(false);
  const [meterOpen, setMeterOpen] = useState(false);
  const meterButtonRef = useRef<HTMLButtonElement>(null);
  function resetMeter() {
    setMeterOpen(false);
    setMeterHover(false);
    setMeterFocus(false);
  }
  const epoch = snapshots[0]?.id;
  useEffect(() => { setReplay(null); }, [epoch]);
  useEffect(() => {
    if (!replay || replay.paused || readyGraph !== replay.frames[replay.index].graph) return;
    const remaining = replay.startedAt + (replay.index + 1) * replay.interval - performance.now();
    const timer = window.setTimeout(() => setReplay((current) => {
      if (!current || current.paused) return current;
      return current.index + 1 < current.frames.length ? { ...current, index: current.index + 1 } : null;
    }), Math.max(0, remaining));
    return () => window.clearTimeout(timer);
  }, [replay, readyGraph]);
  const snapshot = replay ? replay.frames[replay.index] : snapshots.at(-1);
  const usageSnapshot = replay ? snapshot : latestUsageSnapshot(snapshots);
  const latestRound = rounds.at(-1);
  const tokens = usageSnapshot ? usageSnapshot.estimatedTokens ?? usageSnapshot.usage?.context_tokens ?? usageSnapshot.usage?.prompt_tokens : context?.contextTokens;
  const estimated = usageSnapshot ? usageSnapshot.estimatedTokens !== undefined : context?.estimated;
  const windowTokens = usageSnapshot ? usageSnapshot.contextWindowTokens : context?.contextWindowTokens ?? snapshot?.contextWindowTokens;
  const tokenNumbers = new Intl.NumberFormat(i18n.language, { maximumFractionDigits: 1 });
  const exactTokenNumbers = new Intl.NumberFormat(i18n.language, { maximumFractionDigits: 0 });
  const hasTokenUsage = tokens !== undefined || !!windowTokens;
  const used = tokens !== undefined && windowTokens ? Math.min(100, tokens / windowTokens * 100) : null;
  const percent = used === null ? undefined : Math.round(used);
  const panelTitle = t("thread.composer.context.panelTitle");
  const exactTokenUsage = hasTokenUsage
    ? t("settings.usage.tokensCount", {
      defaultValue: "{{tokens}} tokens",
      tokens: t("thread.composer.context.tokenUsage", {
        used: tokens === undefined ? "-" : `${estimated ? "≈" : ""}${exactTokenNumbers.format(tokens)}`,
        limit: windowTokens ? exactTokenNumbers.format(windowTokens) : "-",
      }),
    })
    : null;
  const cached = usageSnapshot ? usageSnapshot.usage?.cached_tokens : latestRound?.cachedTokens;
  const input = usageSnapshot ? usageSnapshot.usage?.prompt_tokens : latestRound?.inputTokens;
  const cachedWidth = cached !== undefined && windowTokens ? Math.min(used ?? 0, cached / windowTokens * 100) : 0;
  const duration = usageSnapshot ? usageSnapshot.usage?.generation_ms : latestRound?.generationMs;
  const toggleExpanded = useCallback(() => setExpanded((value) => !value), []);
  const openFileCallback = useRef(onOpenFile);
  openFileCallback.current = onOpenFile;
  const openFile = useCallback((path: string) => { setExpanded(false); openFileCallback.current?.(path); }, []);
  const toggleReplay = () => {
    if (replay) {
      if (!replay.paused) {
        setReplay((current) => current ? { ...current, paused: true } : null);
        return;
      }
      resetMeter();
      setReplay((current) => {
        if (!current) return null;
        const nextIndex = current.index >= current.frames.length - 1 ? 0 : current.index;
        return {
          ...current,
          index: nextIndex,
          startedAt: performance.now() - nextIndex * current.interval,
          paused: false,
        };
      });
      return;
    }
    if (snapshots.length < 2) return;
    resetMeter();
    const stepsPerSecond = Math.min(20, Math.max(5, 0.5 * Math.sqrt(snapshots.length)));
    setReplay({ frames: [...snapshots], index: 0, startedAt: performance.now(), interval: 1000 / stepsPerSecond, paused: false });
  };
  const seekReplay = (nextIndex: number) => {
    setReplay((current) => {
      if (!current) return null;
      const index = Math.max(0, Math.min(current.frames.length - 1, nextIndex));
      return {
        ...current,
        index,
        startedAt: performance.now() - index * current.interval,
        paused: true,
      };
    });
  };
  const hasBreakdown = hasTokenUsage || cached !== undefined || duration !== undefined || replay !== null;
  const breakdownVisible = hasBreakdown && (meterOpen || meterHover || meterFocus);
  const metric = (label: string, value: string, nowrap = false) => <>
    <dt className={nowrap ? "whitespace-nowrap text-muted-foreground" : "text-muted-foreground"}>{label}</dt>
    <dd className="whitespace-nowrap text-right tabular-nums text-popover-foreground">{value}</dd>
  </>;
  const breakdownDl = (
    <dl className="grid grid-cols-[auto_auto] items-baseline gap-x-6 gap-y-1">
      {hasTokenUsage && metric(panelTitle, t("thread.composer.context.tokenUsage", {
        used: tokens === undefined ? "-" : `${estimated ? "≈" : ""}${tokenNumbers.format(tokens / 1000)}k`,
        limit: windowTokens ? `${tokenNumbers.format(windowTokens / 1000)}k` : "-",
      }), true)}
      {cached !== undefined && !!input && metric(t("thread.composer.context.cacheHitRate"), `${Math.round(cached / input * 100)}%`)}
      {duration !== undefined && metric(t("thread.composer.context.duration"), formatTurnLatency(duration))}
      {replay && <><dt className="text-muted-foreground">{t("thread.composer.context.history")}</dt>
        <dd className="text-right tabular-nums text-muted-foreground">{replay.index + 1}/{replay.frames.length}</dd></>}
    </dl>
  );
  const content = (large: boolean) => <m.div layoutId={layoutId} transition={{ duration: reducedMotion ? 0 : 0.25, ease: [0.2, 0, 0, 1] }} className={cn("flex flex-col gap-3", sidebar && !large && "h-full min-h-0")}>
    <Suspense fallback={<div aria-busy="true" className={cn(surface, "min-h-[300px]", sidebar && !large && "min-h-0 flex-1")} />}>
      <ContextGraphScene graph={snapshot?.graph ?? EMPTY_GRAPH} epoch={epoch} onReady={setReadyGraph} expanded={large} sidebar={sidebar && !large} onExpand={expandable ? toggleExpanded : undefined} onClose={large ? undefined : onClose} onOpenFile={onOpenFile ? openFile : undefined} />
    </Suspense>
    {replay && (
      <div className={cn(surface, "flex h-10 shrink-0 items-center gap-1.5 px-2.5")}>
        <button
          type="button"
          disabled={replay.index <= 0}
          aria-label={t("thread.composer.context.previousStep", { defaultValue: "Previous step" })}
          onClick={() => seekReplay(replay.index - 1)}
          className="flex size-7 shrink-0 items-center justify-center rounded-full text-foreground/75 transition-colors enabled:hover:bg-muted enabled:hover:text-foreground disabled:cursor-default disabled:text-foreground/30 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        >
          <ChevronLeft className="size-3.5" aria-hidden="true" />
        </button>
        <input
          type="range"
          min={1}
          max={replay.frames.length}
          step={1}
          value={replay.index + 1}
          aria-label={t("thread.composer.context.replayProgress", { defaultValue: "Replay progress" })}
          onChange={(event) => seekReplay(Number(event.target.value) - 1)}
          className="h-1.5 min-w-0 flex-1 cursor-pointer accent-orange-500 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        />
        <button
          type="button"
          disabled={replay.index >= replay.frames.length - 1}
          aria-label={t("thread.composer.context.nextStep", { defaultValue: "Next step" })}
          onClick={() => seekReplay(replay.index + 1)}
          className="flex size-7 shrink-0 items-center justify-center rounded-full text-foreground/75 transition-colors enabled:hover:bg-muted enabled:hover:text-foreground disabled:cursor-default disabled:text-foreground/30 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        >
          <ChevronRight className="size-3.5" aria-hidden="true" />
        </button>
        <span className="min-w-[2.5rem] shrink-0 text-right text-xs tabular-nums text-muted-foreground">
          {replay.index + 1}/{replay.frames.length}
        </span>
        <button
          type="button"
          aria-label={t("thread.composer.context.exitReplay", { defaultValue: "Exit replay" })}
          onClick={() => setReplay(null)}
          className="flex size-7 shrink-0 items-center justify-center rounded-full text-foreground/70 transition-colors hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        >
          <X className="size-3.5" aria-hidden="true" />
        </button>
      </div>
    )}
    <div className="flex shrink-0 items-center gap-3">
    <Popover open={hasBreakdown && meterOpen} onOpenChange={next => next ? setMeterOpen(true) : resetMeter()}>
      <PopoverAnchor asChild>
        <div
          onPointerEnter={(event) => { if (event.pointerType !== "touch") setMeterHover(true); }}
          onPointerLeave={() => setMeterHover(false)}
          className={cn(surface, "relative flex h-14 min-w-0 flex-1 items-center gap-3 px-4")}
        >
          <button ref={meterButtonRef} type="button" disabled={!hasBreakdown} aria-label={t("thread.composer.context.detailsLabel")}
            aria-expanded={hasBreakdown ? breakdownVisible : undefined}
            aria-haspopup={hasBreakdown ? "dialog" : undefined}
            onClick={() => { if (hasBreakdown) setMeterOpen((open) => !open); }}
            onFocus={(event) => { if (!hasTouchFocusIntent(event.currentTarget.ownerDocument)) setMeterFocus(true); }}
            onBlur={() => setMeterFocus(false)}
            onKeyDown={(event) => {
              if (event.key !== "Escape" || !breakdownVisible) return;
              event.preventDefault();
              event.stopPropagation();
              resetMeter();
            }}
            className={cn(
              "absolute inset-0 rounded-[inherit]",
              "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
              hasBreakdown ? "cursor-pointer" : "cursor-default",
            )}
          />
          <div className="pointer-events-none flex min-w-0 flex-1 flex-col justify-center gap-1.5">
            <div className="flex items-baseline justify-between gap-2 text-xs leading-none tabular-nums">
              <span data-testid="context-inline-tokens" className="min-w-0 truncate text-foreground/85">
                {exactTokenUsage ?? panelTitle}
              </span>
              <span className="shrink-0 font-medium text-foreground">
                {percent === undefined ? "-" : <RollingNumber value={`${estimated ? "≈" : ""}${percent}%`} numericValue={percent} />}
              </span>
            </div>
            <div role="progressbar" aria-label={t("thread.composer.context.contextTitle")} aria-valuemin={0} aria-valuemax={100}
              aria-valuenow={percent} className="relative h-1.5 w-full overflow-hidden rounded-full bg-muted">
              <span className="absolute inset-0 origin-left rounded-full bg-muted-foreground/45 transition-transform [transition-duration:250ms] [transition-timing-function:cubic-bezier(0.22,1,0.36,1)] motion-reduce:transition-none" style={{ transform: `scaleX(${(used ?? 0) / 100})` }} />
              <span className="absolute inset-0 origin-left rounded-full bg-orange-500 transition-transform [transition-duration:250ms] [transition-timing-function:cubic-bezier(0.22,1,0.36,1)] motion-reduce:transition-none" style={{ transform: `scaleX(${cachedWidth / 100})` }} />
            </div>
          </div>
          <AnimatePresence>
            {!meterOpen && breakdownVisible ? (
              <m.div
                key="context-meter-breakdown"
                initial={motionAllowed ? { opacity: 0, y: 6, scale: 0.96 } : false}
                animate={{ opacity: 1, y: 0, scale: 1 }}
                exit={motionAllowed ? { opacity: 0, y: 4, scale: 0.96 } : undefined}
                transition={MOTION_SPRINGS.snappy}
                className="pointer-events-none absolute bottom-full right-0 z-20 mb-2 min-w-48 origin-bottom-right rounded-xl bg-popover px-3 py-2.5 font-sans text-xs font-normal leading-5 shadow-lg"
              >
                {breakdownDl}
              </m.div>
            ) : null}
          </AnimatePresence>
        </div>
      </PopoverAnchor>
      <PopoverContent side="top" align="end" sideOffset={8} aria-label={panelTitle}
        onOpenAutoFocus={(event) => event.preventDefault()}
        onCloseAutoFocus={(event) => event.preventDefault()}
        onInteractOutside={(event) => {
          if (event.target instanceof Node && meterButtonRef.current?.contains(event.target)) event.preventDefault();
        }}
        className="w-auto min-w-48 rounded-xl px-3 py-2.5 font-sans text-xs font-normal leading-5"
      >
        {breakdownDl}
      </PopoverContent>
    </Popover>
    <ContextReplayButton
      disabled={replay === null && snapshots.length < 2}
      playing={replay !== null && !replay.paused}
      paused={replay !== null && replay.paused}
      onToggle={toggleReplay}
    />
    </div>
  </m.div>;
  return <LayoutGroup>
    {!expanded && content(false)}
    <Dialog open={expanded} onOpenChange={setExpanded}>
      <DialogContent showCloseButton={false} aria-describedby={undefined} overlayClassName="context-expanded-overlay bg-background/30 backdrop-blur-md" className="w-[min(1440px,calc(100vw-2rem))] max-w-none border-0 bg-transparent p-0 shadow-none !animate-none">
        <DialogTitle className="sr-only">{panelTitle}</DialogTitle>
        {content(true)}
      </DialogContent>
    </Dialog>
  </LayoutGroup>;
}
