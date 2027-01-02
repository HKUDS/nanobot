import { useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent, type MouseEvent, type PointerEvent } from "react";

const DRAG_ACTIVATION_THRESHOLD_PX = 8;

interface PresetDrag {
  key: string;
  surface: HTMLElement;
  pointerId: number;
  startY: number;
  pointerY: number;
  grabOffset: number;
  active: boolean;
  keys: string[];
}

export function useModelPresetDrag({
  keys, disabled, onReorder,
}: {
  keys: string[];
  disabled: boolean;
  onReorder: (keys: string[]) => void;
}) {
  const listRef = useRef<HTMLDivElement>(null);
  const drag = useRef<PresetDrag | null>(null);
  const frame = useRef<number>();
  const suppressClick = useRef(false);
  const positions = useRef<Map<string, DOMRect> | null>(null);
  const animations = useRef(new Set<Animation>()).current;
  const [preview, setPreview] = useState<Pick<PresetDrag, "key" | "keys"> | null>(null);

  const surfaces = () => Array.from(
    listRef.current?.querySelectorAll<HTMLElement>("[data-preset-sort-surface]") ?? [],
  );
  function cancelAnimations() {
    for (const animation of animations) animation.cancel();
    animations.clear();
  }
  function rememberPositions() {
    positions.current = new Map(surfaces().map(element => [
      element.dataset.presetSortSurface!, element.getBoundingClientRect(),
    ]));
    cancelAnimations();
  }
  const followPointer = () => {
    const current = drag.current;
    if (!current?.active) return;
    const surface = current.surface;
    const top = surface.parentElement!.getBoundingClientRect().top;
    surface.style.transform = `translateY(${current.pointerY - current.grabOffset - top}px)`;
  };
  const trackPointer = () => {
    followPointer();
    frame.current = requestAnimationFrame(trackPointer);
  };

  useLayoutEffect(() => {
    const previous = positions.current;
    if (!previous) return;
    positions.current = null;
    const reduceMotion = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    for (const element of surfaces()) {
      const key = element.dataset.presetSortSurface!;
      const dragging = key === drag.current?.key && drag.current.active;
      if (!dragging) element.style.transform = "";
      const before = previous.get(key);
      if (!before || reduceMotion || typeof element.animate !== "function") continue;
      const after = element.getBoundingClientRect();
      const offset = dragging ? 0 : before.top - after.top;
      if (Math.abs(offset) < 0.5 && Math.abs(before.height - after.height) < 0.5) continue;
      const animation = element.animate({
        scale: [`1 ${before.height / after.height}`, "1 1"],
        ...(!dragging && { transform: [`translateY(${offset}px)`, "translateY(0)"] }),
      }, { duration: 240, easing: "cubic-bezier(0.2, 0, 0, 1)" });
      animations.add(animation);
      animation.addEventListener("finish", () => animations.delete(animation), { once: true });
    }
    followPointer();
  }, [preview]);

  useEffect(() => () => {
    if (frame.current !== undefined) cancelAnimationFrame(frame.current);
    cancelAnimations();
  }, []);

  const finish = (save: boolean) => {
    const current = drag.current;
    if (!current) return;
    if (frame.current !== undefined) cancelAnimationFrame(frame.current);
    if (current.active) rememberPositions();
    drag.current = null;
    if (listRef.current?.hasPointerCapture(current.pointerId)) {
      listRef.current.releasePointerCapture(current.pointerId);
    }
    if (!current.active) return;
    setPreview(null);
    if (save && !disabled) onReorder(current.keys);
  };

  return {
    listRef,
    previewKeys: preview?.keys ?? keys,
    draggedKey: preview?.key,
    start: (event: PointerEvent, key: string) => {
      if (disabled || event.button !== 0 || !keys.includes(key)) return;
      if (!(event.target as HTMLElement | null)?.closest("[data-preset-reorder-handle]")) return;
      const surface = surfaces().find((element) => element.dataset.presetSortSurface === key);
      if (!surface) return;
      drag.current = {
        key, surface, pointerId: event.pointerId, startY: event.clientY, pointerY: event.clientY,
        grabOffset: event.clientY - surface.getBoundingClientRect().top,
        active: false, keys,
      };
    },
    listProps: {
      onPointerDownCapture: () => { suppressClick.current = false; },
      onPointerMove: (event: PointerEvent<HTMLDivElement>) => {
        const current = drag.current;
        if (!current || current.pointerId !== event.pointerId || disabled) return;
        if (!event.buttons) { finish(false); return; }
        current.pointerY = event.clientY;
        if (!current.active) {
          if (Math.abs(current.pointerY - current.startY) < DRAG_ACTIVATION_THRESHOLD_PX) return;
          rememberPositions();
          current.active = true;
          suppressClick.current = true;
          event.currentTarget.setPointerCapture(event.pointerId);
          setPreview({ key: current.key, keys: current.keys });
          trackPointer();
        }
        event.preventDefault();
        let index = 0;
        for (const row of event.currentTarget.querySelectorAll<HTMLElement>("[data-preset-sort-key]")) {
          const key = row.dataset.presetSortKey!;
          if (key === current.key || !keys.includes(key)) continue;
          const rect = row.getBoundingClientRect();
          if (current.pointerY > rect.top + rect.height / 2) index++;
        }
        if (index !== current.keys.indexOf(current.key)) {
          rememberPositions();
          const next = current.keys.filter((key) => key !== current.key);
          next.splice(index, 0, current.key);
          current.keys = next;
          setPreview({ key: current.key, keys: next });
        }
        followPointer();
      },
      onPointerUp: () => finish(true),
      onPointerCancel: () => finish(false),
      onLostPointerCapture: () => finish(false),
      onClickCapture: (event: MouseEvent) => {
        if (!suppressClick.current) return;
        event.preventDefault();
        event.stopPropagation();
        suppressClick.current = false;
      },
      onKeyDownCapture: (event: KeyboardEvent) => {
        suppressClick.current = false;
        if (event.key === "Escape" && drag.current?.active) {
          event.preventDefault();
          event.stopPropagation();
          finish(false);
        }
      },
    },
  };
}
