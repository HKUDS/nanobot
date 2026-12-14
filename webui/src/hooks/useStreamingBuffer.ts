import { useEffect, useRef, useState } from "react";
import { MotionGlobalConfig } from "motion/react";

import { subscribeStreamingFrame } from "@/lib/streaming-frame-loop";
import {
  createPaceState,
  STREAM_REVEAL_DEFAULTS,
  stepPaceState,
  type PaceState,
  type StreamRevealUnit,
} from "@/lib/streaming-reveal";

export interface UseStreamingBufferOptions {
  /** Reveal unit (letter, word, or phrase). */
  unit: StreamRevealUnit;
  /** Disable pacing entirely (e.g. user selected Off). */
  enabled: boolean;
  /** Override default reveal speed (chars/sec). */
  speedCps?: number;
}

export interface StreamingBufferResult {
  /** Paced prefix of `source` to render on screen. */
  text: string;
  /** True while the upstream stream is active or buffered text is still draining. */
  active: boolean;
  /** True after upstream `streaming` ends while remaining buffered text finishes within ~0.3 s. */
  draining: boolean;
}

/**
 * Buffers streamed text and reveals whole units at a steady backlog-aware pace
 * driven by the shared page animation-frame loop without tearing down the loop
 * when new chunks arrive.
 */
export function useStreamingBuffer(
  source: string,
  streaming: boolean,
  options: UseStreamingBufferOptions,
): StreamingBufferResult {
  const skipAnimations = Boolean(MotionGlobalConfig.skipAnimations);
  const activeEnabled = options.enabled && !skipAnimations;
  const speedCps = options.speedCps ?? STREAM_REVEAL_DEFAULTS.speedCps;

  const [revealedLength, setRevealedLength] = useState<number>(() => {
    if (!activeEnabled || !streaming) return source.length;
    return source.length <= STREAM_REVEAL_DEFAULTS.initialAnimateMaxChars ? 0 : source.length;
  });

  const paceRef = useRef<PaceState>(createPaceState(revealedLength, speedCps));
  const sourceRef = useRef(source);
  const streamingRef = useRef(streaming);
  const unitRef = useRef(options.unit);
  const speedRef = useRef(speedCps);
  const prevSourceRef = useRef(source);
  const unsubscribeRef = useRef<(() => void) | null>(null);

  sourceRef.current = source;
  streamingRef.current = streaming;
  unitRef.current = options.unit;
  speedRef.current = speedCps;

  // Handle non-monotonic replacements (e.g. session reuse or history replacement).
  if (
    activeEnabled
    && prevSourceRef.current !== source
    && !source.startsWith(prevSourceRef.current.slice(0, Math.min(prevSourceRef.current.length, paceRef.current.revealed)))
  ) {
    const nextRevealed = !streaming || source.length > STREAM_REVEAL_DEFAULTS.initialAnimateMaxChars
      ? source.length
      : 0;
    paceRef.current = createPaceState(nextRevealed, speedCps);
    if (revealedLength !== nextRevealed) {
      setRevealedLength(nextRevealed);
    }
  }
  prevSourceRef.current = source;

  // When pacing is disabled, immediately reflect full source without timers.
  if (!activeEnabled && revealedLength !== source.length) {
    paceRef.current.revealed = source.length;
    paceRef.current.carry = 0;
    paceRef.current.finishRate = null;
    setRevealedLength(source.length);
  }

  useEffect(() => {
    if (!activeEnabled) {
      unsubscribeRef.current?.();
      unsubscribeRef.current = null;
      return;
    }

    // Already caught up and upstream is done — no frame loop needed.
    if (!streaming && paceRef.current.revealed >= source.length) {
      unsubscribeRef.current?.();
      unsubscribeRef.current = null;
      setRevealedLength((current) => (current === source.length ? current : source.length));
      return;
    }

    // If tab is hidden and stream ended, snap immediately rather than holding backlog.
    if (!streaming && typeof document !== "undefined" && document.visibilityState === "hidden") {
      unsubscribeRef.current?.();
      unsubscribeRef.current = null;
      paceRef.current.revealed = source.length;
      paceRef.current.carry = 0;
      paceRef.current.finishRate = null;
      setRevealedLength(source.length);
      return;
    }

    // Keep an existing subscription running uninterrupted across incoming chunks!
    if (unsubscribeRef.current) return;

    unsubscribeRef.current = subscribeStreamingFrame((_now, dtSec) => {
      const currentSource = sourceRef.current;
      const currentStreaming = streamingRef.current;

      if (typeof document !== "undefined" && document.visibilityState === "hidden") {
        if (!currentStreaming) {
          paceRef.current.revealed = currentSource.length;
          paceRef.current.carry = 0;
          paceRef.current.finishRate = null;
          setRevealedLength(currentSource.length);
          unsubscribeRef.current = null;
          return false;
        }
        return true;
      }

      const prevRevealed = paceRef.current.revealed;
      const result = stepPaceState(
        paceRef.current,
        currentSource,
        currentStreaming,
        unitRef.current,
        dtSec,
        speedRef.current,
      );

      if (result.revealed !== prevRevealed) {
        setRevealedLength(result.revealed);
      }

      if (result.settled || !result.hasPendingBacklog) {
        unsubscribeRef.current = null;
        return false;
      }
      return true;
    });
  }, [activeEnabled, source, streaming, options.unit, speedCps]);

  useEffect(() => () => {
    unsubscribeRef.current?.();
    unsubscribeRef.current = null;
  }, []);

  if (!activeEnabled) {
    return { text: source, active: streaming, draining: false };
  }

  const clampedLength = Math.min(revealedLength, source.length);
  const draining = !streaming && clampedLength < source.length;
  return {
    text: clampedLength >= source.length ? source : source.slice(0, clampedLength),
    active: streaming || draining,
    draining,
  };
}
