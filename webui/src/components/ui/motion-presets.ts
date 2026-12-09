import type { Transition } from "motion/react";

/** Shared spring physics tokens for consistent tactile motion across the WebUI. */
export const MOTION_SPRINGS = {
  /** Tactile micro-interactions: buttons, checkboxes, icon swaps, focus rings. */
  snappy: { type: "spring", stiffness: 520, damping: 34, mass: 0.7 } as const,
  /** Surface indicators and small panels: tabs, pills, popovers, badges, layout reflow. */
  smooth: { type: "spring", stiffness: 380, damping: 32, mass: 0.85 } as const,
  /** Larger disclosures, drawers, progress rings, and chart bars. */
  gentle: { type: "spring", stiffness: 280, damping: 28, mass: 1 } as const,
  /** Playful confirmation moments: completion checkmarks, celebratory badges. */
  bouncy: { type: "spring", stiffness: 460, damping: 22, mass: 0.75 } as const,
} satisfies Record<string, Transition>;

/** Standard deceleration curve shared with CSS transitions. */
export const MOTION_EASE = [0.22, 1, 0.36, 1] as const;

/** Quick blur-morph timing for crisp text, label, and icon state swaps. */
export const BLUR_MORPH_TRANSITION: Transition = {
  duration: 0.16,
  ease: MOTION_EASE,
};

/** Compact directional slide transition for view/tab/month transitions. */
export const SLIDE_SWAP_TRANSITION: Transition = {
  duration: 0.2,
  ease: MOTION_EASE,
};

/** Horizontal spring-like shake keyframes for invalid input or blocked action feedback. */
export const SHAKE_KEYFRAMES = [0, -6, 6, -4, 4, -2, 0] as const;

export const SHAKE_TRANSITION: Transition = {
  duration: 0.34,
  ease: "easeInOut",
};
