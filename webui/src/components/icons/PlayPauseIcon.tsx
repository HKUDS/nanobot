import { motion } from "motion/react";

import { useMotionAllowed } from "@/components/ui/motion-primitives";
import { cn } from "@/lib/utils";
import "./PlayPauseIcon.css";

// Two 4-vertex polygons with identical topology so the Play triangle morphs
// seamlessly into the two Pause bars (and back) with rounded corners.
const LEFT_PLAY = "M 4.6 3.1 L 8.9 5.56 L 8.9 10.44 L 4.6 12.9 Z";
const RIGHT_PLAY = "M 8.75 5.47 L 12.9 8.0 L 12.9 8.0 L 8.75 10.53 Z";

const LEFT_PAUSE = "M 4.5 3.4 L 6.75 3.4 L 6.75 12.6 L 4.5 12.6 Z";
const RIGHT_PAUSE = "M 9.25 3.4 L 11.5 3.4 L 11.5 12.6 L 9.25 12.6 Z";

const MORPH_TRANSITION = {
  duration: 0.24,
  ease: [0.22, 1, 0.36, 1] as const,
};

export function PlayPauseIcon({
  playing,
  className,
}: {
  playing: boolean;
  className?: string;
}) {
  const motionAllowed = useMotionAllowed();
  const leftPath = playing ? LEFT_PAUSE : LEFT_PLAY;
  const rightPath = playing ? RIGHT_PAUSE : RIGHT_PLAY;

  return (
    <svg
      xmlns="http://www.w3.org/2000/svg"
      viewBox="0 0 16 16"
      fill="currentColor"
      stroke="currentColor"
      strokeWidth={1.15}
      strokeLinejoin="round"
      aria-hidden="true"
      data-icon="play-pause"
      data-state={playing ? "pause" : "play"}
      className={cn("play-pause-icon h-3.5 w-3.5", className)}
    >
      <g className="play-pause-group">
        {motionAllowed ? (
          <>
            <motion.path
              initial={false}
              animate={{ d: leftPath }}
              transition={MORPH_TRANSITION}
            />
            <motion.path
              initial={false}
              animate={{ d: rightPath }}
              transition={MORPH_TRANSITION}
            />
          </>
        ) : (
          <>
            <path d={leftPath} />
            <path d={rightPath} />
          </>
        )}
      </g>
    </svg>
  );
}
