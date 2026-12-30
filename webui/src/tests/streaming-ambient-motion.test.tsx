import { readFileSync } from "node:fs";
import { resolve } from "node:path";

import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  ACTIVITY_WHEEL_MIN_DWELL_MS,
  ACTIVITY_WHEEL_ROLL_DURATION_S,
  LatestActivityWheel,
} from "@/components/thread/activity/LatestActivityWheel";
import { paintSunset } from "@/components/thread/sunset";
import { STREAM_REVEAL_DEFAULTS } from "@/lib/streaming-reveal";

function mockReducedMotion(matches: boolean) {
  const original = window.matchMedia;
  Object.defineProperty(window, "matchMedia", {
    configurable: true,
    value: (query: string) => ({
      matches: query.includes("prefers-reduced-motion") ? matches : false,
      media: query,
      onchange: null,
      addEventListener: () => {},
      removeEventListener: () => {},
      addListener: () => {},
      removeListener: () => {},
      dispatchEvent: () => false,
    }),
  });
  return () => {
    Object.defineProperty(window, "matchMedia", {
      configurable: true,
      value: original,
    });
  };
}

describe("NAN-1037 streaming clarity, paused ambient reading motion, and throttled activity wheel", () => {
  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("removes Gaussian optical blur from streaming text and disables reduced-motion flashing in CSS", () => {
    expect(STREAM_REVEAL_DEFAULTS.reducedMotionDurationMs).toBe(0);
    expect(STREAM_REVEAL_DEFAULTS.blurInDurationMs).toBeLessThanOrEqual(200);

    const css = readFileSync(resolve(process.cwd(), "src/components/markdown-content.css"), "utf8");
    expect(css).not.toMatch(/nanobot-stream-blur-in/);
    expect(css).not.toMatch(/filter:\s*blur\(/);
    expect(css).toMatch(/\.stream-blur-unit\s*\{\s*animation:\s*nanobot-stream-fade-in\s+180ms/);
    expect(css).toMatch(/@media\s*\(prefers-reduced-motion:\s*reduce\)\s*\{[\s\S]*?\.stream-blur-unit[\s\S]*?animation:\s*none;/);
  });

  it("pauses Sunset and Paper CSS ambient animations behind reading prose while preserving hero motion", () => {
    const css = readFileSync(resolve(process.cwd(), "src/styles/theme-styles.css"), "utf8");
    expect(css).toMatch(
      /\.theme-scene\[data-scene="reading"\]\s*:is\(\s*\.theme-sunset-glow,\s*\.theme-sunset-clouds-high,\s*\.theme-sunset-clouds-valley\s*\)\s*\{\s*animation-play-state:\s*paused;\s*will-change:\s*auto;/,
    );
    expect(css).toMatch(
      /\.theme-scene\[data-scene="reading"\]\s*:is\(\s*\.theme-paper-canopy,\s*\.theme-paper-leaves,\s*\.theme-paper-beam,\s*\.theme-paper-glow\s*\)\s*\{\s*animation-play-state:\s*paused;\s*will-change:\s*auto;/,
    );
    expect(css).toMatch(/\.theme-sunset-glow\s*\{[\s\S]*?animation:\s*theme-sunset-glow-breathe/);
    expect(css).toMatch(/\.theme-paper-leaves\s*\{[\s\S]*?animation:\s*theme-canopy/);
  });

  it("renders a single settled WebGL2 frame in Sunset reading mode, repaints on resize, and resumes only in hero mode", async () => {
    const observers: {
      resize: ((entries: ResizeObserverEntry[]) => void) | null;
      intersection: ((entries: IntersectionObserverEntry[]) => void) | null;
    } = {
      resize: null,
      intersection: null,
    };

    class MockImage {
      src = "";
      decode() {
        return Promise.resolve();
      }
    }
    class MockResizeObserver {
      constructor(callback: (entries: ResizeObserverEntry[]) => void) {
        observers.resize = callback;
      }
      observe() {}
      disconnect() {}
    }
    class MockIntersectionObserver {
      constructor(callback: (entries: IntersectionObserverEntry[]) => void) {
        observers.intersection = callback;
      }
      observe() {}
      disconnect() {}
    }

    vi.stubGlobal("Image", MockImage);
    vi.stubGlobal("ResizeObserver", MockResizeObserver);
    vi.stubGlobal("IntersectionObserver", MockIntersectionObserver);

    let nextFrameId = 1;
    const frames = new Map<number, FrameRequestCallback>();
    vi.spyOn(window, "requestAnimationFrame").mockImplementation((cb) => {
      const id = nextFrameId++;
      frames.set(id, cb);
      return id;
    });
    vi.spyOn(window, "cancelAnimationFrame").mockImplementation((id) => {
      frames.delete(id);
    });
    const setTimeoutSpy = vi.spyOn(window, "setTimeout");

    const drawArrays = vi.fn();
    const uniform1f = vi.fn();
    const uniform1i = vi.fn();
    const gl = {
      VERTEX_SHADER: 0x8b31,
      FRAGMENT_SHADER: 0x8b30,
      LINK_STATUS: 0x8b82,
      RENDERER: 0x1f01,
      TEXTURE0: 0x84c0,
      TEXTURE_2D: 0x0de1,
      TEXTURE_MIN_FILTER: 0x2801,
      LINEAR: 0x2601,
      TEXTURE_WRAP_S: 0x2802,
      TEXTURE_WRAP_T: 0x2803,
      CLAMP_TO_EDGE: 0x812f,
      RGBA: 0x1908,
      UNSIGNED_BYTE: 0x1401,
      TRIANGLES: 0x0004,
      getExtension: () => null,
      getParameter: (param: number) => (param === 0x8b82 ? true : "Mock GPU"),
      createProgram: () => ({}),
      createShader: () => ({}),
      shaderSource: vi.fn(),
      compileShader: vi.fn(),
      attachShader: vi.fn(),
      deleteShader: vi.fn(),
      linkProgram: vi.fn(),
      getProgramParameter: () => true,
      getProgramInfoLog: () => "",
      deleteProgram: vi.fn(),
      useProgram: vi.fn(),
      createTexture: () => ({}),
      activeTexture: vi.fn(),
      bindTexture: vi.fn(),
      texParameteri: vi.fn(),
      texImage2D: vi.fn(),
      deleteTexture: vi.fn(),
      getUniformLocation: (_program: unknown, name: string) => name,
      uniform1i,
      uniform1f,
      uniform2f: vi.fn(),
      viewport: vi.fn(),
      drawArrays,
    };

    const canvas = document.createElement("canvas");
    Object.defineProperty(canvas, "getContext", {
      configurable: true,
      value: () => gl,
    });
    const controller = new AbortController();

    const flushFrame = (now: number) => {
      const pending = Array.from(frames.entries());
      frames.clear();
      for (const [, cb] of pending) cb(now);
    };

    try {
      const handle = await paintSunset(canvas, true, true, controller.signal, true);
      expect(handle).toBeDefined();

      observers.resize?.([{ contentRect: { width: 1280, height: 720 } as DOMRectReadOnly } as ResizeObserverEntry]);
      observers.intersection?.([{ isIntersecting: true } as IntersectionObserverEntry]);

      expect(frames.size).toBe(1);
      flushFrame(100);

      expect(drawArrays).toHaveBeenCalledTimes(1);
      expect(canvas.hasAttribute("data-ready")).toBe(true);
      expect(canvas.getAttribute("data-ready")).toBe("");
      expect(uniform1f).toHaveBeenLastCalledWith("time", 1.2);
      expect(frames.size).toBe(0);
      expect(setTimeoutSpy).not.toHaveBeenCalled();

      // Resizing in reading mode repaints a single crisp frame and returns to idle.
      observers.resize?.([{ contentRect: { width: 800, height: 600 } as DOMRectReadOnly } as ResizeObserverEntry]);
      expect(frames.size).toBe(1);
      flushFrame(200);
      expect(drawArrays).toHaveBeenCalledTimes(2);
      expect(frames.size).toBe(0);
      expect(setTimeoutSpy).not.toHaveBeenCalled();

      // Leaving reading mode for hero resumes continuous animation scheduling.
      handle!.setReading(false);
      expect(frames.size).toBe(1);
      flushFrame(300);
      expect(drawArrays).toHaveBeenCalledTimes(3);
      expect(frames.size > 0 || setTimeoutSpy.mock.calls.length > 0).toBe(true);

      // Returning to reading mode cancels continuous ticks after one settled frame.
      const timeoutsBeforeReading = setTimeoutSpy.mock.calls.length;
      handle!.setReading(true);
      expect(frames.size).toBe(1);
      flushFrame(400);
      expect(drawArrays).toHaveBeenCalledTimes(4);
      expect(frames.size).toBe(0);
      expect(setTimeoutSpy.mock.calls.length).toBe(timeoutsBeforeReading);
    } finally {
      controller.abort();
      vi.unstubAllGlobals();
    }
  });

  it("enforces a human-perceptible dwell floor and coalesces rapid tool bursts without 120ms flashing", () => {
    expect(ACTIVITY_WHEEL_MIN_DWELL_MS).toBeGreaterThanOrEqual(360);
    expect(ACTIVITY_WHEEL_ROLL_DURATION_S).toBeGreaterThanOrEqual(0.24);

    const restoreMedia = mockReducedMotion(false);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });

    try {
      const { rerender } = render(
        <LatestActivityWheel visible row={<span key="a" data-step="a">Read brief.md</span>} />,
      );
      const wheel = screen.getByTestId("latest-activity-wheel");
      expect(wheel).toHaveTextContent("Read brief.md");

      // First key change transitions immediately from the initial idle state.
      rerender(<LatestActivityWheel visible row={<span key="b" data-step="b">Search web</span>} />);
      expect(wheel).toHaveTextContent("Search web");

      // Same-key progress refreshes the incoming row without interrupting the current roll.
      act(() => { vi.advanceTimersByTime(50); });
      rerender(<LatestActivityWheel visible row={<span key="b" data-step="b">Search web (done)</span>} />);
      expect(wheel).toHaveTextContent("Read brief.md");
      expect(wheel).toHaveTextContent("Search web (done)");

      // Rapid burst inside the dwell window holds the current label and coalesces intermediates.
      act(() => { vi.advanceTimersByTime(50); });
      rerender(<LatestActivityWheel visible row={<span key="c" data-step="c">Fetch page 1</span>} />);
      act(() => { vi.advanceTimersByTime(100); });
      rerender(<LatestActivityWheel visible row={<span key="d" data-step="d">Fetch page 2</span>} />);
      act(() => { vi.advanceTimersByTime(100); });
      rerender(<LatestActivityWheel visible row={<span key="e" data-step="e">Fetch page 3</span>} />);

      expect(wheel).toHaveTextContent("Search web");
      expect(wheel).not.toHaveTextContent("Fetch page 1");
      expect(wheel).not.toHaveTextContent("Fetch page 2");
      expect(wheel).not.toHaveTextContent("Fetch page 3");

      // Once the minimum dwell floor elapses, the wheel transitions directly to the latest tool.
      act(() => { vi.advanceTimersByTime(79); });
      expect(wheel).not.toHaveTextContent("Fetch page 3");
      act(() => { vi.advanceTimersByTime(1); });
      const steps = wheel.querySelectorAll("[data-step]");
      expect(steps).toHaveLength(2);
      expect(steps[0]).toHaveTextContent("Search web (done)");
      expect(steps[1]).toHaveTextContent("Fetch page 3");
      expect(wheel).not.toHaveTextContent("Fetch page 1");
      expect(wheel).not.toHaveTextContent("Fetch page 2");
    } finally {
      restoreMedia();
    }
  });

  it("updates same-key rows immediately, cancels reverted bursts, and honors reduced motion and visibility", () => {
    const restoreMedia = mockReducedMotion(true);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });

    try {
      const { rerender } = render(
        <LatestActivityWheel visible row={<span key="a" data-step="a">Running check</span>} />,
      );
      const wheel = screen.getByTestId("latest-activity-wheel");
      expect(wheel.querySelectorAll("[data-step]")).toHaveLength(1);
      expect(wheel).toHaveTextContent("Running check");

      // Same-key update applies immediately in place.
      rerender(<LatestActivityWheel visible row={<span key="a" data-step="a">Running check (2s)</span>} />);
      expect(wheel).toHaveTextContent("Running check (2s)");

      // First key transition applies immediately with zero outgoing motion layer under reduced motion.
      rerender(<LatestActivityWheel visible row={<span key="b" data-step="b">Inspecting files</span>} />);
      expect(wheel.querySelectorAll("[data-step]")).toHaveLength(1);
      expect(wheel).toHaveTextContent("Inspecting files");

      // Queued burst that reverts back to the displayed key cancels the pending swap.
      act(() => { vi.advanceTimersByTime(80); });
      rerender(<LatestActivityWheel visible row={<span key="c" data-step="c">Transient tool</span>} />);
      act(() => { vi.advanceTimersByTime(40); });
      rerender(<LatestActivityWheel visible row={<span key="b" data-step="b">Inspecting files (done)</span>} />);
      expect(wheel).toHaveTextContent("Inspecting files (done)");
      act(() => { vi.advanceTimersByTime(500); });
      expect(wheel).toHaveTextContent("Inspecting files (done)");
      expect(wheel).not.toHaveTextContent("Transient tool");

      // Becoming hidden cancels any pending dwell and snaps straight to the latest row.
      rerender(<LatestActivityWheel visible row={<span key="d" data-step="d">Step D</span>} />);
      act(() => { vi.advanceTimersByTime(60); });
      rerender(<LatestActivityWheel visible row={<span key="e" data-step="e">Step E</span>} />);
      expect(wheel).toHaveTextContent("Step D");
      rerender(<LatestActivityWheel visible={false} row={<span key="e" data-step="e">Step E</span>} />);
      expect(wheel.querySelectorAll("[data-step]")).toHaveLength(1);
      expect(wheel).toHaveTextContent("Step E");
      rerender(<LatestActivityWheel visible row={<span key="f" data-step="f">Step F</span>} />);
      expect(wheel).toHaveTextContent("Step F");
      act(() => { vi.advanceTimersByTime(ACTIVITY_WHEEL_MIN_DWELL_MS); });
      expect(wheel).toHaveTextContent("Step F");
    } finally {
      restoreMedia();
    }
  });
});
