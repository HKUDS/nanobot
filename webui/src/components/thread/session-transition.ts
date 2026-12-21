import { useSyncExternalStore } from "react";
import { flushSync } from "react-dom";

import {
  deferWhileShellTransition,
  finishShellTransition,
  isSessionTransitionActive,
  isShellTransitionActive,
  runShellTransition,
  scheduleAfterShellTransition,
  subscribeShellTransition,
  type ShellTransitionKind,
  type ShellTransitionState,
} from "@/lib/shell-transition";

import "./session-transition.css";

export type { ShellTransitionKind, ShellTransitionState };
export {
  deferWhileShellTransition,
  isSessionTransitionActive,
  isShellTransitionActive,
  scheduleAfterShellTransition,
};

export function useShellTransitionActive(): boolean {
  return useSyncExternalStore(
    subscribeShellTransition,
    isShellTransitionActive,
    () => false,
  );
}

export function finishSessionTransition(): void {
  finishShellTransition(flushSync);
}

export function transitionSession(
  update: () => void,
  animate = true,
  kind: ShellTransitionKind = "session",
): void {
  runShellTransition(update, { animate, kind, commitSync: flushSync });
}
