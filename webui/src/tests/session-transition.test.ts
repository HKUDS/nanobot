import { afterEach, expect, it, onTestFinished, vi } from "vitest";

import { resolveActivePanelSurface } from "@/components/session/ActiveDialoguesPanel";
import {
  createSettingsSectionMotionState,
  nextSettingsSectionMotionState,
} from "@/components/settings/section-motion";
import {
  composerReactKey,
  createComposerIdentityState,
  nextComposerIdentityState,
} from "@/components/thread/composer-identity";
import {
  deferWhileShellTransition,
  finishSessionTransition,
  isSessionTransitionActive,
  isShellTransitionActive,
  scheduleAfterShellTransition,
  transitionSession,
} from "@/components/thread/session-transition";
import { getShellTransitionState, subscribeShellTransition } from "@/lib/shell-transition";

const nativeTransition = Object.getOwnPropertyDescriptor(document, "startViewTransition");

afterEach(() => {
  transitionSession(() => {}, false);
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  if (nativeTransition) Object.defineProperty(document, "startViewTransition", nativeTransition);
  else Reflect.deleteProperty(document, "startViewTransition");
  delete document.documentElement.dataset.themeSnapshot;
});

function nativeCaptures() {
  const captures: { update: () => void; finish: () => void; skipTransition: ReturnType<typeof vi.fn> }[] = [];
  const start = vi.fn((update: () => void) => {
    let finish!: () => void;
    const finished = new Promise<void>(resolve => { finish = resolve; });
    const capture = { update, finish, skipTransition: vi.fn() };
    captures.push(capture);
    return { ready: Promise.resolve(), finished, skipTransition: capture.skipTransition };
  });
  vi.stubGlobal("matchMedia", () => ({ matches: false }));
  Object.defineProperty(document, "startViewTransition", { configurable: true, value: start });
  return { captures, start };
}

it("commits only the latest navigation when native captures are interrupted", async () => {
  const { captures } = nativeCaptures();
  const old = vi.fn();
  const latest = vi.fn();
  transitionSession(old);
  transitionSession(latest);
  expect(captures[0].skipTransition).toHaveBeenCalledOnce();
  captures[0].update();
  captures[1].update();
  expect(old).not.toHaveBeenCalled();
  expect(latest).toHaveBeenCalledOnce();
  captures[0].finish();
  await Promise.resolve();
  expect(document.documentElement).toHaveAttribute("data-session-transition");
  captures[1].finish();
  await Promise.resolve();
  expect(document.documentElement).not.toHaveAttribute("data-session-transition");
});

it("leaving chat invalidates a pending session capture", () => {
  const { captures } = nativeCaptures();
  const stale = vi.fn();
  const settings = vi.fn();
  transitionSession(stale);
  transitionSession(settings, false);
  captures[0].update();
  expect(settings).toHaveBeenCalledOnce();
  expect(stale).not.toHaveBeenCalled();
});

it.each(["reduced-motion", "theme-snapshot", "no-native-capture"])("navigates immediately with %s", mode => {
  const { start } = nativeCaptures();
  if (mode === "reduced-motion") vi.stubGlobal("matchMedia", () => ({ matches: true }));
  if (mode === "theme-snapshot") document.documentElement.dataset.themeSnapshot = "";
  if (mode === "no-native-capture") Object.defineProperty(document, "startViewTransition", { configurable: true, value: undefined });
  const update = vi.fn();
  transitionSession(update);
  expect(update).toHaveBeenCalledOnce();
  expect(start).not.toHaveBeenCalled();
});

it("finishes an accepted navigation before handing snapshots to the theme toggle", () => {
  const { captures } = nativeCaptures();
  const update = vi.fn();
  transitionSession(update);
  finishSessionTransition();
  expect(update).toHaveBeenCalledOnce();
  expect(captures[0].skipTransition).toHaveBeenCalledOnce();
  expect(document.documentElement).not.toHaveAttribute("data-session-transition");
  captures[0].update();
  expect(update).toHaveBeenCalledOnce();
});

