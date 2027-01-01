import type { KeyboardEvent } from "react";

// An inactive list starts at the edge approached. Only the thinking rail accepts horizontal keys.
export function navigatePicker(event: KeyboardEvent, index: number | null, count: number, edges: "wrap" | "clamp", rtl?: boolean) {
  if (!count) return;
  const previous = (index ?? count) - 1;
  const next = (index ?? -1) + 1;
  const targets: Record<string, number> = { ArrowUp: previous, ArrowDown: next, Home: 0, End: count - 1 };
  if (rtl !== undefined) {
    targets.ArrowLeft = rtl ? next : previous;
    targets.ArrowRight = rtl ? previous : next;
  }
  const target = targets[event.key];
  if (target === undefined) return;
  event.preventDefault();
  return edges === "wrap" ? (target + count) % count : Math.max(0, Math.min(count - 1, target));
}
