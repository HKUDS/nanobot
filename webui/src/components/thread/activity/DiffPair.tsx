import { useLayoutEffect, useRef } from "react";

import { cn } from "@/lib/utils";

export function DiffPair({ added, deleted, live = false }: { added: number; deleted: number; live?: boolean }) {
  return (
    <span className="inline-flex shrink-0 items-baseline gap-1.5 leading-[inherit] tabular-nums" data-testid="activity-diff-pair">
      <DiffValue sign="+" value={added} live={live} className="text-diff-added-foreground" />
      <DiffValue sign="-" value={deleted} live={live} className="text-diff-deleted-foreground" />
    </span>
  );
}

function DiffValue({ sign, value, live, className }: { sign: string; value: number; live: boolean; className: string }) {
  const safeValue = Number.isFinite(value) ? Math.max(0, Math.round(value)) : 0;
  const track = useRef<HTMLSpanElement>(null);
  const previous = useRef(safeValue);
  useLayoutEffect(() => {
    const old = previous.current;
    previous.current = safeValue;
    const node = track.current;
    if (old === safeValue || !live || !node?.animate || window.matchMedia?.("(prefers-reduced-motion: reduce)").matches) return;
    // Both numbers ride the same strip; increases in signed value travel up.
    const forwards = sign === "+" ? safeValue > old : safeValue < old;
    node.dataset.previous = String(old);
    node.dataset.roll = forwards ? "up" : "down";
    const animation = node.animate([
      { transform: `translateY(${forwards ? "100%" : "-100%"})` },
      { transform: "translateY(0)" },
    ], { duration: 200, easing: "cubic-bezier(.2,.7,.25,1)" });
    const clear = () => {
      delete node.dataset.previous;
      delete node.dataset.roll;
    };
    animation.onfinish = clear;
    return () => {
      animation.onfinish = null;
      animation.cancel();
      clear();
    };
  }, [safeValue, live, sign]);
  if (safeValue === 0) return null;
  return (
    <span className={cn("inline-flex items-baseline leading-[inherit]", className)} aria-label={`${sign}${safeValue}`}>
      <span className="sr-only">{sign}{safeValue}</span>
      <span aria-hidden className="file-edit-counter" data-sign={sign}>
        <span className="file-edit-counter-window">
          <span ref={track} className="file-edit-counter-track" data-current={safeValue} />
        </span>
      </span>
    </span>
  );
}