it("applies and clears data-shell-transition markers for settings and view switches", async () => {
  const { captures } = nativeCaptures();
  const enter = vi.fn();
  transitionSession(enter, true, "enter-settings");
  expect(document.documentElement).toHaveAttribute("data-shell-transition", "enter-settings");
  expect(document.documentElement).not.toHaveAttribute("data-session-transition");
  expect(document.documentElement).not.toHaveAttribute("data-transition-phase");
  captures[0].update();
  expect(enter).toHaveBeenCalledOnce();
  expect(document.documentElement).toHaveAttribute("data-transition-phase", "enter");
  captures[0].finish();
  await Promise.resolve();
  expect(document.documentElement).not.toHaveAttribute("data-shell-transition");
  expect(document.documentElement).not.toHaveAttribute("data-transition-phase");
});

it.each([
  ["switch-view", "stage", "zen-view-in"],
  ["enter-settings", "stage", "zen-settings-bloom"],
  ["exit-settings", "stage", "zen-stage-surface"],
  ["session", "thread-message-viewport", "session-thread-in"],
  ["session", "thread-empty-region", "session-thread-in"],
  ["session", "mission-control-glass-panel", "session-overview-in"],
] as const)("%s waits only for the enter animation on the %s", async (kind, target, animationName) => {
  const { captures } = nativeCaptures();
  const root = document.documentElement;
  const rootAnimations = vi.spyOn(root, "getAnimations");
  const surface = document.createElement("div");
  if (target === "stage") surface.dataset.workspaceStage = "";
  else if (target === "mission-control-glass-panel") surface.dataset.testid = target;
  else surface.className = target;
  onTestFinished(() => surface.remove());

  let finishAnim!: () => void;
  const finished = new Promise<void>(resolve => { finishAnim = resolve; });
  const getAnimations = vi.fn(() => [{ animationName, playState: "running", finished }]);
  Object.defineProperty(surface, "getAnimations", { value: getAnimations });

  transitionSession(() => document.body.append(surface), true, kind);
  captures[0].update();
  captures[0].finish();
  await Promise.resolve();
  expect(rootAnimations).not.toHaveBeenCalled();
  expect(getAnimations).toHaveBeenCalledWith();
  const marker = kind === "session" ? "data-session-transition" : "data-shell-transition";
  expect(root).toHaveAttribute(marker, kind === "session" ? "" : kind);
  expect(root).toHaveAttribute("data-transition-phase", "enter");

  finishAnim();
  await expect.poll(() => root.dataset.transitionPhase).toBeUndefined();
  expect(root).not.toHaveAttribute(marker);
});

