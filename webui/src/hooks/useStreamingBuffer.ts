import { useEffect, useRef, useState } from "react";
import { MotionGlobalConfig } from "motion/react";

import { subscribeStreamingFrame } from "@/lib/streaming-frame-loop";
import { createPaceState, stepPaceState, type PaceState, type StreamRevealUnit } from "@/lib/streaming-reveal";

interface StreamingBuffer {
  source: string;
  streaming: boolean;
  unit: StreamRevealUnit;
  pace: PaceState;
  unsubscribe?: () => void;
}

function hidden() {
  return typeof document !== "undefined" && document.visibilityState === "hidden";
}

function stop(buffer: StreamingBuffer) {
  buffer.unsubscribe?.();
  buffer.unsubscribe = undefined;
}

export function useStreamingBuffer(
  source: string,
  streaming: boolean,
  { enabled, unit }: { enabled: boolean; unit: StreamRevealUnit },
) {
  const paced = enabled && !MotionGlobalConfig.skipAnimations;
  const [revealed, setRevealed] = useState(source.length);
  const ref = useRef<StreamingBuffer>();
  if (!ref.current) ref.current = { source, streaming, unit, pace: createPaceState(source.length) };
  const buffer = ref.current;

  // Keep one frame subscription across appends, but never pace a rewritten prefix.
  const reset = paced
    ? source !== buffer.source && !source.startsWith(buffer.source.slice(0, buffer.pace.revealed))
    : revealed !== source.length;
  if (reset) {
    buffer.pace = createPaceState(source.length);
    if (revealed !== source.length) setRevealed(source.length);
  }
  buffer.source = source;
  buffer.streaming = streaming;
  buffer.unit = unit;

  useEffect(() => {
    if (!paced) return stop(buffer);
    if (!streaming && (buffer.pace.revealed >= source.length || hidden())) {
      stop(buffer);
      if (buffer.pace.revealed < source.length) buffer.pace = createPaceState(source.length);
      setRevealed(source.length);
      return;
    }
    if (buffer.unsubscribe) return;
    buffer.unsubscribe = subscribeStreamingFrame((_now, dtSec) => {
      const { source, streaming, unit, pace } = buffer;
      if (hidden()) {
        if (streaming) return true;
        buffer.pace = createPaceState(source.length);
        setRevealed(source.length);
      } else {
        const previous = pace.revealed;
        const result = stepPaceState(pace, source, streaming, unit, dtSec);
        if (result.revealed !== previous) setRevealed(result.revealed);
        if (result.hasPendingBacklog) return true;
      }
      buffer.unsubscribe = undefined;
      return false;
    });
  }, [buffer, paced, source, streaming, unit]);

  useEffect(() => () => stop(buffer), [buffer]);

  if (!paced || revealed >= source.length) return { text: source, active: streaming };
  return { text: source.slice(0, revealed), active: true };
}
