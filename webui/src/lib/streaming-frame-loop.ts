/**
 * Single page-wide requestAnimationFrame loop shared by all active streaming
 * buffers and blur-in animators. Stops automatically as soon as every
 * subscriber has settled.
 *
 * Inspired by kubai087's streamed text pacing and Blur-in specification
 * (https://github.com/kubai087).
 */

export type StreamingFrameCallback = (now: number, dtSec: number) => boolean;

const MIN_DT_SEC = 0.001;
const MAX_DT_SEC = 0.25;

const subscribers = new Set<StreamingFrameCallback>();
let frameId: number | null = null;
let lastFrameTime: number | null = null;

function stopLoop(): void {
  if (frameId !== null && typeof window !== "undefined") {
    window.cancelAnimationFrame(frameId);
  }
  frameId = null;
  lastFrameTime = null;
}

function tick(now: number): void {
  frameId = null;
  const previous = lastFrameTime;
  lastFrameTime = now;
  const dtSec = previous === null
    ? 1 / 60
    : Math.min(MAX_DT_SEC, Math.max(MIN_DT_SEC, (now - previous) / 1000));

  for (const callback of Array.from(subscribers)) {
    let keepRunning: boolean;
    try {
      keepRunning = callback(now, dtSec);
    } catch {
      keepRunning = false;
    }
    if (!keepRunning) {
      subscribers.delete(callback);
    }
  }

  if (subscribers.size > 0 && typeof window !== "undefined") {
    frameId = window.requestAnimationFrame(tick);
  } else {
    lastFrameTime = null;
  }
}

function ensureRunning(): void {
  if (frameId !== null || subscribers.size === 0 || typeof window === "undefined") {
    return;
  }
  lastFrameTime = null;
  frameId = window.requestAnimationFrame(tick);
}

/**
 * Subscribe a per-frame callback to the shared loop.
 * Return `true` from `callback` to keep ticking, or `false` once settled.
 */
export function subscribeStreamingFrame(callback: StreamingFrameCallback): () => void {
  subscribers.add(callback);
  ensureRunning();
  return () => {
    subscribers.delete(callback);
    if (subscribers.size === 0) {
      stopLoop();
    }
  };
}

/** Test helper exposing whether the shared animation loop is currently active. */
export function hasActiveStreamingFrames(): boolean {
  return frameId !== null || subscribers.size > 0;
}
