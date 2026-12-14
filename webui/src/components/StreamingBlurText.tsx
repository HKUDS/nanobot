/**
 * Stable-key CSS Blur-in reveal components for streamed prose and code.
 *
 * Each animating unit keeps a React `key` equal to its start offset so
 * unwrapping earlier settled units into plain text never shifts or restarts
 * sibling animations. Blur-in runs natively via CSS `@keyframes` and unwraps
 * back to plain text once settled.
 *
 * Adapted from the streamed text presentation design by kubai087
 * (https://github.com/kubai087).
 */

import {
  Children,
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
import {
  isCjkSegment,
  splitRevealUnits,
  STREAM_REVEAL_DEFAULTS,
  type StreamRevealUnit,
} from "@/lib/streaming-reveal";

export interface StreamingBlurContextValue {
  active: boolean;
  unit: StreamRevealUnit;
  reducedMotion: boolean;
  /** True only during the initial mount pass of a pre-existing stream. */
  preSettledPassRef: MutableRefObject<boolean>;
}

const INACTIVE_PRE_SETTLED_REF: MutableRefObject<boolean> = { current: false };

export const StreamingBlurContext = createContext<StreamingBlurContextValue>({
  active: false,
  unit: "letter",
  reducedMotion: false,
  preSettledPassRef: INACTIVE_PRE_SETTLED_REF,
});

function createNodeCollector() {
  const nodes: ReactNode[] = [];
  let settledRun = "";
  const flush = () => {
    if (settledRun) {
      nodes.push(settledRun);
      settledRun = "";
    }
  };
  return {
    pushText(value: string) {
      settledRun += value;
    },
    pushNode(node: ReactNode) {
      flush();
      nodes.push(node);
    },
    finish(): ReactNode {
      flush();
      return nodes.length === 1 && typeof nodes[0] === "string" ? nodes[0] : nodes;
    },
  };
}

function buildAnimatedUnits(
  text: string,
  unit: StreamRevealUnit,
  reducedMotion: boolean,
  birthTimes: Map<number, number>,
  markPreSettled: boolean,
): ReactNode {
  if (!text) return text;
  const now = performance.now();
  const durationMs = reducedMotion
    ? STREAM_REVEAL_DEFAULTS.reducedMotionDurationMs
    : STREAM_REVEAL_DEFAULTS.blurInDurationMs;
  const unitClass = reducedMotion ? "stream-blur-unit-reduced" : "stream-blur-unit";

  const isSettled = (offset: number): boolean => {
    let birth = birthTimes.get(offset);
    if (birth === undefined) {
      birth = markPreSettled ? now - durationMs - 1 : now;
      birthTimes.set(offset, birth);
    }
    return now - birth >= durationMs;
  };

  const renderSpan = (start: number, value: string) => (
    <span key={start} data-stream-blur-unit={start} className={unitClass}>
      {value}
    </span>
  );

  const out = createNodeCollector();

  if (unit !== "letter") {
    for (const item of splitRevealUnits(text, unit)) {
      if (/^\s+$/.test(item.text) || isSettled(item.start)) {
        out.pushText(item.text);
      } else {
        out.pushNode(renderSpan(item.start, item.text));
      }
    }
    return out.finish();
  }

  const graphemes = splitRevealUnits(text, "letter");
  for (let i = 0; i < graphemes.length;) {
    const g = graphemes[i];
    if (/^\s+$/.test(g.text) || isCjkSegment(g.text)) {
      if (/^\s+$/.test(g.text) || isSettled(g.start)) out.pushText(g.text);
      else out.pushNode(renderSpan(g.start, g.text));
      i += 1;
      continue;
    }

    // Keep animating Latin/numeric letters of the same word on one line.
    const wordStart = i;
    while (i < graphemes.length && !/^\s+$/.test(graphemes[i].text) && !isCjkSegment(graphemes[i].text)) {
      i += 1;
    }

    const parts = graphemes.slice(wordStart, i).map((item) => ({
      start: item.start,
      text: item.text,
      settled: isSettled(item.start),
    }));

    if (parts.every((part) => part.settled)) {
      out.pushText(parts.map((part) => part.text).join(""));
    } else if (parts.length === 1) {
      out.pushNode(renderSpan(parts[0].start, parts[0].text));
    } else {
      const wordOut = createNodeCollector();
      for (const part of parts) {
        if (part.settled) wordOut.pushText(part.text);
        else wordOut.pushNode(renderSpan(part.start, part.text));
      }
      out.pushNode(
        <span key={`w:${parts[0].start}`} className="whitespace-nowrap">
          {wordOut.finish()}
        </span>,
      );
    }
  }

  return out.finish();
}

function AnimatedTextRun({ text }: { text: string }) {
  const { active, unit, reducedMotion, preSettledPassRef } = useContext(StreamingBlurContext);
  const birthTimesRef = useRef<Map<number, number>>(new Map());
  if (!active) return <>{text}</>;
  return (
    <>
      {buildAnimatedUnits(text, unit, reducedMotion, birthTimesRef.current, preSettledPassRef.current)}
    </>
  );
}

/**
 * Wrap direct string children of a prose element so newly revealed units
 * Blur-in with stable React keys while non-text children pass through untouched.
 */
export function AnimatedInlineChildren({ children }: { children: ReactNode }) {
  const { active } = useContext(StreamingBlurContext);
  if (!active) return <>{children}</>;

  return (
    <>
      {Children.map(children, (child, index) => (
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
}: {
  text: string;
  streaming: boolean;
  enabled: boolean;
  paced?: boolean;
}) {
  const reducedMotion = useReducedMotion() === true;
  const blurEnabled = enabled && !MotionGlobalConfig.skipAnimations;

  const buffer = useStreamingBuffer(text, streaming, {
    unit: "letter",
    enabled: blurEnabled && paced,
  });

  const displayText = paced ? buffer.text : text;
  const streamActive = paced ? buffer.active : streaming;

  const [settling, setSettling] = useState(false);
  if (streamActive && !settling && blurEnabled) {
    setSettling(true);
  }

  const birthTimesRef = useRef<Map<number, number>>(new Map());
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

  if (!blurEnabled || (!streamActive && !settling)) {
    return <>{displayText}</>;
  }

  return (
    <>
      {buildAnimatedUnits(displayText, "letter", reducedMotion, birthTimesRef.current, preSettledRef.current)}
    </>
  );
}
