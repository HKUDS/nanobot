import { flushSync } from "react-dom";

import "./session-transition.css";

const ENTER_ANIMATIONS = {
  session: ["session-thread-in", "session-overview-in"],
  "session-hero": ["session-thread-in", "session-overview-in"],
  "enter-settings": ["zen-settings-bloom"],
  "exit-settings": ["zen-stage-surface"],
  "switch-view": ["zen-view-in"],
  "promote-subagent": ["subagent-handoff-in"],
} as const;

export type ShellTransitionKind = keyof typeof ENTER_ANIMATIONS;

let active: ViewTransition | null = null;
let pending: (() => void) | null = null;
const settledListeners = new Set<() => void>();
let settledFrame = 0;

export function isShellViewTransitionActive(): boolean {
  if (active !== null) return true;
  if (typeof document === "undefined") return false;
  const root = document.documentElement;
  return root.hasAttribute("data-session-transition") || root.hasAttribute("data-shell-transition");
}

function flushSettledListeners(): void {
  settledFrame = 0;
  if (isShellViewTransitionActive()) return;
  const listeners = Array.from(settledListeners);
  settledListeners.clear();
  for (const listener of listeners) listener();
}

function notifyTransitionSettled(): void {
  if (!settledListeners.size || settledFrame || isShellViewTransitionActive()) return;
  if (typeof requestAnimationFrame === "function") {
    settledFrame = requestAnimationFrame(flushSettledListeners);
  } else {
    flushSettledListeners();
  }
}

export function onShellViewTransitionSettled(listener: () => void): () => void {
  settledListeners.add(listener);
  if (!isShellViewTransitionActive()) notifyTransitionSettled();
  return () => {
    settledListeners.delete(listener);
    if (!settledListeners.size && settledFrame && typeof cancelAnimationFrame === "function") {
      cancelAnimationFrame(settledFrame);
      settledFrame = 0;
    }
  };
}

function isSessionKind(kind: ShellTransitionKind): boolean {
  return kind === "session" || kind === "session-hero";
}

function hasHeroInDom(): boolean {
  return Boolean(
    document.querySelector('[data-testid="mission-control-glass-panel"], .thread-composer-stack.is-hero'),
  );
}

function clearTransitionMarkers(root: HTMLElement): void {
  delete root.dataset.sessionTransition;
  delete root.dataset.sessionHero;
  delete root.dataset.shellTransition;
  delete root.dataset.transitionPhase;
}

function runningInDomTransitions(kind: ShellTransitionKind): Animation[] {
  const selector = isSessionKind(kind)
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
  notifyTransitionSettled();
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
    notifyTransitionSettled();
    return;
  }

  const effectiveKind: ShellTransitionKind = kind === "session" && hasHeroInDom()
    ? "session-hero"
    : kind;

  clearTransitionMarkers(root);
  if (effectiveKind === "session-hero") {
    root.dataset.sessionTransition = "";
    root.dataset.sessionHero = "";
  } else if (effectiveKind === "session") {
    root.dataset.sessionTransition = "";
  } else {
    root.dataset.shellTransition = effectiveKind;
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
    const animations = runningInDomTransitions(effectiveKind);
    if (animations.length) await Promise.allSettled(animations.map(animation => animation.finished));
    if (active !== transition) return;
    active = null;
    clearTransitionMarkers(root);
    notifyTransitionSettled();
  };
  void transition.finished.then(release, release);
}
