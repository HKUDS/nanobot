import { describe, expect, it, vi } from "vitest";

import {
  ThreadCameraController,
  type ThreadCameraScheduler,
  type ThreadCameraViewport,
} from "@/components/thread/thread-camera";

function cameraHarness(prefersReducedMotion = false) {
  let now = 0;
  let nextFrameId = 1;
  const frames = new Map<number, FrameRequestCallback>();
  const viewport: ThreadCameraViewport = {
    scrollTop: 0,
    scrollHeight: 1_000_000,
    clientHeight: 500,
  };
  const scheduler: ThreadCameraScheduler = {
    request: vi.fn((callback) => {
      const id = nextFrameId;
      nextFrameId += 1;
      frames.set(id, callback);
      return id;
    }),
    cancel: vi.fn((id) => {
      frames.delete(id);
    }),
    now: () => now,
  };
  const camera = new ThreadCameraController(() => viewport, {
    scheduler,
    prefersReducedMotion: () => prefersReducedMotion,
  });
  const advance = (deltaMs: number) => {
    now += deltaMs;
    const pending = [...frames.entries()];
    frames.clear();
    for (const [, callback] of pending) callback(now);
  };
  return { camera, viewport, scheduler, frames, advance };
}

describe("ThreadCameraController", () => {
  it("eases nearby, distant, and reverse navigations within 250ms and keeps deadlines on retargeting", () => {
    const durations = [100, 100_000].map((target) => {
      const { camera, viewport, advance } = cameraHarness();
      camera.navigateTo(target);
      let elapsed = 0;
      while (camera.isFollowing() && elapsed < 1_000) {
        advance(16);
        elapsed += 16;
      }
      expect(viewport.scrollTop, `target=${target}`).toBe(target);
      expect(elapsed, `target=${target}`).toBeLessThanOrEqual(250);
      return elapsed;
    });
    expect(durations[0]).toBe(durations[1]);

    for (const distance of [1_000, 100_000, -100_000]) {
      const { camera, viewport, frames, advance } = cameraHarness();
      viewport.scrollTop = distance < 0 ? -distance : 0;
      const target = viewport.scrollTop + distance;
      camera.navigateTo(target);
      advance(16);
      expect(viewport.scrollTop, `distance=${distance}`).not.toBe(target);
      if (distance === 1_000) {
        expect(viewport.scrollTop).toBeGreaterThan(0);
        expect(viewport.scrollTop).toBeLessThan(1_000);
      }
      advance(234);
      expect(viewport.scrollTop, `distance=${distance}`).toBe(target);
      expect(camera.isFollowing(), `distance=${distance}`).toBe(false);
      expect(frames, `distance=${distance}`).toHaveLength(0);
    }

    const deadline = cameraHarness();
    deadline.camera.navigateTo(100_000);
    deadline.advance(100);
    expect(deadline.camera.navigateTo(120_000)).toBe("retargeted");
    deadline.advance(150);
    expect(deadline.viewport.scrollTop).toBe(120_000);
    expect(deadline.camera.isFollowing()).toBe(false);

    const singleLoop = cameraHarness();
    expect(singleLoop.camera.navigateTo(100)).toBe("started");
    expect(singleLoop.frames).toHaveLength(1);
    singleLoop.advance(16);
    expect(singleLoop.frames).toHaveLength(1);
    expect(singleLoop.camera.navigateTo(180)).toBe("retargeted");
    expect(singleLoop.frames).toHaveLength(1);
    for (let frame = 0; frame < 120; frame += 1) singleLoop.advance(16);
    expect(singleLoop.viewport.scrollTop).toBe(180);
  });

  it("gives an immediate jump command priority over an active navigation", () => {
    const { camera, viewport, scheduler, frames } = cameraHarness();
    camera.navigateTo(1_000);
    expect(frames).toHaveLength(1);
    camera.jumpTo(60);
    expect(viewport.scrollTop).toBe(60);
    expect(frames).toHaveLength(0);
    expect(camera.isFollowing()).toBe(false);
    expect(scheduler.cancel).toHaveBeenCalledTimes(1);

    camera.navigateTo(240);
    expect(frames).toHaveLength(1);
    camera.jumpTo(40);
    expect(camera.isFollowing()).toBe(false);
    expect(viewport.scrollTop).toBe(40);
    expect(scheduler.cancel).toHaveBeenCalledTimes(2);
    expect(frames).toHaveLength(0);
  });

  it("separates external scroll movement from camera writes, layout clamping, and pending frames", () => {
    const clamped = cameraHarness();
    clamped.viewport.scrollHeight = 2_000;
    clamped.camera.jumpTo(1_500);
    expect(clamped.camera.observeScroll()).toBe(0);
    clamped.camera.jumpTo(900);
    expect(clamped.camera.observeScroll()).toBe(0);
    clamped.viewport.scrollTop = 880;
    expect(clamped.camera.observeScroll()).toBe(-20);
    clamped.viewport.scrollHeight = 1_000;
    clamped.viewport.scrollTop = 500;
    expect(clamped.camera.observeScroll()).toBe(0);
    clamped.viewport.scrollHeight = 2_000;
    expect(clamped.camera.observeScroll()).toBe(0);
    clamped.viewport.scrollTop = 0;
    expect(clamped.camera.observeScroll()).toBe(-500);

    const preempted = cameraHarness();
    preempted.camera.jumpTo(1_000);
    preempted.camera.navigateTo(2_000);
    preempted.advance(16);
    const readingTop = preempted.viewport.scrollTop - 20;
    preempted.viewport.scrollTop = readingTop;
    preempted.advance(16);
    expect(preempted.viewport.scrollTop).toBe(readingTop);
    expect(preempted.frames).toHaveLength(0);
    expect(preempted.camera.observeScroll()).toBe(-20);
    expect(preempted.camera.consumeNavigationScroll()).toBe(false);

    const settled = cameraHarness();
    settled.viewport.scrollTop = 1_200;
    settled.camera.navigateTo(0);
    settled.advance(250);
    expect(settled.viewport.scrollTop).toBe(0);
    expect(settled.camera.observeScroll()).toBe(0);
    expect(settled.camera.consumeNavigationScroll()).toBe(true);
    expect(settled.camera.consumeNavigationScroll()).toBe(false);
  });

  it("settles quantized subpixel tails and preserves continuity with shorter reduced-motion navigation", () => {
    const quantized = cameraHarness();
    let quantizedTop = 0;
    Object.defineProperty(quantized.viewport, "scrollTop", {
      configurable: true,
      get: () => quantizedTop,
      set: (value: number) => {
        quantizedTop = Math.floor(value);
      },
    });
    expect(quantized.camera.navigateTo(10)).toBe("started");
    for (let frame = 0; frame < 60; frame += 1) quantized.advance(16);
    expect(quantized.camera.isFollowing()).toBe(false);
    expect(quantized.viewport.scrollTop).toBe(10);

    const regular = cameraHarness();
    const reduced = cameraHarness(true);
    expect(regular.camera.navigateTo(240)).toBe("started");
    expect(reduced.camera.navigateTo(240)).toBe("started");
    regular.advance(16);
    reduced.advance(16);
    expect(reduced.viewport.scrollTop).toBeGreaterThan(regular.viewport.scrollTop);
    expect(reduced.viewport.scrollTop).toBeLessThan(240);
    expect(reduced.camera.isFollowing()).toBe(true);
    for (let frame = 0; frame < 60; frame += 1) reduced.advance(16);
    expect(reduced.camera.isFollowing()).toBe(false);
    expect(reduced.viewport.scrollTop).toBe(240);
  });
});
