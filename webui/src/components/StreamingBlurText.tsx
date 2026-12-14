/**
 * Stable-key CSS Blur-in reveal components for streamed prose and code.
 *
 * Characters revealed in the same animation frame share a single birth time and
 * therefore a single `<span key={batchStart}>` wrapper, keeping DOM node counts
 * O(1) (~15-25 active spans max) even during large bursts. Each run schedules
 * its own settle unwrap so completed paragraphs release their spans immediately
 * even while later paragraphs continue streaming.
 *
 * Adapted from the streamed text presentation design by kubai087
 * (https://github.com/kubai087).
 */

import {
  createContext,
  useContext,
  useEffect,
  useRef,
  useState,
  type MutableRefObject,
  type ReactNode,
} from "react";
import { MotionGlobalConfig, useReducedMotion } from "motion/react";

import { useStreamingBuffer } from "@/hooks/useStreamingBuffer";
import { STREAM_REVEAL_DEFAULTS, type StreamRevealUnit } from "@/lib/streaming-reveal";

export interface StreamingBlurContextValue {
  active: boolean;
  reducedMotion: boolean;
  /** True only during the initial mount pass of a pre-existing stream. */
  preSettledPassRef: MutableRefObject<boolean>;
}

const INACTIVE_PRE_SETTLED_REF: MutableRefObject<boolean> = { current: false };

export const StreamingBlurContext = createContext<StreamingBlurContextValue>({
  active: false,
  reducedMotion: false,
  preSettledPassRef: INACTIVE_PRE_SETTLED_REF,
});

interface BlurBatch {
  start: number;
  end: number;
  birth: number;
}

interface RunBatchState {
  prevText: string;
  settledEnd: number;
  batches: BlurBatch[];
}

function renderBatchedText(
  text: string,
  state: RunBatchState,
  durationMs: number,
  unitClass: string,
  markPreSettled: boolean,
): { content: ReactNode; nextExpiryMs: number | null } {
  if (!text) {
    state.prevText = "";
    state.settledEnd = 0;
    state.batches = [];
    return { content: text, nextExpiryMs: null };
  }

  const now = performance.now();
  const isInitialMount = state.prevText === "" && state.settledEnd === 0 && state.batches.length === 0;

  if (isInitialMount) {
    state.prevText = text;
    if (markPreSettled || /^\s+$/.test(text)) {
      state.settledEnd = text.length;
      state.batches = [];
    } else {
      state.settledEnd = 0;
      state.batches = [{ start: 0, end: text.length, birth: now }];
    }
  } else if (text !== state.prevText) {
    const prevLen = state.prevText.length;
    if (text.length > prevLen && text.startsWith(state.prevText)) {
      const appended = text.slice(prevLen);
      if (state.batches.length === 0 && /^\s+$/.test(appended)) {
        state.settledEnd = text.length;
      } else {
        state.batches.push({ start: prevLen, end: text.length, birth: now });
      }
    } else {
      // Non-monotonic text change: settle cleanly rather than restarting animations.
      state.settledEnd = text.length;
      state.batches = [];
    }
    state.prevText = text;
  }

  // Expire completed leading batches back into plain text.
  while (state.batches.length > 0 && now - state.batches[0].birth >= durationMs) {
    state.settledEnd = state.batches[0].end;
    state.batches.shift();
  }

  if (state.batches.length === 0) {
    return { content: text, nextExpiryMs: null };
  }

  const nodes: ReactNode[] = [];
  if (state.settledEnd > 0) {
    nodes.push(text.slice(0, state.settledEnd));
  }
  for (const batch of state.batches) {
    const slice = text.slice(batch.start, batch.end);
    if (!slice) continue;
    if (/^\s+$/.test(slice)) {
      nodes.push(slice);
    } else {
      nodes.push(
        <span key={batch.start} data-stream-blur-unit={batch.start} className={unitClass}>
          {slice}
        </span>,
      );
    }
  }

  const lastBatch = state.batches[state.batches.length - 1];
  const nextExpiryMs = Math.max(16, durationMs - (now - lastBatch.birth) + 24);
  return { content: nodes, nextExpiryMs };
}

function useAutoUnwrapTimer(nextExpiryMs: number | null, active: boolean) {
  const [tick, setTick] = useState(0);
  useEffect(() => {
    if (!active || nextExpiryMs === null) return;
    const timer = window.setTimeout(() => setTick((n) => n + 1), nextExpiryMs);
    return () => window.clearTimeout(timer);
  }, [active, nextExpiryMs, tick]);
}

