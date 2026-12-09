import { useCallback, useLayoutEffect, useRef, type RefObject } from "react";

/** FLIP surviving rows inside the archived row's list, not the project sections below it. */
export function useArchiveRowMotion(viewport: RefObject<HTMLElement>) {
  const before = useRef(new Map<HTMLElement, number>());
  const animations = useRef(new Map<HTMLElement, Animation>());

  const capture = useCallback((keys: string[]) => {
    const root = viewport.current;
    before.current.clear();
    if (!root || window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;
    const removing = new Set(keys);
    const lists = new Set<HTMLElement>();
    for (const row of root.querySelectorAll<HTMLElement>("[data-archive-row]")) {
      if (removing.has(row.dataset.archiveRow!)) lists.add(row.parentElement!);
    }
    const viewportRect = root.getBoundingClientRect();
    for (const list of lists) {
      const listTop = list.getBoundingClientRect().top;
      for (const row of list.querySelectorAll<HTMLElement>(":scope > [data-archive-row]")) {
        if (removing.has(row.dataset.archiveRow!)) continue;
        const rect = row.getBoundingClientRect();
        if (rect.bottom > viewportRect.top && rect.top < viewportRect.bottom) before.current.set(row, rect.top - listTop);
      }
    }
  }, [viewport]);

  useLayoutEffect(() => {
    const offsets = before.current;
    if (!offsets.size) return;
    // On a second archive, capture measured the in-flight pose. Measure the new layout without it.
    for (const row of offsets.keys()) animations.current.get(row)?.cancel();
    for (const [row, top] of offsets) {
      if (!row.isConnected) continue;
      const delta = top - (row.getBoundingClientRect().top - row.parentElement!.getBoundingClientRect().top);
      if (Math.abs(delta) < 0.5) continue;
      const animation = row.animate([{ transform: `translateY(${delta}px)` }, { transform: "translateY(0)" }], {
        duration: 180, easing: "cubic-bezier(0.2, 0, 0, 1)",
      });
      animations.current.set(row, animation);
      animation.onfinish = animation.oncancel = () => {
        if (animations.current.get(row) === animation) animations.current.delete(row);
      };
    }
    offsets.clear();
  });

  useLayoutEffect(() => {
    const active = animations.current;
    return () => { for (const animation of active.values()) animation.cancel(); };
  }, []);
  return capture;
}