it("tracks explicit shell transition phases, batches immediate post-transition tasks, and staggers background work one frame at a time", async () => {
  const { captures } = nativeCaptures();
  const rafQueue: FrameRequestCallback[] = [];
  vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => {
    rafQueue.push(cb);
    return rafQueue.length;
  });
  vi.stubGlobal("cancelAnimationFrame", vi.fn());

  const stateSnapshots: string[] = [];
  const unsubscribe = subscribeShellTransition(() => {
    stateSnapshots.push(`${getShellTransitionState().phase}:${getShellTransitionState().kind ?? "none"}`);
  });
  onTestFinished(unsubscribe);

  const ran: string[] = [];
  const deferredCalls: string[] = [];
  const deferred = deferWhileShellTransition((label: string) => deferredCalls.push(label));

  expect(getShellTransitionState()).toEqual({ phase: "idle", kind: null });
  deferred.call("idle-now");
  expect(deferredCalls).toEqual(["idle-now"]);

  transitionSession(() => {}, true, "session-hero");
  expect(getShellTransitionState().phase).toBe("capturing");
  expect(isShellTransitionActive()).toBe(true);
  expect(isSessionTransitionActive()).toBe(true);
  expect(document.documentElement).toHaveAttribute("data-session-transition", "");
  expect(document.documentElement).toHaveAttribute("data-session-hero", "");
  // Outgoing DOM must not be re-rendered before ::view-transition-old snapshot.
  expect(stateSnapshots).toEqual([]);

  const cancelImmediate = scheduleAfterShellTransition(() => ran.push("immediate"));
  const cancelStagger1 = scheduleAfterShellTransition(() => ran.push("stagger-1"), { staggered: true });
  const cancelStagger2 = scheduleAfterShellTransition(() => ran.push("stagger-2"), { staggered: true });
  onTestFinished(() => {
    cancelImmediate();
    cancelStagger1();
    cancelStagger2();
    deferred.cancel();
  });

  deferred.call("stale-during-vt");
  deferred.call("latest-during-vt");
  expect(ran).toEqual([]);
  expect(deferredCalls).toEqual(["idle-now"]);

  captures[0].update();
  expect(getShellTransitionState().phase).toBe("entering");
  expect(stateSnapshots).toEqual(["entering:session-hero"]);

  captures[0].finish();
  await Promise.resolve();
  expect(getShellTransitionState()).toEqual({ phase: "idle", kind: null });
  expect(isShellTransitionActive()).toBe(false);
  expect(isSessionTransitionActive()).toBe(false);
  expect(stateSnapshots).toEqual(["entering:session-hero", "idle:none"]);
  expect(rafQueue).toHaveLength(1);

  // Frame 1: flushes all immediate tasks + coalesced deferred call + at most 1 staggered task.
  rafQueue.shift()!(16);
  expect(ran).toEqual(["immediate", "stagger-1"]);
  expect(deferredCalls).toEqual(["idle-now", "latest-during-vt"]);
  expect(rafQueue).toHaveLength(1);

  // Interrupt staggered drain with a new transition: remaining staggered work pauses until idle.
  transitionSession(() => {}, true, "enter-settings");
  expect(isShellTransitionActive()).toBe(true);
  expect(isSessionTransitionActive()).toBe(false);
  rafQueue.shift()!(32);
  expect(ran).toEqual(["immediate", "stagger-1"]);

  captures[1].update();
  captures[1].finish();
  await Promise.resolve();
  expect(rafQueue).toHaveLength(1);
  rafQueue.shift()!(48);
  expect(ran).toEqual(["immediate", "stagger-1", "stagger-2"]);
});

it("resolves ActivePanelSurface cleanly across Hero, Conversation, Context Inspector close, explicit pin, and active View Transitions", () => {
  // Hero -> Conversation during active VT holds auto-pin until VT settles.
  expect(resolveActivePanelSurface("floating-auto", true, false)).toBe("holding-auto-pin");
  expect(resolveActivePanelSurface("floating-auto", false, false)).toBe("floating-auto");

  // Conversation A -> Conversation B keeps an already-floating panel mounted during VT.
  expect(resolveActivePanelSurface("floating-auto", true, true)).toBe("floating-auto");

  // Conversation -> Hero immediately switches to capsule so VT snapshots outgoing floating panel.
  expect(resolveActivePanelSurface("capsule", true, true)).toBe("capsule");

  // Context Inspector closes while idle: immediately restores floating-auto.
  expect(resolveActivePanelSurface("floating-auto", false, false)).toBe("floating-auto");

  // Explicit pin is never held back during VT.
  expect(resolveActivePanelSurface("floating-pinned", true, false)).toBe("floating-pinned");
  expect(resolveActivePanelSurface("hidden", true, false)).toBe("hidden");
});

