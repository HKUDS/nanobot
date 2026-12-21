import { afterEach, expect, it, onTestFinished, vi } from "vitest";

import { finishSessionTransition, transitionSession } from "@/components/thread/session-transition";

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
