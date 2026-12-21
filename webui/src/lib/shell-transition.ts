export const SHELL_ENTER_ANIMATIONS = {
  session: ["session-thread-in", "session-overview-in"],
  "session-hero": ["session-thread-in", "session-overview-in"],
  "enter-settings": ["zen-settings-bloom"],
  "exit-settings": ["zen-stage-surface"],
  "switch-view": ["zen-view-in"],
  "promote-subagent": ["subagent-handoff-in"],
} as const;

export type ShellTransitionKind = keyof typeof SHELL_ENTER_ANIMATIONS;

export type ShellTransitionState =
  | { readonly phase: "idle"; readonly kind: null }
  | {
      readonly phase: "capturing";
      readonly kind: ShellTransitionKind;
      readonly token: symbol;
      readonly transition: ViewTransition | null;
      readonly pendingUpdate: () => void;
    }
  | {
      readonly phase: "entering";
      readonly kind: ShellTransitionKind;
      readonly token: symbol;
      readonly transition: ViewTransition | null;
    };

export interface RunShellTransitionOptions {
  animate?: boolean;
  kind?: ShellTransitionKind;
  commitSync?: (fn: () => void) => void;
}

const IDLE_STATE: ShellTransitionState = { phase: "idle", kind: null };

let state: ShellTransitionState = IDLE_STATE;
const stateListeners = new Set<() => void>();
const immediateTasks = new Set<() => void>();
const staggeredTasks = new Set<() => void>();
let drainFrame = 0;

function isSessionTransitionKind(kind: ShellTransitionKind): boolean {
  return kind === "session" || kind === "session-hero";
}

function projectTransitionDataset(root: HTMLElement, next: ShellTransitionState): void {
  delete root.dataset.sessionTransition;
  delete root.dataset.sessionHero;
  delete root.dataset.shellTransition;
  delete root.dataset.transitionPhase;
  if (next.phase === "idle") return;
  if (next.kind === "session-hero") {
    root.dataset.sessionTransition = "";
    root.dataset.sessionHero = "";
  } else if (next.kind === "session") {
    root.dataset.sessionTransition = "";
  } else {
    root.dataset.shellTransition = next.kind;
  }
  if (next.phase === "entering") {
    root.dataset.transitionPhase = "enter";
  }
}

function notifyStateListeners(): void {
  for (const listener of Array.from(stateListeners)) {
    listener();
  }
}

function cancelScheduledDrain(): void {
  if (drainFrame && typeof cancelAnimationFrame === "function") {
    cancelAnimationFrame(drainFrame);
  }
  drainFrame = 0;
}

function flushIdleQueues(): void {
  drainFrame = 0;
  if (isShellTransitionActive()) return;
  if (immediateTasks.size > 0) {
    const batch = Array.from(immediateTasks);
    immediateTasks.clear();
    for (const task of batch) {
      if (isShellTransitionActive()) {
        immediateTasks.add(task);
        continue;
      }
      task();
    }
  }
  if (isShellTransitionActive()) return;
  const nextStaggered = staggeredTasks.values().next();
  if (!nextStaggered.done) {
    const task = nextStaggered.value;
    staggeredTasks.delete(task);
    task();
  }
  if (!isShellTransitionActive() && (immediateTasks.size > 0 || staggeredTasks.size > 0)) {
    scheduleIdleQueueDrain();
  }
}

function scheduleIdleQueueDrain(): void {
  if (isShellTransitionActive() || drainFrame) return;
  if (immediateTasks.size === 0 && staggeredTasks.size === 0) return;
  if (typeof requestAnimationFrame === "function") {
    drainFrame = requestAnimationFrame(flushIdleQueues);
  } else {
    flushIdleQueues();
  }
}

function runningInDomTransitions(kind: ShellTransitionKind): Animation[] {
  const selector = isSessionTransitionKind(kind)
    ? '.thread-message-viewport, .thread-empty-region, [data-testid="mission-control-glass-panel"]'
    : "[data-workspace-stage]";
  const names: readonly string[] = SHELL_ENTER_ANIMATIONS[kind];
  // WebKit can crash sorting animations for a document-wide getAnimations() call.
  return [...document.querySelectorAll(selector)]
    .flatMap((element) => element.getAnimations?.() ?? [])
    .filter(
      (animation) =>
        "animationName" in animation
        && typeof animation.animationName === "string"
        && names.includes(animation.animationName)
        && animation.playState !== "finished",
    );
}

function canStartNativeViewTransition(root: HTMLElement): boolean {
  return Boolean(
    typeof document.startViewTransition === "function"
    && !(typeof window !== "undefined" && typeof window.matchMedia === "function"
      && window.matchMedia("(prefers-reduced-motion: reduce)").matches)
    && !root.hasAttribute("data-theme-snapshot"),
  );
}

