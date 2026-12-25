import { useCallback, useEffect, useRef, useState, type PointerEvent as ReactPointerEvent, type RefObject } from "react";

export const FILE_PREVIEW_MIN_WIDTH = 360;
export const FILE_PREVIEW_MAX_WIDTH = 860;
const FILE_PREVIEW_MIN_MAIN_WIDTH = 420;

type ResizeStart = (event: ReactPointerEvent<HTMLButtonElement>) => void;
interface FilePreviewResizeController {
  minWidth: number;
  getMaxWidth: () => number;
  setWidth: (width: number) => void;
}

const resizeControllers = new WeakMap<ResizeStart, FilePreviewResizeController>();
export function getFilePreviewResizeController(onResizeStart: ResizeStart) {
  return resizeControllers.get(onResizeStart);
}

function clamp(width: number, max: number) {
  return Math.min(Math.max(width, FILE_PREVIEW_MIN_WIDTH), max);
}

function bounds(shell: HTMLElement | null) {
  const rect = shell?.getBoundingClientRect();
  const { right, width } = rect && rect.width > 0 ? rect : { right: window.innerWidth, width: window.innerWidth };
  const available = width > 0 ? width : FILE_PREVIEW_MIN_WIDTH;
  return { right, max: Math.min(available, clamp(width - FILE_PREVIEW_MIN_MAIN_WIDTH, FILE_PREVIEW_MAX_WIDTH)) };
}

function paint(panel: HTMLElement | null, width: number) {
  panel?.style.setProperty("--file-preview-width", `${width}px`);
  panel?.style.setProperty("--file-preview-slot-width", `${width}px`);
}

export function useFilePreviewResize(
  shellRef: RefObject<HTMLElement>, previewOpen: boolean, storedWidth: number, setFilePreviewWidth: (width: number) => void,
) {
  const panelRef = useRef<HTMLElement>(null);
  const [maxWidth, setMaxWidth] = useState(FILE_PREVIEW_MAX_WIDTH);
  const maxRef = useRef(maxWidth);
  maxRef.current = maxWidth;
  const cancel = useRef<() => void>();
  const cancelResize = useCallback(() => cancel.current?.(), []);
  useEffect(() => cancelResize, [cancelResize]);

  const setWidth = useCallback((width: number) => {
    const { max } = bounds(shellRef.current);
    const next = clamp(width, max);
    maxRef.current = max;
    setMaxWidth(max);
    paint(panelRef.current, next);
    setFilePreviewWidth(next);
  }, [setFilePreviewWidth, shellRef]);

  const startResize = useCallback<ResizeStart>(event => {
    if (event.button !== 0) return;
    cancelResize();
    event.preventDefault();
    event.stopPropagation();
    const { pointerId } = event;
    const panel = panelRef.current;
    const { right, max } = bounds(shellRef.current);
    const body = document.body.style;
    const { cursor, userSelect } = body;
    const transition = panel?.style.transition ?? "";
    const iframe = panel?.querySelector("iframe");
    const pointerEvents = iframe?.style.pointerEvents ?? "";
    body.cursor = "col-resize";
    body.userSelect = "none";
    if (panel) panel.style.transition = "none";
    if (iframe) iframe.style.pointerEvents = "none";

    // Paint at most once per frame. Persist only on the matching pointer's up/cancel.
    let next: number;
    let frame: number | null = null;
    const schedule = (clientX: number) => {
      next = clamp(right - clientX, max);
      frame ??= window.requestAnimationFrame(() => {
        frame = null;
        paint(panel, next);
      });
    };
    const move = (e: PointerEvent) => {
      if (e.pointerId !== pointerId) return;
      e.preventDefault();
      schedule(e.clientX);
    };
    const stop = (e?: PointerEvent) => {
      if (e && e.pointerId !== pointerId) return;
      if (frame !== null) window.cancelAnimationFrame(frame);
      paint(panel, next);
      if (panel) panel.style.transition = transition;
      if (iframe) iframe.style.pointerEvents = pointerEvents;
      if (e) setFilePreviewWidth(next);
      body.cursor = cursor;
      body.userSelect = userSelect;
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", stop);
      window.removeEventListener("pointercancel", stop);
      window.removeEventListener("blur", cancelResize);
      cancel.current = undefined;
    };
    cancel.current = () => stop();
    schedule(event.clientX);
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", stop);
    window.addEventListener("pointercancel", stop);
    window.addEventListener("blur", cancelResize);
  }, [cancelResize, setFilePreviewWidth, shellRef]);

  const minWidth = FILE_PREVIEW_MIN_WIDTH;
  resizeControllers.set(startResize, { minWidth, getMaxWidth: () => maxRef.current, setWidth });
  useEffect(() => {
    if (!previewOpen) return;
    const measure = () => setMaxWidth(bounds(shellRef.current).max);
    measure();
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(measure);
    if (shellRef.current) observer?.observe(shellRef.current);
    window.addEventListener("resize", measure);
    return () => {
      observer?.disconnect();
      window.removeEventListener("resize", measure);
    };
  }, [previewOpen, shellRef]);

  return { width: clamp(storedWidth, maxWidth), minWidth, maxWidth, panelRef, startResize, cancelResize, setWidth };
}
