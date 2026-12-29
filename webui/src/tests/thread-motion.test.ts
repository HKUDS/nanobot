import { describe, expect, it, vi, afterEach, onTestFinished } from "vitest";
import { type ThreadCameraFollowResult, ThreadCameraController, type ThreadCameraScheduler, type ThreadCameraViewport } from "@/components/thread/thread-camera";
import { ThreadMotionCoordinator, type ThreadMotionGeometry, type ThreadMotionScheduler } from "@/components/thread/thread-motion";
import { finishSessionTransition, transitionSession } from "@/components/thread/session-transition";
import { fitGraphLabel } from "@/components/thread/graph-canvas";
import { EMPTY_WORKBENCH_STATE, MAX_WORKBENCH_PANES, addWorkbenchPane, attachWorkbenchPane, createWorkbenchTab, detachWorkbenchPane, dissolveWorkbenchTab, normalizeWorkbenchState, reconcileWorkbench, renameWorkbenchTab, setWorkbenchLayout, setWorkbenchPaneLayoutOrder, setWorkbenchSplitRatios, workbenchTab, workbenchTabForPane } from "@/application/shell/workbench-model";

describe("thread-motion", () => {
  function motionHarness(initial?: Partial<ThreadMotionGeometry>) {
    let nextFrameId = 1;
    let cameraFollowing = false;
    let pendingNavigationScroll = false;
    let nextNavigationResult: ThreadCameraFollowResult = "started";
    const frames = new Map<number, FrameRequestCallback>();
    let geometry: ThreadMotionGeometry = {
      scrollTop: 400,
      scrollHeight: 1_900,
      clientHeight: 500,
      contentEndTop: 1_400,
      composerHeight: 120,
      promptTop: 404,
      ...initial,
    };
    const scheduler = {
      request: vi.fn<ThreadMotionScheduler["request"]>((callback) => {
        const id = nextFrameId;
        nextFrameId += 1;
        frames.set(id, callback);
        return id;
      }),
      cancel: vi.fn<ThreadMotionScheduler["cancel"]>((id) => {
        frames.delete(id);
      }),
    } satisfies ThreadMotionScheduler;
    const camera = {
      cancel: vi.fn(() => {
        cameraFollowing = false;
      }),
      dispose: vi.fn(),
      observeScroll: vi.fn(() => 0),
      consumeNavigationScroll: vi.fn(() => {
        if (!pendingNavigationScroll) return false;
        pendingNavigationScroll = false;
        return true;
      }),
      reset: vi.fn(() => {
        cameraFollowing = false;
        pendingNavigationScroll = false;
      }),
      jumpTo: vi.fn((top: number) => {
        pendingNavigationScroll = false;
        geometry = { ...geometry, scrollTop: top };
      }),
      isFollowing: vi.fn(() => cameraFollowing),
      navigateTo: vi.fn((top: number) => {
        cameraFollowing = nextNavigationResult !== "settled";
        if (!cameraFollowing && geometry.scrollTop !== top) {
          pendingNavigationScroll = true;
          geometry = { ...geometry, scrollTop: top };
        }
        return nextNavigationResult;
      }),
      followTo: vi.fn((top: number) => {
        cameraFollowing = nextNavigationResult !== "settled";
        if (!cameraFollowing && geometry.scrollTop !== top) {
          pendingNavigationScroll = true;
          geometry = { ...geometry, scrollTop: top };
        }
        return nextNavigationResult;
      }),
    };
    const onGeometry = vi.fn();
    const onAutoFollow = vi.fn();
    const measure = vi.fn(() => geometry);
    const coordinator = new ThreadMotionCoordinator({
      camera,
      measure,
      onGeometry,
      onAutoFollow,
      scheduler,
    });
    const advanceFrame = () => {
      const pending = [...frames.entries()];
      frames.clear();
      for (const [, callback] of pending) callback(16);
    };
    const setGeometry = (next: Partial<ThreadMotionGeometry>) => {
      const updated = { ...geometry, ...next };
      geometry = {
        ...updated,
        contentEndTop: next.contentEndTop
          ?? Math.max(0, updated.scrollHeight - updated.clientHeight),
      };
    };
    const setCameraFollowing = (following: boolean) => {
      cameraFollowing = following;
    };
    const settleCamera = () => {
      if (cameraFollowing) {
        const target = camera.navigateTo.mock.lastCall![0];
        if (geometry.scrollTop !== target) pendingNavigationScroll = true;
        geometry = { ...geometry, scrollTop: target };
      }
      cameraFollowing = false;
      coordinator.cameraSettled();
    };
    const setNextNavigationResult = (result: ThreadCameraFollowResult) => {
      nextNavigationResult = result;
    };

    return {
      camera,
      coordinator,
      frames,
      measure,
      onAutoFollow,
      onGeometry,
      scheduler,
      advanceFrame,
      setCameraFollowing,
      settleCamera,
      setGeometry,
      setNextNavigationResult,
    };
  }

  describe("ThreadMotionCoordinator", () => {
    it("coalesces prompt anchoring, ignores output below the prompt, and corrects reflow after animated or immediate settlement", () => {
      {
        const { camera, coordinator, measure, scheduler, advanceFrame, setGeometry, settleCamera } = motionHarness();
        coordinator.updateTurn("turn-1");
        coordinator.anchorSubmittedPrompt("prompt-1");
        coordinator.invalidateGeometry();
        expect(scheduler.request).toHaveBeenCalledOnce();
        advanceFrame();
        expect(camera.navigateTo.mock.calls).toEqual([[404]]);
        expect(camera.jumpTo).not.toHaveBeenCalled();

        settleCamera();
        expect(coordinator.snapshot().mode).toBe("reading-prompt");
        setGeometry({ scrollHeight: 2_200 });
        coordinator.invalidateGeometry();
        advanceFrame();
        expect(camera.jumpTo).not.toHaveBeenCalled();

        coordinator.updateTurn(null);
        setGeometry({ scrollHeight: 2_400, promptTop: 620 });
        coordinator.reconcileObservedGeometry();
        expect(measure).toHaveBeenLastCalledWith("prompt-1", true);
        expect(camera.jumpTo).toHaveBeenCalledWith(620);
        expect(camera.navigateTo).toHaveBeenCalledOnce();
      }

      {
        const { camera, coordinator, advanceFrame, setGeometry, setNextNavigationResult } = motionHarness({ promptTop: 400 });
        setNextNavigationResult("settled");
        coordinator.anchorSubmittedPrompt("prompt-1");
        advanceFrame();
        setGeometry({ promptTop: 520 });
        coordinator.reconcileObservedGeometry();
        expect(camera.jumpTo).toHaveBeenCalledWith(520);
      }
    });

    it("preserves user takeover across timings and does not resume streaming follow at the tail", () => {
      for (const timing of ["before the frame", "during animation", "at the scroll boundary", "after settlement"] as const) {
        const { camera, coordinator, advanceFrame, setGeometry, settleCamera } = motionHarness(
          timing === "at the scroll boundary" ? { scrollTop: 0, promptTop: 0 } : undefined,
        );
        coordinator.updateTurn("turn-1");
        coordinator.anchorSubmittedPrompt("prompt-1");
        if (timing !== "before the frame") advanceFrame();
        if (timing === "at the scroll boundary" || timing === "after settlement") settleCamera();
        camera.navigateTo.mockClear();
        if (timing === "at the scroll boundary") coordinator.handleUserScrollIntent(false);
        else coordinator.takeUserControl();
        setGeometry({ scrollHeight: 2_100, promptTop: 700 });
        coordinator.updateTurn(null);
        advanceFrame();
        settleCamera();
        expect(camera.navigateTo, `takeover ${timing}`).not.toHaveBeenCalled();
        expect(camera.jumpTo, `takeover ${timing}`).not.toHaveBeenCalled();
        expect(coordinator.snapshot().mode, `takeover ${timing}`).toBe("browsing-history");
      }

      {
        const { camera, coordinator, onAutoFollow, advanceFrame, setGeometry, settleCamera } = motionHarness();
        coordinator.updateTurn("turn-1");
        coordinator.anchorSubmittedPrompt("prompt-1");
        advanceFrame();
        settleCamera();
        coordinator.handleUserScrollIntent(true);
        coordinator.handleUserScrollIntent(true, true);
        expect(coordinator.observeScroll(true)).toBe("automatic");
        expect(onAutoFollow).toHaveBeenCalledTimes(1);
        expect(coordinator.snapshot().mode).toBe("idle");
        camera.jumpTo.mockClear();
        camera.navigateTo.mockClear();
        setGeometry({ scrollHeight: 2_400 });
        coordinator.invalidateGeometry();
        advanceFrame();
        expect(camera.jumpTo).not.toHaveBeenCalled();
        expect(camera.navigateTo).not.toHaveBeenCalled();
      }
    });

    it("manages restored turns, opening layout settlement, and explicit idle tail pinning", () => {
      {
        const { camera, coordinator, advanceFrame, setGeometry } = motionHarness();
        coordinator.resumeAutoFollow();
        advanceFrame();
        expect(camera.jumpTo).toHaveBeenCalledWith(1_400);
        camera.jumpTo.mockClear();
        coordinator.updateTurn("restored-turn");
        setGeometry({ scrollTop: 1_400, scrollHeight: 2_000 });
        advanceFrame();
        expect(camera.jumpTo).not.toHaveBeenCalled();
        expect(coordinator.snapshot().mode).toBe("idle");
      }

      {
        const { camera, coordinator, advanceFrame, setGeometry } = motionHarness();
        coordinator.updateTurn("restored-turn");
        coordinator.followOpeningLayout();
        setGeometry({ scrollTop: 1_400, scrollHeight: 2_000 });
        advanceFrame();
        expect(camera.jumpTo).toHaveBeenCalledWith(1_500);
        coordinator.finishOpeningLayout();
        camera.jumpTo.mockClear();
        setGeometry({ scrollTop: 1_500, scrollHeight: 2_200 });
        coordinator.invalidateGeometry();
        advanceFrame();
        expect(camera.jumpTo).not.toHaveBeenCalled();
        expect(coordinator.snapshot().mode).toBe("idle");
      }

      {
        const { camera, coordinator, advanceFrame, setGeometry } = motionHarness();
        coordinator.updateTurn("restored-turn");
        coordinator.followOpeningLayout();
        coordinator.takeUserControl();
        coordinator.finishOpeningLayout();
        setGeometry({ scrollHeight: 2_000 });
        advanceFrame();
        expect(camera.jumpTo).not.toHaveBeenCalled();
        expect(coordinator.snapshot().mode).toBe("browsing-history");
      }

      {
        const { camera, coordinator, scheduler, frames, advanceFrame, setGeometry } = motionHarness();
        coordinator.resumeAutoFollow();
        advanceFrame();
        expect(camera.jumpTo).toHaveBeenLastCalledWith(1_400);
        camera.jumpTo.mockClear();
        scheduler.cancel.mockClear();
        setGeometry({ scrollTop: 1_400, scrollHeight: 2_054 });
        coordinator.invalidateGeometry();
        coordinator.reconcileObservedGeometry();
        expect(camera.jumpTo).toHaveBeenCalledWith(1_554);
        expect(scheduler.cancel).toHaveBeenCalledTimes(1);
        expect(frames).toHaveLength(0);
        coordinator.takeUserControl();
        camera.jumpTo.mockClear();
        setGeometry({ scrollTop: 300, scrollHeight: 2_100 });
        coordinator.invalidateGeometry();
        advanceFrame();
        expect(camera.jumpTo).not.toHaveBeenCalled();
      }
    });

    it("handles explicit latest navigation retargeting, scroll-less settlement, and override while already following", () => {
      {
        const { camera, coordinator, advanceFrame, setCameraFollowing, setGeometry } = motionHarness();
        coordinator.updateTurn("turn-1");
        coordinator.anchorSubmittedPrompt("prompt-1");
        advanceFrame();
        coordinator.takeUserControl();
        camera.navigateTo.mockClear();
        coordinator.navigateLatestTo(1_200);
        setGeometry({ scrollTop: 900, scrollHeight: 2_100, contentEndTop: 1_350 });
        coordinator.invalidateGeometry();
        advanceFrame();
        expect(camera.navigateTo.mock.calls).toEqual([[1_200], [1_350]]);
        setCameraFollowing(false);
        expect(coordinator.observeScroll(true)).toBe("navigation");
        expect(coordinator.snapshot().mode).toBe("idle");
        camera.jumpTo.mockClear();
        setGeometry({ scrollTop: 1_600, scrollHeight: 2_300 });
        coordinator.invalidateGeometry();
        advanceFrame();
        expect(camera.jumpTo).not.toHaveBeenCalled();
      }

      {
        const { coordinator } = motionHarness({ promptTop: 200 });
        coordinator.takeUserControl();
        coordinator.navigateLatestTo(1_400);
        coordinator.cameraSettled();
        expect(coordinator.snapshot().mode).toBe("follow-latest");

        coordinator.navigateHistoryToPrompt("prompt-1");
        coordinator.cameraSettled();
        expect(coordinator.snapshot().mode).toBe("navigating-history");
      }

      {
        const { camera, coordinator, advanceFrame, setCameraFollowing } = motionHarness();
        coordinator.resumeAutoFollow();
        advanceFrame();

        expect(coordinator.snapshot().mode).toBe("follow-latest");
        expect(coordinator.navigateLatestTo(1_400)).toBe("started");
        expect(coordinator.snapshot().mode).toBe("navigating-latest");
        expect(coordinator.observeScroll(true)).toBe("navigation");
        expect(camera.isFollowing()).toBe(true);

        setCameraFollowing(false);
        coordinator.cameraSettled();
        expect(coordinator.snapshot().mode).toBe("follow-latest");
      }
    });

    it("manages history prompt navigation ownership, retargeting, user takeover, and immediate settlement", () => {
      {
        const { camera, coordinator, advanceFrame, setGeometry } = motionHarness();
        coordinator.updateTurn("turn-1");
        coordinator.anchorSubmittedPrompt("prompt-1");
        advanceFrame();
        setGeometry({ promptTop: 900 });
        coordinator.navigateHistoryToPrompt("prompt-2");
        camera.cancel.mockClear();
        coordinator.updateTurn(null);
        expect(camera.cancel).not.toHaveBeenCalled();
        expect(coordinator.snapshot().mode).toBe("navigating-history");
      }

      {
        const { camera, coordinator, setCameraFollowing, setGeometry } = motionHarness();

        coordinator.handleUserScrollIntent(false);
        expect(coordinator.snapshot().mode).toBe("idle");
        expect(camera.cancel).not.toHaveBeenCalled();

        setGeometry({ promptTop: 900 });
        coordinator.navigateHistoryToPrompt("prompt-1");
        expect(camera.navigateTo).toHaveBeenCalledWith(900);
        expect(coordinator.snapshot().mode).toBe("navigating-history");
        expect(coordinator.observeScroll(false)).toBe("navigation");

        camera.cancel.mockClear();
        coordinator.handleUserScrollIntent(false);
        expect(camera.cancel).toHaveBeenCalledTimes(1);
        expect(coordinator.snapshot().mode).toBe("browsing-history");
        expect(coordinator.observeScroll(false)).toBe("user");

        setGeometry({ promptTop: 700 });
        coordinator.navigateHistoryToPrompt("prompt-2");
        camera.cancel.mockClear();
        coordinator.takeUserControl();
        expect(camera.cancel).toHaveBeenCalledTimes(1);
        expect(coordinator.snapshot().mode).toBe("browsing-history");

        camera.cancel.mockClear();
        coordinator.takeUserControl();
        expect(camera.cancel).not.toHaveBeenCalled();

        setGeometry({ promptTop: 600 });
        coordinator.navigateHistoryToPrompt("prompt-3");
        setCameraFollowing(false);
        expect(coordinator.observeScroll(false)).toBe("navigation");
        expect(coordinator.snapshot().mode).toBe("browsing-history");
      }

      {
        const { camera, coordinator, measure, setGeometry } = motionHarness();
        coordinator.navigateHistoryToPrompt("prompt-46");
        expect(measure).toHaveBeenCalledWith("prompt-46");
        expect(camera.navigateTo).toHaveBeenLastCalledWith(404);
        expect(coordinator.snapshot().mode).toBe("navigating-history");

        camera.cancel.mockClear();
        setGeometry({ promptTop: 520 });
        coordinator.reconcileObservedGeometry();

        expect(measure).toHaveBeenLastCalledWith("prompt-46", false);
        expect(camera.navigateTo).toHaveBeenLastCalledWith(520);
        expect(camera.cancel).not.toHaveBeenCalled();
        expect(coordinator.snapshot().mode).toBe("navigating-history");
      }

      {
        const { camera, coordinator, setGeometry } = motionHarness();
        coordinator.navigateHistoryToPrompt("prompt-46");
        camera.cancel.mockClear();
        coordinator.handleComposerInput();
        expect(camera.cancel).toHaveBeenCalledTimes(1);
        expect(coordinator.snapshot().mode).toBe("browsing-history");
        const callsAfterComposer = camera.navigateTo.mock.calls.length;
        setGeometry({ promptTop: 600 });
        coordinator.reconcileObservedGeometry();
        expect(camera.navigateTo).toHaveBeenCalledTimes(callsAfterComposer);

        coordinator.navigateHistoryToPrompt("prompt-47");
        camera.cancel.mockClear();
        coordinator.handleUserScrollIntent(true);
        expect(camera.cancel).toHaveBeenCalledTimes(1);
        expect(coordinator.snapshot().mode).toBe("browsing-history");
        const callsAfterTouch = camera.navigateTo.mock.calls.length;
        setGeometry({ promptTop: 700 });
        coordinator.reconcileObservedGeometry();
        expect(camera.navigateTo).toHaveBeenCalledTimes(callsAfterTouch);
      }

      {
        const { camera, coordinator, measure, setGeometry, setNextNavigationResult } = motionHarness();
        setNextNavigationResult("settled");
        expect(coordinator.navigateHistoryToPrompt("prompt-46")).toBe("settled");
        expect(measure).toHaveBeenCalledWith("prompt-46");
        expect(coordinator.snapshot().mode).toBe("browsing-history");
        expect(coordinator.observeScroll(false)).toBe("navigation");
        expect(coordinator.observeScroll(false)).toBe("user");
        const callsAfterSettle = camera.navigateTo.mock.calls.length;
        setGeometry({ promptTop: 720 });
        coordinator.reconcileObservedGeometry();
        expect(camera.navigateTo).toHaveBeenCalledTimes(callsAfterSettle);
        expect(coordinator.snapshot().mode).toBe("browsing-history");
      }

      {
        const { coordinator, advanceFrame, settleCamera, setNextNavigationResult } = motionHarness({
          scrollTop: 1_400,
          promptTop: 0,
        });
        coordinator.navigateHistoryToPrompt("prompt-38");
        coordinator.invalidateGeometry();
        settleCamera();
        setNextNavigationResult("settled");
        advanceFrame();
        expect(coordinator.snapshot().mode).toBe("browsing-history");
        expect(coordinator.observeScroll(false)).toBe("navigation");
        expect(coordinator.observeScroll(false)).toBe("user");
      }
    });

    it("follows streaming growth only after explicit latest navigation, stops on scroll-up, and resets when the reply ends", () => {
      const { camera, coordinator, advanceFrame, setGeometry } = motionHarness();
      coordinator.updateTurn("turn-1", true);
      coordinator.anchorSubmittedPrompt("prompt-1");
      advanceFrame();
      camera.followTo.mockClear();
      camera.navigateTo.mockClear();

      expect(coordinator.navigateLatestTo(1_400)).toBe("started");
      expect(coordinator.snapshot().mode).toBe("follow-stream");
      expect(camera.followTo).toHaveBeenCalledWith(1_400);
      expect(camera.navigateTo).not.toHaveBeenCalled();

      setGeometry({ scrollTop: 1_400, scrollHeight: 1_948 });
      coordinator.reconcileObservedGeometry();
      expect(camera.followTo).toHaveBeenLastCalledWith(1_448);

      // Downward scroll input does not cancel active stream follow.
      camera.cancel.mockClear();
      coordinator.handleUserScrollIntent(false, true);
      expect(coordinator.snapshot().mode).toBe("follow-stream");
      expect(camera.cancel).not.toHaveBeenCalled();

      // Scrolling up stops immediately.
      coordinator.handleUserScrollIntent(true, false);
      expect(coordinator.snapshot().mode).toBe("browsing-history");
      expect(camera.cancel).toHaveBeenCalledTimes(1);

      // Scrolling down to the bottom manually must not opt back into stream follow.
      coordinator.handleUserScrollIntent(true, true);
      expect(coordinator.observeScroll(true)).toBe("automatic");
      expect(coordinator.snapshot().mode).toBe("idle");
      camera.followTo.mockClear();
      setGeometry({ scrollTop: 1_448, scrollHeight: 2_000 });
      coordinator.reconcileObservedGeometry();
      expect(camera.followTo).not.toHaveBeenCalled();

      // Clicking the arrow again resumes following.
      expect(coordinator.navigateLatestTo(1_500)).toBe("started");
      expect(coordinator.snapshot().mode).toBe("follow-stream");
      expect(camera.followTo).toHaveBeenLastCalledWith(1_500);

      // Finishing the reply ends follow mode without abruptly cancelling an in-flight tail glide.
      camera.cancel.mockClear();
      coordinator.updateTurn(null, false);
      expect(camera.cancel).not.toHaveBeenCalled();
      setGeometry({ scrollTop: 1_500, scrollHeight: 2_200, contentEndTop: 1_700 });
      coordinator.reconcileObservedGeometry();
      expect(camera.followTo).toHaveBeenLastCalledWith(1_700);
      setGeometry({ scrollTop: 1_700 });
      camera.isFollowing.mockReturnValue(false);
      coordinator.cameraSettled();
      coordinator.reconcileObservedGeometry();
      expect(coordinator.snapshot().mode).toBe("follow-latest");
      setGeometry({ scrollHeight: 2_300, contentEndTop: 1_800 });
      coordinator.reconcileObservedGeometry();
      expect(camera.jumpTo).toHaveBeenLastCalledWith(1_800);

      // Next turn does not auto-follow.
      camera.followTo.mockClear();
      coordinator.updateTurn("turn-2", true);
      setGeometry({ scrollTop: 1_500, scrollHeight: 2_200 });
      coordinator.reconcileObservedGeometry();
      expect(camera.followTo).not.toHaveBeenCalled();

      // Outside streaming, navigateLatestTo remains a one-time navigation.
      coordinator.updateTurn(null, false);
      camera.navigateTo.mockClear();
      coordinator.navigateLatestTo(1_700);
      expect(coordinator.snapshot().mode).toBe("navigating-latest");
      expect(camera.navigateTo).toHaveBeenCalledWith(1_700);
    });

    it("yields immediately when auto-follow is suppressed and blocks near-bottom recapture until released or explicitly navigated", () => {
      const { camera, coordinator, onAutoFollow, setGeometry } = motionHarness();
      coordinator.updateTurn("turn-1", true);
      coordinator.navigateLatestTo(1_400);
      expect(coordinator.snapshot().mode).toBe("follow-stream");
      camera.cancel.mockClear();

      coordinator.setAutoFollowSuppressed(true);
      expect(coordinator.snapshot().mode).toBe("browsing-history");
      expect(camera.cancel).toHaveBeenCalledTimes(1);

      coordinator.handleUserScrollIntent(true, true);
      expect(coordinator.observeScroll(true)).toBe("user");
      expect(coordinator.snapshot().mode).toBe("browsing-history");
      expect(onAutoFollow).not.toHaveBeenCalled();

      coordinator.handleUserScrollIntent(false, true);
      expect(coordinator.snapshot().mode).toBe("browsing-history");
      expect(onAutoFollow).not.toHaveBeenCalled();

      camera.followTo.mockClear();
      setGeometry({ scrollTop: 1_380, scrollHeight: 2_100, contentEndTop: 1_600 });
      coordinator.reconcileObservedGeometry();
      expect(camera.followTo).not.toHaveBeenCalled();

      coordinator.setAutoFollowSuppressed(false);
      expect(coordinator.snapshot().mode).toBe("browsing-history");
      coordinator.handleUserScrollIntent(true, true);
      expect(coordinator.observeScroll(true)).toBe("automatic");
      expect(onAutoFollow).toHaveBeenCalledTimes(1);

      coordinator.setAutoFollowSuppressed(true);
      expect(coordinator.snapshot().mode).toBe("browsing-history");
      coordinator.navigateLatestTo(1_600);
      expect(coordinator.snapshot().mode).toBe("follow-stream");
    });
  });
});

