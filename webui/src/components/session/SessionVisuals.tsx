import { useSyncExternalStore, type ReactNode } from "react";
import { AutomationsIcon, Columns2, Pin } from "@/icons";
import { useTranslation } from "react-i18next";

import { HoverHint } from "@/components/ui/hover-hint";
import {
  formatCompactRelativeTime,
  formatElapsedDuration,
  type SessionAttentionState,
} from "@/lib/session-intelligence";
import type { SessionHandle } from "@/lib/types";
import { cn } from "@/lib/utils";
import { RunningSessionStatus } from "./RunningSessionStatus";
import "./session-zen.css";

function clock(interval: number) {
  const subscribers = new Set<() => void>();
  let timer: number | undefined;
  return {
    subscribe(notify: () => void) {
      subscribers.add(notify);
      if (timer === undefined) timer = window.setInterval(() => subscribers.forEach(fn => fn()), interval);
      return () => {
        subscribers.delete(notify);
        if (!subscribers.size) { window.clearInterval(timer); timer = undefined; }
      };
    },
    snapshot: () => Math.floor(Date.now() / interval),
  };
}

const seconds = clock(1000);
const minutes = clock(60_000);

function useLiveClock(showSeconds: boolean): number {
  const source = showSeconds ? seconds : minutes;
  useSyncExternalStore(source.subscribe, source.snapshot);
  return Date.now();
}

export function SessionAge({ updatedMs, locale }: { updatedMs: number; locale?: string }) {
  return formatCompactRelativeTime(updatedMs, locale, useLiveClock(false));
}

function badge(label: string, className: string, children: ReactNode, role?: "img") {
  return (
    <HoverHint content={label} side="top">
      <span role={role} aria-label={label} className={cn("inline-flex shrink-0 items-center", className)}>
        {children}
      </span>
    </HoverHint>
  );
}

export function SessionStatusDot({ state, chatId, size = "sm", className }: {
  state: SessionAttentionState;
  chatId: string;
  size?: "sm" | "md";
  className?: string;
}) {
  const { t } = useTranslation();
  if (state === "idle") return null;
  const label = t(`chat.activity.${state}`);
  if (state === "running") return <RunningSessionStatus chatIds={[chatId]} label={label} size={size} className={className} />;
  const medium = size === "md";
  const classes = cn(
    "justify-center",
    state === "recovery" && "relative",
    medium ? "h-4 w-4" : "h-3.5 w-3.5",
    className,
  );
  const dot = state === "recovery" ? <>
    <span aria-hidden className="absolute h-3 w-3 rounded-full bg-amber-500/25 dark:bg-amber-400/25 motion-safe:animate-[zen-recovery-breathe_2.6s_ease-in-out_infinite]" />
    <span aria-hidden className={cn("relative rounded-full bg-amber-500 dark:bg-amber-400",
      medium ? "h-2 w-2" : "h-[7px] w-[7px]")} />
  </> : (
    <span aria-hidden className={cn(
      "rounded-full bg-[#d97742] transition-[transform,opacity] duration-200 [transition-timing-function:cubic-bezier(0.22,1,0.36,1)] motion-reduce:transition-none dark:bg-[#ea8c55]",
      medium ? "h-[7px] w-[7px]" : "h-1.5 w-1.5",
    )} />
  );
  return badge(label, classes, dot, "img");
}

export function RunningSessionElapsed({ startedAtSec }: { startedAtSec: number | null | undefined }) {
  const nowMs = useLiveClock(Boolean(startedAtSec));
  const elapsed = formatElapsedDuration(startedAtSec, nowMs);
  if (!elapsed) return null;
  return (
    <span className="shrink-0 text-[12px] font-normal tabular-nums text-muted-foreground/60">
      {elapsed}
    </span>
  );
}

export function MutedHandleBadge({ handle, className }: { handle: SessionHandle | null | undefined; className?: string }) {
  if (!handle) return null;
  const classes = cn("max-w-24 shrink-0 truncate font-mono text-[11px] font-normal text-muted-foreground/55", className);
  return <span className={classes}>@{handle.name}</span>;
}

export function AutomationProtectedBadge({ count, compact }: { count: number | null; compact?: boolean }) {
  const { t } = useTranslation();
  if (!count || count <= 0) return null;
  const label = t("chat.activity.linkedAutomations", { count });
  return badge(label, "gap-0.5 text-[11px] text-muted-foreground/65", <>
    <AutomationsIcon className="h-3.5 w-3.5 shrink-0" aria-hidden />
    {!compact && count > 1 && <span className="tabular-nums">{count}</span>}
  </>);
}

export function SplitGroupBadge({ title, className }: { title: string | null; className?: string }) {
  const { t } = useTranslation();
  if (!title) return null;
  return badge(t("workbench.splitNamed", { title }), cn("text-muted-foreground/55", className),
    <Columns2 className="h-3 w-3 shrink-0" aria-hidden />,
  );
}

export function SubtlePinMark() {
  return (
    <Pin
      className="h-3 w-3 shrink-0 text-muted-foreground/50 transition-[transform,opacity,color] duration-150 motion-reduce:transition-none group-hover:text-muted-foreground/75"
      aria-hidden
    />
  );
}
