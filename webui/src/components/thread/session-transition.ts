import { flushSync } from "react-dom";

import "./session-transition.css";

const ENTER_ANIMATIONS = {
  session: ["session-thread-in", "session-overview-in"],
  "enter-settings": ["zen-settings-bloom"],
  "exit-settings": ["zen-stage-surface"],
  "switch-view": ["zen-view-in"],
  "promote-subagent": ["subagent-handoff-in"],
} as const;

export type ShellTransitionKind = keyof typeof ENTER_ANIMATIONS | "session-hero";

export function isSessionTransitionActive(): boolean {
  return document.documentElement.hasAttribute("data-session-transition");
}

let active: ViewTransition | null = null;
let pending: (() => void) | null = null;

function clearTransitionMarkers(root: HTMLElement): void {
  delete root.dataset.sessionTransition;
  delete root.dataset.sessionHero;
  delete root.dataset.shellTransition;
  delete root.dataset.transitionPhase;
}

function runningInDomTransitions(kind: keyof typeof ENTER_ANIMATIONS): Animation[] {
  const selector = kind === "session"
    ? '.thread-message-viewport, .thread-empty-region, [data-testid="mission-control-glass-panel"]'
    : "[data-workspace-stage]";
  const names: readonly string[] = ENTER_ANIMATIONS[kind];
  // WebKit can crash sorting animations for a document-wide getAnimations() call.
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
  if (kind === "session" || kind === "session-hero") {
    root.dataset.sessionTransition = "";
    if (kind === "session-hero") root.dataset.sessionHero = "";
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
  void transition.ready.catch(() => {});
  const release = async () => {
    if (active !== transition) return;
    const animations = runningInDomTransitions(kind === "session-hero" ? "session" : kind);
    if (animations.length) await Promise.allSettled(animations.map(animation => animation.finished));
    if (active !== transition) return;
    active = null;
    clearTransitionMarkers(root);
  };
  void transition.finished.then(release, release);
}