describe("thread-camera", () => {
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

    it("glides across single-line wraps, preserves velocity on retarget without bounce, and respects reduced motion", () => {
      // Single-line wrap (24px) glides smoothly over multiple frames without snapping or overshooting.
      const wrap = cameraHarness();
      wrap.viewport.scrollTop = 500;
      expect(wrap.camera.followTo(524)).toBe("started");
      const positions: number[] = [];
      for (let frame = 0; frame < 40 && wrap.camera.isFollowing(); frame += 1) {
        wrap.advance(16);
        positions.push(wrap.viewport.scrollTop);
      }
      expect(positions.length).toBeGreaterThan(5);
      expect(positions[0]).toBeGreaterThan(500);
      expect(positions[0]).toBeLessThan(505);
      for (let i = 1; i < positions.length; i += 1) {
        expect(positions[i]).toBeGreaterThanOrEqual(positions[i - 1]);
        expect(positions[i]).toBeLessThanOrEqual(524);
      }
      expect(wrap.viewport.scrollTop).toBe(524);
      expect(wrap.camera.isFollowing()).toBe(false);

      // Mid-glide retarget keeps velocity continuous and single rAF loop, with zero overshoot.
      const burst = cameraHarness();
      burst.viewport.scrollTop = 100;
      expect(burst.camera.followTo(148)).toBe("started");
      burst.advance(16);
      burst.advance(16);
      const beforeRetarget = burst.viewport.scrollTop;
      burst.advance(16);
      const stepBefore = burst.viewport.scrollTop - beforeRetarget;
      expect(burst.camera.followTo(400)).toBe("retargeted");
      expect(burst.frames).toHaveLength(1);
      const atRetarget = burst.viewport.scrollTop;
      burst.advance(16);
      const stepAfter = burst.viewport.scrollTop - atRetarget;
      expect(stepAfter).toBeGreaterThan(stepBefore);
      let maxSeen = burst.viewport.scrollTop;
      for (let frame = 0; frame < 80 && burst.camera.isFollowing(); frame += 1) {
        burst.advance(16);
        maxSeen = Math.max(maxSeen, burst.viewport.scrollTop);
      }
      expect(maxSeen).toBeLessThanOrEqual(400);
      expect(burst.viewport.scrollTop).toBe(400);
      expect(burst.camera.isFollowing()).toBe(false);

      // Quantized integer scrollTop settles cleanly without false preemption.
      const quantized = cameraHarness();
      let quantizedTop = 100;
      Object.defineProperty(quantized.viewport, "scrollTop", {
        configurable: true,
        get: () => quantizedTop,
        set: (value: number) => {
          quantizedTop = Math.floor(value);
        },
      });
      expect(quantized.camera.followTo(124)).toBe("started");
      for (let frame = 0; frame < 60 && quantized.camera.isFollowing(); frame += 1) {
        quantized.advance(16);
      }
      expect(quantized.viewport.scrollTop).toBe(124);
      expect(quantized.camera.isFollowing()).toBe(false);

      // Reduced motion snaps immediately without scheduling animation frames.
      const reduced = cameraHarness(true);
      reduced.viewport.scrollTop = 100;
      expect(reduced.camera.followTo(124)).toBe("settled");
      expect(reduced.viewport.scrollTop).toBe(124);
      expect(reduced.frames).toHaveLength(0);
      expect(reduced.camera.isFollowing()).toBe(false);
    });
  });
});