export function getShellTransitionState(): ShellTransitionState {
  return state;
}

export function isShellTransitionActive(): boolean {
  return state.phase !== "idle";
}

export function isSessionTransitionActive(): boolean {
  return state.phase !== "idle" && isSessionTransitionKind(state.kind);
}

export function subscribeShellTransition(listener: () => void): () => void {
  stateListeners.add(listener);
  return () => {
    stateListeners.delete(listener);
  };
}

export function scheduleAfterShellTransition(
  task: () => void,
  options?: { staggered?: boolean },
): () => void {
  const target = options?.staggered ? staggeredTasks : immediateTasks;
  target.add(task);
  if (!isShellTransitionActive()) scheduleIdleQueueDrain();
  return () => {
    target.delete(task);
    if (immediateTasks.size === 0 && staggeredTasks.size === 0) {
      cancelScheduledDrain();
    }
  };
}

export function deferWhileShellTransition<Args extends unknown[]>(
  fn: (...args: Args) => void,
): { call: (...args: Args) => void; cancel: () => void } {
  let cancelDeferred: (() => void) | undefined;
  return {
    call(...args: Args) {
      if (isShellTransitionActive()) {
        cancelDeferred?.();
        cancelDeferred = scheduleAfterShellTransition(() => {
          cancelDeferred = undefined;
          fn(...args);
        });
        return;
      }
      cancelDeferred?.();
      cancelDeferred = undefined;
      fn(...args);
    },
    cancel() {
      cancelDeferred?.();
      cancelDeferred = undefined;
    },
  };
}

export function finishShellTransition(commitSync: (fn: () => void) => void = (fn) => fn()): void {
  const previous = state;
  const pendingUpdate = previous.phase === "capturing" ? previous.pendingUpdate : null;
  const activeTransition = previous.phase !== "idle" ? previous.transition : null;
  const wasActive = previous.phase !== "idle";

  state = IDLE_STATE;
  activeTransition?.skipTransition();
  if (typeof document !== "undefined") {
    projectTransitionDataset(document.documentElement, IDLE_STATE);
  }
  if (pendingUpdate) {
    commitSync(pendingUpdate);
  }
  if (wasActive) {
    notifyStateListeners();
  }
  scheduleIdleQueueDrain();
}

export function runShellTransition(
  update: () => void,
  options: RunShellTransitionOptions = {},
): void {
  const { animate = true, kind = "session", commitSync = (fn) => fn() } = options;
  const previous = state;
  const wasActive = previous.phase !== "idle";
  if (previous.phase !== "idle") {
    previous.transition?.skipTransition();
  }
  if (typeof document === "undefined") {
    state = IDLE_STATE;
    update();
    if (wasActive) notifyStateListeners();
    scheduleIdleQueueDrain();
    return;
  }

  const root = document.documentElement;
  if (!animate || !canStartNativeViewTransition(root)) {
    state = IDLE_STATE;
    projectTransitionDataset(root, IDLE_STATE);
    update();
    if (wasActive) notifyStateListeners();
    scheduleIdleQueueDrain();
    return;
  }

  cancelScheduledDrain();
  const token = Symbol(kind);
  state = {
    phase: "capturing",
    kind,
    token,
    transition: null,
    pendingUpdate: update,
  };
  projectTransitionDataset(root, state);

  const transition = document.startViewTransition(() => {
    const current = getShellTransitionState();
    if (current.phase !== "capturing" || current.token !== token) return;
    commitSync(update);
    const afterCommit = getShellTransitionState();
    if (afterCommit.phase !== "capturing" || afterCommit.token !== token) return;
    state = {
      phase: "entering",
      kind,
      token,
      transition: afterCommit.transition,
    };
    projectTransitionDataset(root, state);
    notifyStateListeners();
  });

  const afterStart = getShellTransitionState();
  if (afterStart.phase !== "idle" && afterStart.token === token) {
    state = { ...afterStart, transition };
  }
  void transition.ready.catch(() => {});

  const release = async () => {
    const beforeWait = getShellTransitionState();
    if (beforeWait.phase === "idle" || beforeWait.token !== token) return;
    const animations = runningInDomTransitions(kind);
    if (animations.length) {
      await Promise.allSettled(animations.map((animation) => animation.finished));
    }
    const afterWait = getShellTransitionState();
    if (afterWait.phase === "idle" || afterWait.token !== token) return;
    state = IDLE_STATE;
    projectTransitionDataset(root, IDLE_STATE);
    notifyStateListeners();
    scheduleIdleQueueDrain();
  };
  void transition.finished.then(release, release);
}
