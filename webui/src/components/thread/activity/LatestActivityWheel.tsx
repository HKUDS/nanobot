import { useEffect, useLayoutEffect, useRef, useState, type ReactElement } from "react";
import { m } from "motion/react";

import { useMediaQuery } from "@/hooks/useMediaQuery";

export const ACTIVITY_WHEEL_ROLL_DURATION_S = 0.26;
export const ACTIVITY_WHEEL_MIN_DWELL_MS = 380;
const rowClass = "flex h-6 min-w-0 items-center [&>*]:w-full";

interface WheelFrame {
  key: ReactElement["key"];
  row: ReactElement;
  previous?: ReactElement;
  duration?: number;
}

interface WheelState {
  shown: ReactElement;
  lastTransitionAt: number;
  pending: ReactElement | null;
  timer: number | null;
}

export function LatestActivityWheel({ row, visible }: { row: ReactElement; visible: boolean }) {
  const reducedMotion = useMediaQuery("(prefers-reduced-motion: reduce)");
  const canRoll = visible && !reducedMotion;
  const canRollRef = useRef(canRoll);
  canRollRef.current = canRoll;

  const stateRef = useRef<WheelState>({
    shown: row,
    lastTransitionAt: -Infinity,
    pending: null,
    timer: null,
  });
  const [frame, setFrame] = useState<WheelFrame>({ key: row.key, row });

  useEffect(() => {
    const state = stateRef.current;
    return () => {
      if (state.timer !== null) {
        window.clearTimeout(state.timer);
        state.timer = null;
      }
    };
  }, []);

  useLayoutEffect(() => {
    const state = stateRef.current;
    const clearPending = () => {
      if (state.timer !== null) {
        window.clearTimeout(state.timer);
        state.timer = null;
      }
      state.pending = null;
    };

    if (!visible) {
      clearPending();
      state.shown = row;
      state.lastTransitionAt = -Infinity;
      setFrame((current) =>
        current.key === row.key && current.row === row && !current.previous
          ? current
          : { key: row.key, row },
      );
      return;
    }

    if (state.shown.key === row.key) {
      clearPending();
      state.shown = row;
      setFrame((current) => {
        const keepPrevious = canRoll ? current.previous : undefined;
        if (current.key === row.key && current.row === row && current.previous === keepPrevious) {
          return current;
        }
        return keepPrevious
          ? { key: row.key, row, previous: keepPrevious, duration: current.duration }
          : { key: row.key, row };
      });
      return;
    }

    const now = performance.now();
    const elapsed = now - state.lastTransitionAt;
    if (elapsed >= ACTIVITY_WHEEL_MIN_DWELL_MS) {
      clearPending();
      const previous = state.shown;
      state.shown = row;
      state.lastTransitionAt = now;
      setFrame(
        canRoll
          ? { key: row.key, row, previous, duration: ACTIVITY_WHEEL_ROLL_DURATION_S }
          : { key: row.key, row },
      );
      return;
    }

    if (!canRoll) {
      setFrame((current) => (current.previous ? { key: current.key, row: current.row } : current));
    }
    state.pending = row;
    if (state.timer === null) {
      state.timer = window.setTimeout(() => {
        state.timer = null;
        const next = state.pending;
        state.pending = null;
        if (!next || next.key === state.shown.key) return;
        const previous = state.shown;
        state.shown = next;
        state.lastTransitionAt = performance.now();
        setFrame(
          canRollRef.current
            ? { key: next.key, row: next, previous, duration: ACTIVITY_WHEEL_ROLL_DURATION_S }
            : { key: next.key, row: next },
        );
      }, Math.max(0, ACTIVITY_WHEEL_MIN_DWELL_MS - elapsed));
    }
  }, [canRoll, row, visible]);

  const outgoing = canRoll ? frame.previous : undefined;
  return (
    <div
      aria-hidden
      {...{ inert: "" }}
      data-testid="latest-activity-wheel"
      className="relative h-6 min-w-0 overflow-hidden pe-1 [mask-image:linear-gradient(transparent,black_10%,black_90%,transparent)] [&_[data-activity-marker]]:self-center"
    >
      {canRoll ? <m.div
        key={frame.key}
        initial={outgoing ? { y: "100%" } : false}
        animate={{ y: 0 }}
        transition={{ duration: outgoing ? frame.duration : 0, ease: [0.22, 0.7, 0.26, 1] }}
        onAnimationComplete={() => {
          if (outgoing) {
            setFrame((current) =>
              current.key === frame.key && current.previous === frame.previous
                ? { key: current.key, row: current.row }
                : current,
            );
          }
        }}
      >
        {outgoing ? <div className={`absolute inset-x-0 bottom-full ${rowClass}`}>{outgoing}</div> : null}
        <div className={rowClass}>{frame.row}</div>
      </m.div> : <div className={rowClass}>{frame.row}</div>}
    </div>
  );
}
