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
  /** Enable backlog-aware frame pacing. */
  enabled: boolean;
}

export interface StreamingBufferResult {
  /** Paced prefix of `source` to render on screen. */
  text: string;
  /** True while the upstream stream is active or buffered text is still draining. */
  active: boolean;
}

/**
 * Buffers streamed text and reveals whole units at a steady backlog-aware pace
 * driven by the shared page animation-frame loop without tearing down the loop
 * when new chunks arrive.
 *
 * Text already present on mount or introduced via a non-monotonic replacement
 * (e.g. returning to a cached conversation) is revealed immediately so cached
 * history never replays from offset 0.
 */
export function useStreamingBuffer(
  source: string,
  streaming: boolean,
  options: UseStreamingBufferOptions,
): StreamingBufferResult {
  const activeEnabled = options.enabled && !MotionGlobalConfig.skipAnimations;
  const speedCps = STREAM_REVEAL_DEFAULTS.speedCps;

  const [revealedLength, setRevealedLength] = useState<number>(source.length);
  const paceRef = useRef<PaceState>(createPaceState(source.length, speedCps));
  const sourceRef = useRef(source);
  const streamingRef = useRef(streaming);
  const unitRef = useRef(options.unit);
  const prevSourceRef = useRef(source);
  const unsubscribeRef = useRef<(() => void) | null>(null);

  sourceRef.current = source;
  streamingRef.current = streaming;
  unitRef.current = options.unit;

  const snapToSource = () => {
    paceRef.current = createPaceState(source.length, speedCps);
    if (revealedLength !== source.length) {
      setRevealedLength(source.length);
    }
  };

  // Non-monotonic replacement (e.g. switching or editing text) snaps immediately.
  if (
    activeEnabled
    && prevSourceRef.current !== source
    && !source.startsWith(prevSourceRef.current.slice(0, Math.min(prevSourceRef.current.length, paceRef.current.revealed)))
  ) {
    snapToSource();
  }
  prevSourceRef.current = source;

  if (!activeEnabled && revealedLength !== source.length) {
    snapToSource();
  }

  useEffect(() => {
    if (!activeEnabled) {
      unsubscribeRef.current?.();
      unsubscribeRef.current = null;
      return;
    }

    if (!streaming && paceRef.current.revealed >= source.length) {
      unsubscribeRef.current?.();
      unsubscribeRef.current = null;
      setRevealedLength((current) => (current === source.length ? current : source.length));
      return;
    }

    if (!streaming && typeof document !== "undefined" && document.visibilityState === "hidden") {
      unsubscribeRef.current?.();
      unsubscribeRef.current = null;
      paceRef.current = createPaceState(source.length, speedCps);
      setRevealedLength(source.length);
      return;
    }

    if (unsubscribeRef.current) return;

    unsubscribeRef.current = subscribeStreamingFrame((_now, dtSec) => {
      const currentSource = sourceRef.current;
      const currentStreaming = streamingRef.current;

      if (typeof document !== "undefined" && document.visibilityState === "hidden") {
        if (!currentStreaming) {
          paceRef.current = createPaceState(currentSource.length, speedCps);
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
        speedCps,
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
    return { text: source, active: streaming };
  }

  const clampedLength = Math.min(revealedLength, source.length);
  return {
    text: clampedLength >= source.length ? source : source.slice(0, clampedLength),
    active: streaming || clampedLength < source.length,
  };
}