describe("session-transition", () => {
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
});

describe("context-graph-canvas", () => {
  it("fits long Unicode labels with bounded measurements and complete code points", () => {
    const name = "😀".repeat(255);
    const measure = vi.fn((text: string) => Array.from(text).length);
    const fitted = fitGraphLabel(name, measure);
    expect(fitted).toBe(`${"😀".repeat(127)}…`);
    expect(measure.mock.calls.length).toBeLessThanOrEqual(10);
    expect(fitGraphLabel("a.md", measure)).toBe("a.md");
  });
});

describe("workbench-model", () => {
  describe("workbench model", () => {
    it("derives standalone panes, persists explicit groups, and handles detach and dissolve", () => {
      const virtual = workbenchTabForPane(EMPTY_WORKBENCH_STATE, "pane-a");
      expect(virtual.tabKey).not.toBe("pane-a");
      expect(virtual.tab).toEqual({
        explicit: false,
        title: null,
        paneKeys: ["pane-a"],
        layoutPaneKeys: ["pane-a"],
        layout: "columns",
        splitRatios: [],
      });
      expect(EMPTY_WORKBENCH_STATE.tabs).toEqual({});

      const singleton = createWorkbenchTab(EMPTY_WORKBENCH_STATE, "pane-a");
      const singletonMatch = workbenchTabForPane(singleton, "pane-a");
      expect(workbenchTab(singleton, singletonMatch.tabKey)).toMatchObject({
        explicit: true,
        paneKeys: ["pane-a"],
      });
      expect(detachWorkbenchPane(singleton, singletonMatch.tabKey, "pane-a").tabs).toEqual({});

      let named = addWorkbenchPane(EMPTY_WORKBENCH_STATE, "pane-a", "pane-b");
      const namedTabKey = workbenchTabForPane(named, "pane-a").tabKey;
      named = setWorkbenchLayout(named, namedTabKey, "main-stack");
      named = renameWorkbenchTab(named, namedTabKey, "Research");
      expect(workbenchTab(named, namedTabKey)).toEqual({
        explicit: true,
        title: "Research",
        paneKeys: ["pane-a", "pane-b"],
        layoutPaneKeys: ["pane-a", "pane-b"],
        layout: "main-stack",
        splitRatios: [],
      });

      let namedAfterDetach = addWorkbenchPane(EMPTY_WORKBENCH_STATE, "pane-a", "pane-b");
      const detachKey = workbenchTabForPane(namedAfterDetach, "pane-a").tabKey;
      namedAfterDetach = renameWorkbenchTab(namedAfterDetach, detachKey, "Research");
      namedAfterDetach = detachWorkbenchPane(namedAfterDetach, detachKey, "pane-b");
      expect(workbenchTab(namedAfterDetach, detachKey)).toEqual({
        explicit: true,
        title: "Research",
        paneKeys: ["pane-a"],
        layoutPaneKeys: ["pane-a"],
        layout: "columns",
        splitRatios: [],
      });
      expect(normalizeWorkbenchState(namedAfterDetach)).toEqual(namedAfterDetach);
      expect(reconcileWorkbench(namedAfterDetach, new Set(["pane-a"]))).toEqual(namedAfterDetach);

      let multi = addWorkbenchPane(EMPTY_WORKBENCH_STATE, "pane-a", "pane-b");
      const multiKey = workbenchTabForPane(multi, "pane-a").tabKey;
      multi = createWorkbenchTab(multi, "pane-a");
      multi = addWorkbenchPane(multi, "pane-a", "pane-c");
      multi = detachWorkbenchPane(multi, multiKey, "pane-a");
      expect(workbenchTab(multi, multiKey)?.paneKeys).toEqual(["pane-b", "pane-c"]);
      expect(workbenchTabForPane(multi, "pane-a").tab.paneKeys).toEqual(["pane-a"]);
      expect(Object.values(multi.tabs).some((tab) => tab.paneKeys.includes("pane-a"))).toBe(false);

      const grouped = addWorkbenchPane(EMPTY_WORKBENCH_STATE, "pane-a", "pane-b");
      const dissolved = dissolveWorkbenchTab(grouped, workbenchTabForPane(grouped, "pane-a").tabKey);
      expect(dissolved.tabs).toEqual({});
      expect(workbenchTabForPane(dissolved, "pane-a").tab.paneKeys).toEqual(["pane-a"]);
      expect(workbenchTabForPane(dissolved, "pane-b").tab.paneKeys).toEqual(["pane-b"]);
    });

    it("moves panes symmetrically, keeps layout order independent, and caps groups at four panes", () => {
      let moved = addWorkbenchPane(EMPTY_WORKBENCH_STATE, "pane-a", "pane-b");
      const sourceTabKey = workbenchTabForPane(moved, "pane-a").tabKey;
      moved = createWorkbenchTab(moved, "pane-c");
      const targetTabKey = workbenchTabForPane(moved, "pane-c").tabKey;
      moved = attachWorkbenchPane(moved, targetTabKey, "pane-a");
      expect(workbenchTab(moved, sourceTabKey)).toBeNull();
      expect(workbenchTab(moved, targetTabKey)?.paneKeys).toEqual(["pane-c", "pane-a"]);
      moved = attachWorkbenchPane(moved, targetTabKey, "pane-b");
      expect(workbenchTab(moved, targetTabKey)?.paneKeys).toEqual(["pane-c", "pane-a", "pane-b"]);

      let ordered = addWorkbenchPane(EMPTY_WORKBENCH_STATE, "pane-a", "pane-b");
      ordered = addWorkbenchPane(ordered, "pane-a", "pane-c");
      const orderKey = workbenchTabForPane(ordered, "pane-a").tabKey;
      ordered = setWorkbenchPaneLayoutOrder(ordered, orderKey, ["pane-b", "pane-c", "pane-a"]);
      expect(workbenchTab(ordered, orderKey)?.paneKeys).toEqual(["pane-a", "pane-b", "pane-c"]);
      expect(workbenchTab(ordered, orderKey)?.layoutPaneKeys).toEqual(["pane-b", "pane-c", "pane-a"]);

      let capped = addWorkbenchPane(EMPTY_WORKBENCH_STATE, "pane-a", "pane-1");
      for (let index = 2; index <= MAX_WORKBENCH_PANES; index += 1) {
        capped = addWorkbenchPane(capped, "pane-a", `pane-${index}`);
      }
      expect(workbenchTab(capped, workbenchTabForPane(capped, "pane-a").tabKey)?.paneKeys).toEqual([
        "pane-a",
        "pane-1",
        "pane-2",
        "pane-3",
      ]);
    });

    it("stores resize ratios and resets them when geometry changes", () => {
      let state = addWorkbenchPane(EMPTY_WORKBENCH_STATE, "pane-a", "pane-b");
      const tabKey = workbenchTabForPane(state, "pane-a").tabKey;
      state = setWorkbenchSplitRatios(state, tabKey, [0.35]);
      expect(workbenchTab(state, tabKey)?.splitRatios).toEqual([0.35]);
      state = setWorkbenchLayout(state, tabKey, "rows");
      expect(workbenchTab(state, tabKey)?.splitRatios).toEqual([]);
    });

    it("repairs persisted groups and keeps state sparse across thousands of standalone sessions", () => {
      const state = normalizeWorkbenchState({
        version: 1,
        tabs: {
          alpha: {
            title: "Alpha",
            paneKeys: ["pane-a", "pane-b", "pane-b", 9],
            layout: "unknown",
          },
          duplicate: {
            paneKeys: ["pane-b", "deleted"],
            layout: "grid",
          },
          invisible: {
            paneKeys: ["pane-c"],
            layout: "columns",
          },
        },
      });
      const reconciled = reconcileWorkbench(state, new Set(["pane-a", "pane-b", "pane-c"]));
      expect(workbenchTab(reconciled, "alpha")).toEqual({
        explicit: true,
        title: "Alpha",
        paneKeys: ["pane-a", "pane-b"],
        layoutPaneKeys: ["pane-a", "pane-b"],
        layout: "columns",
        splitRatios: [],
      });
      expect(Object.keys(reconciled.tabs)).toEqual(["alpha"]);
      expect(workbenchTabForPane(reconciled, "pane-c").tab.paneKeys).toEqual(["pane-c"]);

      const sessionKeys = Array.from({ length: 2_000 }, (_, index) => `pane-${index}`);
      expect(reconcileWorkbench(EMPTY_WORKBENCH_STATE, new Set(sessionKeys)).tabs).toEqual({});
    });
  });
});