it("preserves ThreadComposer identity across welcome -> opening -> claimed handoff and increments epoch on fresh welcome", () => {
  let identity = createComposerIdentityState({ sessionChatId: null, draftKey: "new:chat", opening: false });
  expect(composerReactKey(identity, 0)).toBe("welcome:0:0");

  // User submits first prompt from Hero.
  identity = nextComposerIdentityState(identity, {
    sessionChatId: null,
    draftKey: "new:chat",
    opening: true,
    landingChat: false,
  });
  expect(identity).toEqual({ phase: "welcome", epoch: 0, draftKey: "new:chat", opening: true });
  expect(composerReactKey(identity, 0)).toBe("welcome:0:0");

  // Server assigns chat ID during landing handoff: same React key prevents remount!
  identity = nextComposerIdentityState(identity, {
    sessionChatId: "chat-1",
    draftKey: "chat:chat-1",
    opening: false,
    landingChat: true,
  });
  expect(identity).toEqual({ phase: "claimed", epoch: 0, chatId: "chat-1" });
  expect(composerReactKey(identity, 0)).toBe("welcome:0:0");

  // Continues chatting in claimed session after landingChat clears: stays claimed.
  const stayed = nextComposerIdentityState(identity, {
    sessionChatId: "chat-1",
    draftKey: "chat:chat-1",
    opening: false,
    landingChat: false,
  });
  expect(stayed).toBe(identity);

  // Clicking top-right New Chat returns to welcome with a new epoch so form state resets cleanly.
  identity = nextComposerIdentityState(identity, {
    sessionChatId: null,
    draftKey: "new:chat",
    opening: false,
    landingChat: false,
  });
  expect(identity).toEqual({ phase: "welcome", epoch: 1, draftKey: "new:chat", opening: false });
  expect(composerReactKey(identity, 0)).toBe("welcome:1:0");

  // Opening an existing conversation from Overview moves to session identity without claiming.
  identity = nextComposerIdentityState(identity, {
    sessionChatId: "chat-2",
    draftKey: "chat:chat-2",
    opening: false,
    landingChat: false,
  });
  expect(identity).toEqual({ phase: "session", epoch: 1, draftKey: "chat:chat-2" });
  expect(composerReactKey(identity, 2)).toBe("chat:chat-2:2");
});

it("classifies SettingsPage section motion modes, directional catalog body transitions, and persistent overview-drill groupKey", () => {
  // Standalone Apps tabs preserve direct-child .catalog-section grid layout and animate .catalog-body directionally.
  let apps = createSettingsSectionMotionState("apps", false);
  expect(apps).toMatchObject({
    groupKey: "apps",
    mode: "section-enter",
    direction: 1,
    catalogBodyTransition: { animate: false, direction: 1 },
  });

  apps = nextSettingsSectionMotionState(apps, "skills", false);
  expect(apps).toMatchObject({
    groupKey: "apps",
    mode: "section-enter",
    direction: 1,
    catalogBodyTransition: { animate: true, direction: 1 },
  });

  apps = nextSettingsSectionMotionState(apps, "apps", false);
  expect(apps).toMatchObject({
    groupKey: "apps",
    mode: "section-enter",
    direction: -1,
    catalogBodyTransition: { animate: true, direction: -1 },
  });

  // Same-section re-render preserves direction and state identity.
  expect(nextSettingsSectionMotionState(apps, "apps", false)).toBe(apps);

  // Settings sidebar Overview <-> Usage shares groupKey "overview-drill" so SlideSwap stays mounted.
  let settings = createSettingsSectionMotionState("overview", true);
  expect(settings).toMatchObject({ groupKey: "overview-drill", mode: "overview-drill", direction: 1 });

  settings = nextSettingsSectionMotionState(settings, "usage", true);
  expect(settings).toMatchObject({ groupKey: "overview-drill", mode: "overview-drill", direction: 1 });

  settings = nextSettingsSectionMotionState(settings, "overview", true);
  expect(settings).toMatchObject({ groupKey: "overview-drill", mode: "overview-drill", direction: -1 });

  // Switching sidebar Apps -> Skills also animates CatalogAnimatedBody directionally.
  settings = nextSettingsSectionMotionState(settings, "apps", true);
  expect(settings).toMatchObject({
    groupKey: "apps",
    mode: "section-enter",
    catalogBodyTransition: { animate: false, direction: 1 },
  });

  settings = nextSettingsSectionMotionState(settings, "skills", true);
  expect(settings).toMatchObject({
    groupKey: "apps",
    mode: "section-enter",
    catalogBodyTransition: { animate: true, direction: 1 },
  });
});
