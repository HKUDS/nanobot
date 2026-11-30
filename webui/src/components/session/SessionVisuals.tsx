import { useSyncExternalStore } from "react";
import { Check, Columns2, Pin } from "lucide-react";
import { useTranslation } from "react-i18next";

import { AutomationsIcon } from "@/components/icons/product-icons";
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

export function useLiveClock(showSeconds: boolean): number {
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
            className="absolute h-3 w-3 rounded-full bg-amber-500/25 dark:bg-amber-400/25"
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
              "rounded-full bg-[#d97742] dark:bg-[#ea8c55]",
              size === "md" ? "h-[7px] w-[7px]" : "h-1.5 w-1.5",
            )}
          />
        </span>
      </HoverHint>
    );
  }

  return null;
}

/** Tactile circular completion button inspired by Things 3 — crisp feedback on hover & completion. */
export function ZenDoneCircle({
  completed = false,
  label,
  onClick,
  className,
}: {
  completed?: boolean;
  label: string;
  onClick: () => void;
  className?: string;
}) {
  return (
    <HoverHint content={label} side="top">
      <button
        type="button"
        aria-label={label}
        onClick={(event) => {
          event.stopPropagation();
          onClick();
        }}
        className={cn(
          "group/done relative inline-flex h-[18px] w-[18px] shrink-0 items-center justify-center rounded-full border transition-all duration-150 before:absolute before:-inset-1.5 before:content-[''] active:scale-95 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-foreground/30 focus-visible:ring-offset-1",
          completed
            ? "zen-done-pop border-foreground bg-foreground text-background"
            : "border-foreground/25 bg-transparent text-transparent hover:border-foreground/55 hover:bg-foreground/[0.04] hover:text-foreground/75 dark:border-white/25 dark:hover:border-white/55",
          className,
        )}
      >
        <Check
          className={cn(
            "h-2.5 w-2.5 transition-transform duration-150",
            completed ? "scale-100" : "scale-75 group-hover/done:scale-100",
          )}
          strokeWidth={2.75}
          aria-hidden
        />
      </button>
    </HoverHint>
  );
}

export function RunningSessionElapsed({ startedAtSec }: { startedAtSec: number | null | undefined }) {
  const nowMs = useLiveClock(Boolean(startedAtSec));
  return <LiveElapsedBadge startedAtSec={startedAtSec} nowMs={nowMs} />;
}

/** Calm tabular elapsed time — pure typography without loud pill chrome. */
export function LiveElapsedBadge({
  startedAtSec,
  nowMs,
  className,
}: {
  startedAtSec: number | null | undefined;
  nowMs: number;
  className?: string;
}) {
  const elapsed = formatElapsedDuration(startedAtSec, nowMs);
  if (!elapsed) return null;
  return (
    <span
      className={cn(
        "shrink-0 text-[12px] font-normal tabular-nums text-muted-foreground/60",
        className,
      )}
    >
      {elapsed}
    </span>
  );
}

/** Ultra-quiet neutral project mark (keeps chromatic budget strictly for runtime states). */
export function ProjectDot({
  className,
}: {
  color?: string;
  className?: string;
}) {
  return (
    <span
      aria-hidden
      className={cn("inline-block h-1.5 w-1.5 shrink-0 rounded-full bg-foreground/25", className)}
    />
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
  compact?: boolean;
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
        <Columns2 className="h-3 w-3 shrink-0" strokeWidth={1.75} aria-hidden />
      </span>
    </HoverHint>
  );
}

export function SubtlePinMark() {
  return (
    <Pin
      className="h-3 w-3 shrink-0 text-muted-foreground/50"
      strokeWidth={1.75}
      aria-hidden
    />
  );
}
