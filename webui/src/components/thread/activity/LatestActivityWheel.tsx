import { useLayoutEffect, useState, type ReactElement } from "react";
import { m } from "motion/react";

import { useMediaQuery } from "@/hooks/useMediaQuery";

export const ACTIVITY_WHEEL_ROLL_DURATION_S = 0.26;
export const ACTIVITY_WHEEL_MIN_DWELL_MS = 380;
const rowClass = "flex h-6 min-w-0 items-center [&>*]:w-full";

interface WheelFrame {
  row: ReactElement;
  previous?: ReactElement;
  nextAt: number;
}

export function LatestActivityWheel({ row, visible }: { row: ReactElement; visible: boolean }) {
  const reducedMotion = useMediaQuery("(prefers-reduced-motion: reduce)");
  const canRoll = visible && !reducedMotion;
  const [frame, setFrame] = useState<WheelFrame>({ row, nextAt: 0 });
  const outgoing = canRoll ? frame.previous : undefined;

  useLayoutEffect(() => {
    if (!visible || row.key === frame.row.key) {
      const nextAt = visible ? frame.nextAt : 0;
      if (row !== frame.row || outgoing !== frame.previous || nextAt !== frame.nextAt) {
        setFrame({ row, previous: outgoing, nextAt });
      }
      return;
    }

    if (!canRoll && frame.previous) {
      setFrame({ ...frame, previous: undefined });
      return;
    }

    const advance = () => setFrame({
      row,
      previous: canRoll ? frame.row : undefined,
      nextAt: performance.now() + ACTIVITY_WHEEL_MIN_DWELL_MS,
    });
    // A burst replaces the pending row, not the displayed row's deadline.
    const remaining = frame.nextAt - performance.now();
    if (remaining <= 0) return advance();
    const timer = window.setTimeout(advance, Math.ceil(remaining));
    return () => window.clearTimeout(timer);
  }, [canRoll, frame, outgoing, row, visible]);

  return (
    <div
      aria-hidden
      {...{ inert: "" }}
      data-testid="latest-activity-wheel"
      className="relative h-6 min-w-0 overflow-hidden pe-1 [mask-image:linear-gradient(transparent,black_10%,black_90%,transparent)] [&_[data-activity-marker]]:self-center"
    >
      {canRoll ? <m.div
        key={frame.row.key}
        initial={outgoing ? { y: "100%" } : false}
        animate={{ y: 0 }}
        transition={{ duration: outgoing ? ACTIVITY_WHEEL_ROLL_DURATION_S : 0, ease: [0.22, 0.7, 0.26, 1] }}
        onAnimationComplete={() => {
          if (outgoing) {
            setFrame((current) =>
              current.row.key === frame.row.key && current.previous === outgoing
                ? { ...current, previous: undefined }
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
