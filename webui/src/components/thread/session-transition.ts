import { flushSync } from "react-dom";

import "./session-transition.css";

const ENTER_ANIMATIONS = {
  session: ["session-thread-in", "session-overview-in"],
  "enter-settings": ["zen-settings-bloom"],
  "exit-settings": ["zen-stage-surface"],
  "switch-view": ["zen-view-in"],
  "promote-subagent": ["subagent-handoff-in"],
} as const;

export type ShellTransitionKind = keyof typeof ENTER_ANIMATIONS;

let active: ViewTransition | null = null;
let pending: (() => void) | null = null;

function clearTransitionMarkers(root: HTMLElement): void {
  delete root.dataset.sessionTransition;
  delete root.dataset.shellTransition;
  delete root.dataset.transitionPhase;
}

function runningInDomTransitions(kind: ShellTransitionKind): Animation[] {
  // WebKit can crash sorting animations across the document. Query only the entering surfaces.
  const selector = kind === "session"
    ? '.thread-message-viewport, .thread-empty-region, [data-testid="mission-control-glass-panel"]'
    : "[data-workspace-stage]";
  const names: readonly string[] = ENTER_ANIMATIONS[kind];
  return [...document.querySelectorAll(selector)]
    .flatMap(element => element.getAnimations?.() ?? [])
    .filter(animation => "animationName" in animation
      && typeof animation.animationName === "string"
      && names.includes(animation.animationName)
      && animation.playState !== "finished");
}

export function finishSessionTransition(): void {
  const update = pending;
  pending = null;
  active?.skipTransition();
  active = null;
  clearTransitionMarkers(document.documentElement);
  if (update) flushSync(update);
}

export function transitionSession(
  update: () => void,
  animate = true,
  kind: ShellTransitionKind = "session",
): void {
  pending = update;
  active?.skipTransition();
  const root = document.documentElement;
  if (!animate || !document.startViewTransition
    || window.matchMedia("(prefers-reduced-motion: reduce)").matches
    || root.hasAttribute("data-theme-snapshot")) {
    active = null;
    pending = null;
    clearTransitionMarkers(root);
    update();
    return;
  }

  clearTransitionMarkers(root);
  if (kind === "session") {
    root.dataset.sessionTransition = "";
  } else {
    root.dataset.shellTransition = kind;
  }
  const transition = document.startViewTransition(() => {
    if (pending !== update) return;
    pending = null;
    flushSync(update);
    root.dataset.transitionPhase = "enter";
  });
  active = transition;
  // Skipped captures still run their update; only the latest navigation may commit.
  void transition.ready.catch(() => {});
  const release = async () => {
    if (active !== transition) return;
    const animations = runningInDomTransitions(kind);
    if (animations.length) await Promise.allSettled(animations.map(animation => animation.finished));
    if (active !== transition) return;
    active = null;
    clearTransitionMarkers(root);
  };
  void transition.finished.then(release, release);
}