function AnimatedTextRun({ text }: { text: string }) {
  const { active, reducedMotion, preSettledPassRef } = useContext(StreamingBlurContext);
  const stateRef = useRef<RunBatchState>({ prevText: "", settledEnd: 0, batches: [] });
  const durationMs = reducedMotion
    ? STREAM_REVEAL_DEFAULTS.reducedMotionDurationMs
    : STREAM_REVEAL_DEFAULTS.blurInDurationMs;
  const unitClass = reducedMotion ? "stream-blur-unit-reduced" : "stream-blur-unit";

  const { content, nextExpiryMs } = active
    ? renderBatchedText(text, stateRef.current, durationMs, unitClass, preSettledPassRef.current)
    : { content: text, nextExpiryMs: null };

  useAutoUnwrapTimer(nextExpiryMs, active);

  if (!active) {
    stateRef.current.prevText = text;
    stateRef.current.settledEnd = text.length;
    stateRef.current.batches = [];
    return <>{text}</>;
  }

  return <>{content}</>;
}

/**
 * Wrap direct string children of a prose element so newly revealed units
 * Blur-in with stable React keys while non-text children keep their exact
 * React identity (never remounted when Blur-in settles).
 */
export function AnimatedInlineChildren({ children }: { children: ReactNode }) {
  const { active } = useContext(StreamingBlurContext);
  if (!active) return <>{children}</>;
  if (typeof children === "string") {
    return <AnimatedTextRun text={children} />;
  }
  if (!Array.isArray(children)) {
    return <>{children}</>;
  }

  return (
    <>
      {children.map((child, index) => (
        typeof child === "string"
          ? <AnimatedTextRun key={`txt-${index}`} text={child} />
          : child
      ))}
    </>
  );
}

/**
 * Plain-text / code streaming reveal component.
 * Always animates by letter and unwraps back to plain text once settled.
 */
export function StreamingPlainText({
  text,
  streaming,
  enabled,
  paced = false,
  unit = "letter",
}: {
  text: string;
  streaming: boolean;
  enabled: boolean;
  paced?: boolean;
  unit?: StreamRevealUnit;
}) {
  const reducedMotion = useReducedMotion() === true;
  const blurEnabled = enabled && !MotionGlobalConfig.skipAnimations;

  const buffer = useStreamingBuffer(text, streaming, {
    unit,
    enabled: blurEnabled && paced,
  });

  const displayText = paced ? buffer.text : text;
  const streamActive = paced ? buffer.active : streaming;

  const [settling, setSettling] = useState(false);
  if (streamActive && !settling && blurEnabled) {
    setSettling(true);
  }

  const stateRef = useRef<RunBatchState>({ prevText: "", settledEnd: 0, batches: [] });
  const preSettledRef = useRef(
    !streamActive || displayText.length > STREAM_REVEAL_DEFAULTS.initialBlurMaxChars,
  );

  useEffect(() => {
    preSettledRef.current = false;
  });

  useEffect(() => {
    if (!blurEnabled || streamActive || !settling) return;
    const waitMs = (reducedMotion
      ? STREAM_REVEAL_DEFAULTS.reducedMotionDurationMs
      : STREAM_REVEAL_DEFAULTS.blurInDurationMs) + 40;
    const timer = window.setTimeout(() => setSettling(false), waitMs);
    return () => window.clearTimeout(timer);
  }, [blurEnabled, displayText, reducedMotion, settling, streamActive]);

  const active = blurEnabled && (streamActive || settling);
  const durationMs = reducedMotion
    ? STREAM_REVEAL_DEFAULTS.reducedMotionDurationMs
    : STREAM_REVEAL_DEFAULTS.blurInDurationMs;
  const unitClass = reducedMotion ? "stream-blur-unit-reduced" : "stream-blur-unit";

  const { content, nextExpiryMs } = active
    ? renderBatchedText(displayText, stateRef.current, durationMs, unitClass, preSettledRef.current)
    : { content: displayText, nextExpiryMs: null };

  useAutoUnwrapTimer(nextExpiryMs, active);

  if (!active) {
    stateRef.current.prevText = displayText;
    stateRef.current.settledEnd = displayText.length;
    stateRef.current.batches = [];
    return <>{displayText}</>;
  }

  return <>{content}</>;
}
