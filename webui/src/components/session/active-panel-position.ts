import { useLayoutEffect, useRef, useState, type KeyboardEvent, type PointerEvent } from "react";

export type PanelPoint = { x: number; y: number };
export type ActiveDialogueGroupBy = "none" | "status" | "project";
export type PanelPreferences = { pinned: boolean | null; position: PanelPoint | null; groupBy: ActiveDialogueGroupBy };
const PINNED_PANEL_MIN_VIEWPORT_WIDTH = 1360;
const key = "nanobot-webui.active-dialogues-panel";
const margin = 8;

export function useCanFloatPanel(minWidth = PINNED_PANEL_MIN_VIEWPORT_WIDTH): boolean {
  const read = () => typeof window === "undefined" || window.innerWidth >= minWidth;
  const [fits, setFits] = useState(read);
  useLayoutEffect(() => {
    const update = () => setFits(window.innerWidth >= minWidth);
    update();
    window.addEventListener("resize", update);
    return () => window.removeEventListener("resize", update);
  }, [minWidth]);
  return fits;
}

export function readPanelPreferences(): PanelPreferences {
  try {
    const saved = JSON.parse(localStorage.getItem(key) ?? "null");
    const p = saved?.position;
    const groupBy = saved?.groupBy === "status" || saved?.groupBy === "project" ? saved.groupBy : "none";
    return {
      pinned: typeof saved?.pinned === "boolean" ? saved.pinned : null,
      position: Number.isFinite(p?.x) && Number.isFinite(p?.y) ? { x: p.x, y: p.y } : null,
      groupBy,
    };
  } catch {
    return { pinned: null, position: null, groupBy: "none" };
  }
}

export function writePanelPreferences(value: PanelPreferences) {
  try { localStorage.setItem(key, JSON.stringify(value)); } catch { /* Storage is optional. */ }
}

export function usePanelPosition(preferred: PanelPoint | null, onMove: (point: PanelPoint) => void) {
  const panel = useRef<HTMLElement>(null);
  const drag = useRef<{ id: number; offset: PanelPoint } | null>(null);
  const [preview, setPreview] = useState<PanelPoint | null>(null);
  const [bounds, setBounds] = useState(() => ({
    x: typeof window === "undefined" ? margin : Math.max(margin, window.innerWidth - 272 - margin),
    y: typeof window === "undefined" ? margin : Math.max(margin, window.innerHeight - 200 - margin),
  }));
  useLayoutEffect(() => {
    const node = panel.current!;
    function measure() {
      const rect = node.getBoundingClientRect();
      const x = Math.max(margin, window.innerWidth - rect.width - margin);
      const y = Math.max(margin, window.innerHeight - rect.height - margin);
      setBounds(last => last.x === x && last.y === y ? last : { x, y });
    }
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(node);
    window.addEventListener("resize", measure);
    return () => { observer.disconnect(); window.removeEventListener("resize", measure); };
  }, []);

  function clamp({ x, y }: PanelPoint) {
    return { x: Math.max(margin, Math.min(bounds.x, x)), y: Math.max(margin, Math.min(bounds.y, y)) };
  }
  const point = clamp(preview ?? preferred ?? { x: bounds.x, y: 48 });
  function target(event: PointerEvent) {
    const gesture = drag.current;
    if (!gesture || gesture.id !== event.pointerId) return null;
    return clamp({ x: event.clientX - gesture.offset.x, y: event.clientY - gesture.offset.y });
  }
  function end(event: PointerEvent) {
    if (drag.current?.id !== event.pointerId) return;
    drag.current = null;
    setPreview(null);
  }
  return {
    panel, style: { left: point.x, top: point.y },
    dragHandle: {
      onPointerDown(event: PointerEvent<HTMLElement>) {
        if (event.button !== 0 || drag.current || !event.currentTarget.contains(event.target as Node)) return;
        event.currentTarget.setPointerCapture?.(event.pointerId);
        drag.current = { id: event.pointerId, offset: { x: event.clientX - point.x, y: event.clientY - point.y } };
      },
      onPointerMove(event: PointerEvent) { const next = target(event); if (next) setPreview(next); },
      onPointerUp(event: PointerEvent) { const next = target(event); if (next) onMove(next); end(event); },
      onPointerCancel: end,
      onLostPointerCapture: end,
    },
    onGripKeyDown(event: KeyboardEvent) {
      const step = event.shiftKey ? 32 : 8;
      const next = { ...point };
      switch (event.key) {
        case "ArrowLeft": next.x -= step; break;
        case "ArrowRight": next.x += step; break;
        case "ArrowUp": next.y -= step; break;
        case "ArrowDown": next.y += step; break;
        default: return;
      }
      event.preventDefault();
      event.stopPropagation();
      onMove(clamp(next));
    },
  };
}
