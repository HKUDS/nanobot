/**
 * Stable-key CSS Blur-in reveal components for streamed prose and code.
 *
 * Key invariants:
 * - Each animating unit keeps a true React `key` equal to its start offset so
 *   unwrapping earlier settled units into plain text NEVER shifts, remounts, or
 *   restarts any sibling animation.
 * - Blur-in runs natively on the browser compositor via CSS `@keyframes`
 *   (400 ms opacity ease-out, blur clears by 60% and drops `filter: none`),
 *   eliminating per-frame JS style writes and timestamp mismatches.
 * - Once settled, every unit unwraps back to plain text (zero lingering spans).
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
  /** True only during the initial mount pass of a long pre-existing stream. */
  preSettledPassRef: MutableRefObject<boolean>;
}

const INACTIVE_PRE_SETTLED_REF: MutableRefObject<boolean> = { current: false };

export const StreamingBlurContext = createContext<StreamingBlurContextValue>({
  active: false,
  unit: "letter",
  reducedMotion: false,
  preSettledPassRef: INACTIVE_PRE_SETTLED_REF,
});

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

  const getBirth = (offset: number): number => {
    const existing = birthTimes.get(offset);
    if (existing !== undefined) return existing;
    const birth = markPreSettled ? now - durationMs - 1 : now;
    birthTimes.set(offset, birth);
    return birth;
  };

  if (unit === "letter") {
    const graphemes = splitRevealUnits(text, "letter");
    const nodes: ReactNode[] = [];
    let settledRun = "";
    const flushSettled = () => {
      if (settledRun) {
        nodes.push(settledRun);
        settledRun = "";
      }
    };

    let i = 0;
    while (i < graphemes.length) {
      const g = graphemes[i];
      const isSpace = /^\s+$/.test(g.text);
      const isCjk = isCjkSegment(g.text);

      if (isSpace || isCjk) {
        const birth = getBirth(g.start);
        if (isSpace || now - birth >= durationMs) {
          settledRun += g.text;
        } else {
          flushSettled();
          nodes.push(
            <span key={g.start} data-stream-blur-unit={g.start} className={unitClass}>
              {g.text}
            </span>,
          );
        }
        i += 1;
        continue;
      }

      // Group non-CJK word so animating letters stay on one line without mid-word wrap.
      const wordStartIdx = i;
      while (
        i < graphemes.length
        && !/^\s+$/.test(graphemes[i].text)
        && !isCjkSegment(graphemes[i].text)
      ) {
        i += 1;
      }

      let anyAnimating = false;
      const parts: Array<{ start: number; text: string; settled: boolean }> = [];
      for (let j = wordStartIdx; j < i; j += 1) {
        const item = graphemes[j];
        const birth = getBirth(item.start);
        const settled = now - birth >= durationMs;
        if (!settled) anyAnimating = true;
        parts.push({ start: item.start, text: item.text, settled });
      }

      if (!anyAnimating) {
        settledRun += parts.map((p) => p.text).join("");
      } else if (parts.length === 1) {
        flushSettled();
        nodes.push(
          <span key={parts[0].start} data-stream-blur-unit={parts[0].start} className={unitClass}>
            {parts[0].text}
          </span>,
        );
      } else {
        flushSettled();
        const wordChildren: ReactNode[] = [];
        let wordSettled = "";
        const flushWordSettled = () => {
          if (wordSettled) {
            wordChildren.push(wordSettled);
            wordSettled = "";
          }
        };
        for (const part of parts) {
          if (part.settled) {
            wordSettled += part.text;
          } else {
            flushWordSettled();
            wordChildren.push(
              <span key={part.start} data-stream-blur-unit={part.start} className={unitClass}>
                {part.text}
              </span>,
            );
          }
        }
        flushWordSettled();
        nodes.push(
          <span key={`w:${parts[0].start}`} className="whitespace-nowrap">
            {wordChildren}
          </span>,
        );
      }
    }

    flushSettled();
    return nodes.length === 1 && typeof nodes[0] === "string" ? nodes[0] : nodes;
  }

  const units = splitRevealUnits(text, unit);
  const nodes: ReactNode[] = [];
  let settledRun = "";
  const flushSettled = () => {
    if (settledRun) {
      nodes.push(settledRun);
      settledRun = "";
    }
  };

  for (const item of units) {
    const birth = getBirth(item.start);
    if (/^\s+$/.test(item.text) || now - birth >= durationMs) {
      settledRun += item.text;
    } else {
      flushSettled();
      nodes.push(
        <span key={item.start} data-stream-blur-unit={item.start} className={unitClass}>
          {item.text}
        </span>,
      );
    }
  }
  flushSettled();
  return nodes.length === 1 && typeof nodes[0] === "string" ? nodes[0] : nodes;
}

function AnimatedTextRun({ text }: { text: string }) {
  const { active, unit, reducedMotion, preSettledPassRef } = useContext(StreamingBlurContext);
  const birthTimesRef = useRef<Map<number, number>>(new Map());

  if (!active) {
    return <>{text}</>;
  }

  return (
    <>
      {buildAnimatedUnits(
        text,
        unit,
        reducedMotion,
        birthTimesRef.current,
        preSettledPassRef.current,
      )}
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
      {Children.map(children, (child, index) => {
        if (typeof child === "string") {
          return <AnimatedTextRun key={`txt-${index}`} text={child} />;
        }
        return child;
      })}
    </>
  );
}

/**
 * Plain-text / code streaming reveal component.
 * Always animates by letter (never by phrase, so numbers, code, and URLs never
 * break awkwardly) and unwraps back to plain text once settled.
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
  /** Set true when the caller is not already paced by an enclosing Markdown buffer. */
  paced?: boolean;
}) {
  const reducedMotion = useReducedMotion() === true;
  const skipAnimations = Boolean(MotionGlobalConfig.skipAnimations);
  const blurEnabled = enabled && !skipAnimations;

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
    !streamActive || displayText.length > STREAM_REVEAL_DEFAULTS.initialAnimateMaxChars,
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
      {buildAnimatedUnits(
        displayText,
        "letter",
        reducedMotion,
        birthTimesRef.current,
        preSettledRef.current,
      )}
    </>
  );
}
