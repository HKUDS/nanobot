import type { Transition } from "motion/react";

export const MOTION_SPRINGS = {
  snappy: { type: "spring", stiffness: 520, damping: 34, mass: 0.7 } as const,
  smooth: { type: "spring", stiffness: 380, damping: 32, mass: 0.85 } as const,
  gentle: { type: "spring", stiffness: 280, damping: 28, mass: 1 } as const,
  bouncy: { type: "spring", stiffness: 460, damping: 22, mass: 0.75 } as const,
} satisfies Record<string, Transition>;

export const MOTION_EASE = [0.22, 1, 0.36, 1] as const;

export const BLUR_MORPH_TRANSITION: Transition = {
  duration: 0.16,
  ease: MOTION_EASE,
};

export const SHAKE_KEYFRAMES = [0, -6, 6, -4, 4, -2, 0] as const;

export const SHAKE_TRANSITION: Transition = {
  duration: 0.34,
  ease: "easeInOut",
};
