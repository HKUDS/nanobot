/**
 * Stable-key opacity-only reveal components for streamed prose and code.
 * Each append shares one birth time and one span keyed by its start offset,
 * staying optically sharp without blur and disabling batch animations under
 * prefers-reduced-motion. Completed runs release their spans while later
 * paragraphs keep streaming.
 * Adapted from the streamed text presentation design by kubai087
 * (https://github.com/kubai087).
 */

import { createContext, useContext, useEffect, useMemo, useRef, useState, type MutableRefObject, type ReactNode } from "react";
import { MotionGlobalConfig } from "motion/react";

import { useMediaQuery } from "@/hooks/useMediaQuery";
import { useStreamingBuffer } from "@/hooks/useStreamingBuffer";
import { STREAM_REVEAL_DEFAULTS, type StreamRevealUnit } from "@/lib/streaming-reveal";

interface StreamingBlurContextValue {
  active: boolean;
  reducedMotion: boolean;
  preSettledPassRef: MutableRefObject<boolean>;
}

export const StreamingBlurContext = createContext<StreamingBlurContextValue>({
  active: false,
  reducedMotion: false,
  preSettledPassRef: { current: false },
});

function revealDuration(reduced: boolean) {
  return reduced ? STREAM_REVEAL_DEFAULTS.reducedMotionDurationMs : STREAM_REVEAL_DEFAULTS.blurInDurationMs;
}

export function useStreamingBlur(text: string, streaming: boolean, enabled: boolean): StreamingBlurContextValue {
  const reducedMotion = useMediaQuery("(prefers-reduced-motion: reduce)");
  const effectiveEnabled = enabled && !reducedMotion;
  const [settling, setSettling] = useState(false);
  if (streaming && effectiveEnabled && !settling) setSettling(true);
  const active = effectiveEnabled && (streaming || settling);
  const preSettledPassRef = useRef(!streaming || text.length > STREAM_REVEAL_DEFAULTS.initialBlurMaxChars);
  useEffect(() => { preSettledPassRef.current = false; });
  useEffect(() => {
    if (!effectiveEnabled) {
      if (settling) setSettling(false);
      return;
    }
    if (!active || streaming) return;
    const timer = window.setTimeout(() => setSettling(false), revealDuration(reducedMotion) + 40);
    return () => window.clearTimeout(timer);
  }, [active, effectiveEnabled, settling, streaming, text, reducedMotion]);
  return useMemo(() => ({ active, reducedMotion, preSettledPassRef }), [active, reducedMotion]);
}

interface Run {
  text: string;
  batches: { start: number; birth: number }[];
}

function useBatchedText(text: string, { active, reducedMotion, preSettledPassRef }: StreamingBlurContextValue) {
  const run = useRef<Run>({ text: "", batches: [] }).current;
  const { batches, text: previous } = run;
  const duration = revealDuration(reducedMotion);
  const shouldBatch = active && !reducedMotion && duration > 0 && Boolean(text);
  const now = shouldBatch ? performance.now() : 0;
  if (!shouldBatch) batches.length = 0;
  else if (text !== previous) {
    if (!text.startsWith(previous)) batches.length = 0;
    else if ((previous || !preSettledPassRef.current) && (batches.length || /\S/.test(text.slice(previous.length)))) {
      batches.push({ start: previous.length, birth: now });
    }
  }
  run.text = text;
  while (batches.length && now - batches[0].birth >= duration) batches.shift();

  const last = batches.at(-1);
  const expiry = last ? Math.max(16, duration - (now - last.birth) + 24) : null;
  const [tick, setTick] = useState(0);
  useEffect(() => {
    if (expiry === null) return;
    const timer = window.setTimeout(() => setTick(n => n + 1), expiry);
    return () => window.clearTimeout(timer);
  }, [expiry, tick]);

  if (!last) return <>{text}</>;
  // The prefix before the first live batch is settled. Each batch ends at the
  // next start, so neither an explicit settled offset nor end offsets can drift.
  const nodes: ReactNode[] = [];
  if (batches[0].start) nodes.push(text.slice(0, batches[0].start));
  for (let i = 0; i < batches.length; i++) {
    const { start } = batches[i];
    const slice = text.slice(start, batches[i + 1]?.start);
    nodes.push(/\S/.test(slice)
      ? <span key={start} data-stream-blur-unit={start} className="stream-blur-unit">{slice}</span> : slice);
  }
  return <>{nodes}</>;
}

function AnimatedTextRun({ text }: { text: string }) {
  return useBatchedText(text, useContext(StreamingBlurContext));
}

export function AnimatedInlineChildren({ children }: { children: ReactNode }) {
  const { active } = useContext(StreamingBlurContext);
  if (!active) return <>{children}</>;
  if (typeof children === "string") return <AnimatedTextRun text={children} />;
  if (!Array.isArray(children)) return <>{children}</>;
  return <>{children.map((child, index) => typeof child === "string"
    ? <AnimatedTextRun key={`txt-${index}`} text={child} /> : child)}</>;
}

export function StreamingPlainText({ text, streaming, paced = false, unit = "letter" }: {
  text: string;
  streaming: boolean;
  paced?: boolean;
  unit?: StreamRevealUnit;
}) {
  const enabled = !MotionGlobalConfig.skipAnimations;
  const buffer = useStreamingBuffer(text, streaming, { unit, enabled: enabled && paced });
  const display = paced ? buffer.text : text;
  const blur = useStreamingBlur(display, paced ? buffer.active : streaming, enabled);
  return useBatchedText(display, blur);
}
