import { useEffect, useState } from "react";
import type { StreamClock } from "@/application/thread/stream-batch";
import { useThreadVisibility } from "@/hooks/useThreadVisibility";

const BACKGROUND_FLUSH_INTERVAL_MS = 1_000;
const VISIBLE_FLUSH_INTERVAL_MS = 50;

// Only the wake-up belongs to the browser. The pending text belongs to its transcript generation.
function createClock() {
  let visible = true;
  let pending: (() => void) | undefined;
  let frame: number | undefined;
  let timer: number | undefined;
  let lastFlush = 0;

  function cancel() {
    if (frame !== undefined) window.cancelAnimationFrame(frame);
    if (timer !== undefined) window.clearTimeout(timer);
    frame = timer = pending = undefined;
    lastFlush = 0;
  }

  function flush() {
    const callback = pending;
    pending = undefined;
    callback?.();
  }

  function schedule(callback: () => void) {
    pending = callback;
    if (!visible || document.visibilityState === "hidden") {
      timer = window.setTimeout(() => { timer = undefined; flush(); }, BACKGROUND_FLUSH_INTERVAL_MS);
      return;
    }
    const delay = VISIBLE_FLUSH_INTERVAL_MS - (performance.now() - lastFlush);
    if (delay > 0) {
      timer = window.setTimeout(() => { timer = undefined; schedule(callback); }, delay);
      return;
    }
    frame = window.requestAnimationFrame(() => {
      frame = undefined;
      lastFlush = performance.now();
      flush();
    });
  }

  function visibilityChanged(next: boolean) {
    visible = next;
    if (!pending) return;
    const callback = pending;
    cancel();
    if (visible && document.visibilityState === "visible") callback();
    else schedule(callback);
  }

  return { cancel, schedule, visibilityChanged };
}

export function useStreamBatch(): StreamClock {
  const visible = useThreadVisibility();
  const [clock] = useState(createClock);
  useEffect(() => {
    const update = () => clock.visibilityChanged(visible);
    update();
    document.addEventListener("visibilitychange", update);
    return () => document.removeEventListener("visibilitychange", update);
  }, [clock, visible]);
  return clock;
}
