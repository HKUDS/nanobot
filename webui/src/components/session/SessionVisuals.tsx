import { useSyncExternalStore } from "react";
import { AutomationsIcon, Columns2, Pin } from "@/icons";
import { useTranslation } from "react-i18next";

import { HoverHint } from "@/components/ui/hover-hint";
import { LoadingRing } from "@/components/ui/loading-ring";
import {
  formatCompactRelativeTime,
  formatElapsedDuration,
  type SessionAttentionState,
} from "@/lib/session-intelligence";
import type { SessionHandle } from "@/lib/types";
import { cn } from "@/lib/utils";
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

/**
 * Single Point of Light: the ONLY chromatic signal in the workspace.
 * - recovery: warm amber steady glow
 * - running: serene breathing emerald halo (2.8s sine wave, never frantic ping)
 * - updated: soft warm terracotta dot
 * - idle: whisper-quiet neutral ink point
 */
export function SessionStatusDot({
  state,
  size = "sm",
  className,
}: {
  state: SessionAttentionState;
  size?: "sm" | "md";
  className?: string;
}) {
  const { t } = useTranslation();
  const box = size === "md" ? "h-4 w-4" : "h-3.5 w-3.5";

  if (state === "recovery") {
    const label = t("chat.activity.recovery");
    return (
      <HoverHint content={label} side="top">
        <span
          role="img"
          aria-label={label}
          className={cn("relative inline-flex shrink-0 items-center justify-center", box, className)}
        >
          <span
            aria-hidden
            className="absolute h-3 w-3 rounded-full bg-amber-500/25 dark:bg-amber-400/25 motion-safe:animate-[zen-recovery-breathe_2.6s_ease-in-out_infinite]"
          />
          <span
            aria-hidden
            className={cn(
              "relative rounded-full bg-amber-500 dark:bg-amber-400",
              size === "md" ? "h-2 w-2" : "h-[7px] w-[7px]",
            )}
          />
        </span>
      </HoverHint>
    );
  }

  if (state === "running") {
    const label = t("chat.activity.running");
    return (
      <HoverHint content={label} side="top">
        <span
          role="img"
          aria-label={label}
          className={cn("inline-flex shrink-0 items-center justify-center text-foreground/70", box, className)}
        >
          <LoadingRing className={size === "md" ? "h-3.5 w-3.5" : "h-3 w-3"} />
        </span>
      </HoverHint>
    );
  }

  if (state === "updated") {
    const label = t("chat.activity.updated");
    return (
      <HoverHint content={label} side="top">
        <span
          role="img"
          aria-label={label}
          className={cn("inline-flex shrink-0 items-center justify-center", box, className)}
        >
          <span
            aria-hidden
            className={cn(
              "rounded-full bg-[#d97742] transition-[transform,opacity] duration-200 [transition-timing-function:cubic-bezier(0.22,1,0.36,1)] motion-reduce:transition-none dark:bg-[#ea8c55]",
              size === "md" ? "h-[7px] w-[7px]" : "h-1.5 w-1.5",
            )}
          />
        </span>
      </HoverHint>
    );
  }

  return null;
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

/** Watermark-quiet @handle without background boxes or loud underlines. */
export function MutedHandleBadge({
  handle,
  className,
}: {
  handle: SessionHandle | null | undefined;
  className?: string;
}) {
  if (!handle) return null;
  return (
    <span
      className={cn(
        "max-w-24 shrink-0 truncate font-mono text-[11px] font-normal text-muted-foreground/55",
        className,
      )}
    >
      @{handle.name}
    </span>
  );
}

export function AutomationProtectedBadge({
  count,
  compact = false,
}: {
  count: number | null;
  compact?: boolean;
}) {
  const { t } = useTranslation();
  if (!count || count <= 0) return null;
  const label = t("chat.activity.linkedAutomations", { count });
  return (
    <HoverHint content={label} side="top">
      <span
        aria-label={label}
        className="inline-flex shrink-0 items-center gap-0.5 text-[11px] text-muted-foreground/65"
      >
        <AutomationsIcon className="h-3.5 w-3.5 shrink-0" aria-hidden />
        {!compact && count > 1 ? <span className="tabular-nums">{count}</span> : null}
      </span>
    </HoverHint>
  );
}

export function SplitGroupBadge({
  title,
  className,
}: {
  title: string | null;
  className?: string;
}) {
  const { t } = useTranslation();
  if (!title) return null;
  const label = t("workbench.splitNamed", { title });
  return (
    <HoverHint content={label} side="top">
      <span
        aria-label={label}
        className={cn("inline-flex shrink-0 items-center text-muted-foreground/55", className)}
      >
        <Columns2 className="h-3 w-3 shrink-0" aria-hidden />
      </span>
    </HoverHint>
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
