import { act, render } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  TrajectoryGraphRail,
  type MeasuredTrajectoryGeometry,
} from "@/components/thread/activity/TrajectoryGraphRail";
import { TrajectoryTimeline } from "@/components/thread/activity/TrajectoryTimeline";
import type { TrajectoryBranchEdge, TrajectoryGraph, TrajectoryRow } from "@/components/thread/activity/trajectory-graph-model";

const makeRow = (id: string, index: number, overrides: Partial<TrajectoryRow> = {}): TrajectoryRow => ({
  id, index, kind: "inspect", lane: 0, status: "done",
  payload: { type: "trace-line", line: `read_file(${id})`, status: "done" },
  ...overrides,
});

// Derive the expected span independently from the actual rendered SVG endpoints.
function estimateSvgPathLength(d: string) {
  const points = d.split(/[MLC]/).slice(1).map(segment => segment.trim().split(/\s+/).slice(-2).map(Number));
  return points.reduce((length, [x, y], i) => i === 0 ? length
    : length + Math.hypot(x - points[i - 1][0], y - points[i - 1][1]), 0);
}

describe("TrajectoryGraphRail growth choreography", () => {
  const pathProto = Object.getPrototypeOf(document.createElementNS("http://www.w3.org/2000/svg", "path")) as {
    getTotalLength?: () => number;
    animate?: Element["animate"];
  };
  const origLen = pathProto.getTotalLength;
  const origAnimate = pathProto.animate;
  const origMatchMedia = window.matchMedia;

  afterEach(() => {
    if (origLen) pathProto.getTotalLength = origLen; else delete pathProto.getTotalLength;
    if (origAnimate) pathProto.animate = origAnimate; else delete pathProto.animate;
    Object.defineProperty(window, "matchMedia", { configurable: true, value: origMatchMedia });
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  function setupEnv(reducedMotion = false) {
    Object.defineProperty(window, "matchMedia", {
      configurable: true,
      value: () => ({
        matches: reducedMotion,
        media: "(prefers-reduced-motion: reduce)",
        addEventListener: () => {},
        removeEventListener: () => {},
      }),
    });
    const getTotalLengthSpy = vi.fn(() => {
      throw new Error("SVGPathElement.getTotalLength() must not be called");
    });
    pathProto.getTotalLength = getTotalLengthSpy;
    const calls: Array<{ kind: string; d: string; pathLength: string | null; keyframes: Keyframe[]; options: KeyframeAnimationOptions }> = [];
    pathProto.animate = function (this: SVGElement, keyframes: Keyframe[] | PropertyIndexedKeyframes | null, options?: number | KeyframeAnimationOptions) {
      const kind = this.dataset.trajectoryStroke ?? "comet";
      calls.push({
        kind,
        d: this.getAttribute("d") ?? "",
        pathLength: this.getAttribute("pathLength"),
        keyframes: Array.isArray(keyframes) ? keyframes : [],
        options: typeof options === "object" && options ? options : {},
      });
      return { playState: "finished", cancel: vi.fn() } as unknown as Animation;
    };
    return { calls, getTotalLengthSpy };
  }

  it("grows only newly appended trunk and merge spans using pathLength=1 without calling getTotalLength()", () => {
    const { calls, getTotalLengthSpy } = setupEnv(false);
    const r0 = makeRow("r0", 0);
    const r1 = makeRow("r1", 1);
    const r2 = makeRow("r2", 2, { lane: 1, branchColor: "brand", status: "running" });
    const openEdge: TrajectoryBranchEdge = {
      id: "parallel:b1:r2", lane: 1, color: "brand", kind: "parallel",
      fromRow: 2, forkAtRow: 1, toRow: null, joinAfterRow: 2, outcome: "open",
    };

    const view = render(
      <TrajectoryGraphRail rows={[r0]} branches={[]} maxLane={0} geometry={{ height: 32, rowY: [14] }} active stopped={false} hasBodyBelow={false} />,
    );
    const initialTrunk = calls.find((c) => c.kind === "trunk")!;
    expect(initialTrunk.pathLength).toBe("1");
    expect(parseFloat(String(initialTrunk.keyframes[0]?.strokeDashoffset))).toBeCloseTo(1, 3);
    expect(parseFloat(String(initialTrunk.keyframes[1]?.strokeDashoffset))).toBe(0);
    const len1 = estimateSvgPathLength(initialTrunk.d);
    expect(len1).toBeGreaterThan(0);

    // Live append: trunk animates only the normalized newly appended fraction (1 - len1 / len2).
    calls.length = 0;
    view.rerender(
      <TrajectoryGraphRail rows={[r0, r1, r2]} branches={[openEdge]} maxLane={1} geometry={{ height: 84, rowY: [14, 40, 66] }} active stopped={false} hasBodyBelow={false} />,
    );
    const liveTrunk = calls.find((c) => c.kind === "trunk")!;
    const len2 = estimateSvgPathLength(liveTrunk.d);
    const liveOffset = parseFloat(String(liveTrunk.keyframes[0]?.strokeDashoffset));
    expect(liveTrunk.pathLength).toBe("1");
    expect(liveOffset).toBeGreaterThan(0);
    expect(liveOffset).toBeLessThan(1);
    expect(liveOffset).toBeCloseTo(1 - len1 / len2, 3);

    const sideNode = view.container.querySelector('[data-trajectory-node="r2"] .trajectory-node-grow') as HTMLElement;
    expect(parseInt(sideNode.style.animationDelay, 10)).toBeGreaterThan(100);
    const forkCall = calls.find((c) => c.kind === "parallel")!;
    expect(forkCall.pathLength).toBe("1");
    const forkLen = estimateSvgPathLength(forkCall.d);

    // Live merge: animates only the new merge S-curve fraction after the already-drawn fork prefix.
    calls.length = 0;
    const mergedEdge: TrajectoryBranchEdge = { ...openEdge, toRow: 2, outcome: "merged" };
    view.rerender(
      <TrajectoryGraphRail rows={[r0, r1, { ...r2, status: "done" }]} branches={[mergedEdge]} maxLane={1} geometry={{ height: 96, rowY: [14, 40, 66] }} active stopped={false} hasBodyBelow={false} />,
    );
    const mergeCall = calls.find((c) => c.kind === "parallel")!;
    const mergedLen = estimateSvgPathLength(mergeCall.d);
    const mergeOffset = parseFloat(String(mergeCall.keyframes[0]?.strokeDashoffset));
    expect(mergeCall.pathLength).toBe("1");
    expect(mergeOffset).toBeGreaterThan(0);
    expect(mergeOffset).toBeLessThan(1);
    expect(mergeOffset).toBeCloseTo(1 - forkLen / mergedLen, 3);

    // Layout-only resize (same rows & topology, drawer opened): zero stroke re-animations.
    calls.length = 0;
    view.rerender(
      <TrajectoryGraphRail rows={[r0, r1, { ...r2, status: "done" }]} branches={[mergedEdge]} maxLane={1} geometry={{ height: 240, rowY: [14, 184, 210] }} active stopped={false} hasBodyBelow={false} />,
    );
    expect(calls).toHaveLength(0);
    expect(getTotalLengthSpy).not.toHaveBeenCalled();
  });

  it("renders static settled paths with zero animations or getTotalLength() for historical mounts", () => {
    const { calls, getTotalLengthSpy } = setupEnv(false);
    const rows = [makeRow("h0", 0), makeRow("h1", 1, { lane: 1, branchColor: "brand" })];
    const branches: TrajectoryBranchEdge[] = [
      { id: "parallel:h:h1", lane: 1, color: "brand", kind: "parallel", fromRow: 1, forkAtRow: 0, toRow: 1, joinAfterRow: 1, outcome: "merged" },
    ];
    const view = render(
      <TrajectoryGraphRail rows={rows} branches={branches} maxLane={1} geometry={{ height: 80, rowY: [14, 44] }} active={false} stopped={false} hasBodyBelow={false} />,
    );

    expect(calls).toHaveLength(0);
    expect(getTotalLengthSpy).not.toHaveBeenCalled();
    const strokes = [...view.container.querySelectorAll("path[data-trajectory-stroke]")];
    expect(strokes).toHaveLength(2);
    for (const stroke of strokes) {
      expect(stroke.getAttribute("pathLength")).toBeNull();
    }
    // Historical mount skips comet bloom/core helper paths and glow filter.
    expect(view.container.querySelectorAll("filter")).toHaveLength(0);
    const node = view.container.querySelector('[data-trajectory-node="h1"] .trajectory-node-grow') as HTMLElement;
    expect(node.style.animationDelay).toBe("0ms");
  });

  it("skips stroke animations and delays under prefers-reduced-motion", () => {
    const { calls, getTotalLengthSpy } = setupEnv(true);
    const view = render(
      <TrajectoryGraphRail rows={[makeRow("r0", 0), makeRow("r1", 1)]} branches={[]} maxLane={0} geometry={{ height: 60, rowY: [14, 40] }} active stopped={false} hasBodyBelow={false} />,
    );
    expect(calls).toHaveLength(0);
    expect(getTotalLengthSpy).not.toHaveBeenCalled();
    const node = view.container.querySelector('[data-trajectory-node="r1"] .trajectory-node-grow') as HTMLElement;
    expect(node.style.animationDelay).toBe("0ms");
  });

  it("draws fork-and-merge-back S-curves for all-side-lane wait=true subagent batches", () => {
    const { getTotalLengthSpy } = setupEnv(true);
    const rows: TrajectoryRow[] = [
      makeRow("s0", 0, { kind: "subagent-fork", lane: 1, branchColor: "brand", status: "done" }),
      makeRow("s1", 1, { kind: "subagent-fork", lane: 2, branchColor: "teal", status: "done" }),
      makeRow("s2", 2, { kind: "subagent-fork", lane: 3, branchColor: "indigo", status: "done" }),
    ];
    const branches: TrajectoryBranchEdge[] = [
      { id: "subagent-wait:a:from-0", lane: 1, color: "brand", kind: "parallel", fromRow: 0, forkAtRow: 0, toRow: 2, joinAfterRow: 2, outcome: "merged" },
      { id: "subagent-wait:b:from-1", lane: 2, color: "teal", kind: "parallel", fromRow: 1, forkAtRow: 1, toRow: 2, joinAfterRow: 2, outcome: "merged" },
      { id: "subagent-wait:c:from-2", lane: 3, color: "indigo", kind: "parallel", fromRow: 2, forkAtRow: 2, toRow: 2, joinAfterRow: 2, outcome: "merged" },
    ];
    const view = render(
      <TrajectoryGraphRail rows={rows} branches={branches} maxLane={3} geometry={{ height: 96, rowY: [14, 42, 70] }} active={false} stopped={false} hasBodyBelow />,
    );
    const paths = [...view.container.querySelectorAll('path[data-trajectory-stroke="parallel"]')];
    expect(paths).toHaveLength(3);
    // Every settled wait=true branch forks from x0=9 and converges back to x0=9 at joinY=86.
    for (const path of paths) {
      const d = path.getAttribute("d") ?? "";
      expect(d.startsWith("M 9 ")).toBe(true);
      expect(d.endsWith(" 9 86")).toBe(true);
    }
    const trunk = view.container.querySelector('path[data-trajectory-stroke="trunk"]');
    expect(trunk?.getAttribute("d")).toBe("M 9 2 L 9 88");
    expect(getTotalLengthSpy).not.toHaveBeenCalled();
  });

  it("batches TrajectoryTimeline anchor measurements into a single shared rAF read phase before committing state", () => {
    const rafQueue: Array<{ id: number; callback: FrameRequestCallback }> = [];
    let nextRafId = 1;
    vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => {
      const id = nextRafId++;
      rafQueue.push({ id, callback });
      return id;
    });
    vi.stubGlobal("cancelAnimationFrame", (id: number) => {
      const idx = rafQueue.findIndex((entry) => entry.id === id);
      if (idx !== -1) rafQueue.splice(idx, 1);
    });

    let resizeObserverCreations = 0;
    let resizeCallback: ((entries?: ResizeObserverEntry[]) => void) | undefined;
    vi.stubGlobal("ResizeObserver", class {
      constructor(cb: (entries?: ResizeObserverEntry[]) => void) {
        resizeObserverCreations += 1;
        resizeCallback = cb;
      }
      observe() {}
      unobserve() {}
      disconnect() {}
    });

    const events: string[] = [];
    vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockImplementation(function (this: HTMLElement) {
      if (this.classList.contains("trajectory-rows-column")) {
        events.push("read:height");
        return 64;
      }
      if (this.dataset.trajectoryAnchor !== undefined) {
        events.push(`read:anchor:${this.dataset.trajectoryAnchor}`);
        return 26;
      }
      return 0;
    });
    vi.spyOn(HTMLElement.prototype, "offsetTop", "get").mockImplementation(function (this: HTMLElement) {
      if (this.dataset.trajectoryAnchor !== undefined) {
        return Number(this.dataset.trajectoryAnchor) * 28;
      }
      return 0;
    });
    const origOffsetParent = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "offsetParent");
    Object.defineProperty(HTMLElement.prototype, "offsetParent", {
      configurable: true,
      get(this: HTMLElement) {
        return this.parentElement?.closest<HTMLElement>(".relative") ?? null;
      },
    });
    try {
      const makeGraph = (prefix: string): TrajectoryGraph => ({
        rows: [makeRow(`${prefix}-0`, 0), makeRow(`${prefix}-1`, 1)],
        branches: [],
        maxLane: 0,
        hasBranches: false,
        stats: { commands: 0, inspects: 2, subagents: 0, edits: 0, totalAdded: 0, totalDeleted: 0, other: 0 },
      });

      const onGeoA = vi.fn((g: MeasuredTrajectoryGeometry) => events.push(`commit:A:${g.height}`));
      const onGeoB = vi.fn((g: MeasuredTrajectoryGeometry) => events.push(`commit:B:${g.height}`));
      const emptyMap = new Map();

      render(
        <div>
          <TrajectoryTimeline graph={makeGraph("a")} active={false} stopped={false} hasBodyBelow={false} fileEditDisplayMode="summary" mcpPresetsByName={emptyMap} onGeometryChange={onGeoA} />
          <TrajectoryTimeline graph={makeGraph("b")} active={false} stopped={false} hasBodyBelow={false} fileEditDisplayMode="summary" mcpPresetsByName={emptyMap} onGeometryChange={onGeoB} />
        </div>,
      );

      // Zero synchronous reads during useLayoutEffect; both timelines share one rAF and one ResizeObserver.
      expect(events).toEqual([]);
      expect(rafQueue).toHaveLength(1);
      expect(resizeObserverCreations).toBe(1);

      act(() => {
        const pending = rafQueue.splice(0, rafQueue.length);
        for (const entry of pending) entry.callback(performance.now());
      });

      // All DOM reads across BOTH timelines complete strictly before any state commit.
      const firstCommitIdx = events.findIndex((entry) => entry.startsWith("commit:"));
      const lastReadIdx = events.map((entry, idx) => (entry.startsWith("read:") ? idx : -1)).reduce((a, b) => Math.max(a, b), -1);
      expect(firstCommitIdx).toBeGreaterThan(lastReadIdx);
      expect(onGeoA).toHaveBeenCalledTimes(1);
      expect(onGeoB).toHaveBeenCalledTimes(1);
      expect(onGeoA.mock.calls[0][0]).toEqual({ height: 64, rowY: [13, 41] });

      // Unchanged resize notification triggers zero redundant commits (geometryRef equality guard preserved).
      act(() => {
        resizeCallback?.();
        const pending = rafQueue.splice(0, rafQueue.length);
        for (const entry of pending) entry.callback(performance.now());
      });
      expect(onGeoA).toHaveBeenCalledTimes(1);
      expect(onGeoB).toHaveBeenCalledTimes(1);
    } finally {
      if (origOffsetParent) Object.defineProperty(HTMLElement.prototype, "offsetParent", origOffsetParent);
      else delete (HTMLElement.prototype as { offsetParent?: unknown }).offsetParent;
    }
  });

  it("restores the SVG rail when graph.rows transitions N -> 0 -> N with identical geometry", () => {
    const rafQueue: Array<{ id: number; callback: FrameRequestCallback }> = [];
    let nextRafId = 1;
    vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => {
      const id = nextRafId++;
      rafQueue.push({ id, callback });
      return id;
    });
    vi.stubGlobal("cancelAnimationFrame", (id: number) => {
      const idx = rafQueue.findIndex((entry) => entry.id === id);
      if (idx !== -1) rafQueue.splice(idx, 1);
    });
    vi.stubGlobal("ResizeObserver", class {
      observe() {}
      unobserve() {}
      disconnect() {}
    });
    vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockImplementation(function (this: HTMLElement) {
      if (this.classList.contains("trajectory-rows-column")) return 64;
      if (this.dataset.trajectoryAnchor !== undefined) return 26;
      return 0;
    });
    vi.spyOn(HTMLElement.prototype, "offsetTop", "get").mockImplementation(function (this: HTMLElement) {
      return this.dataset.trajectoryAnchor !== undefined ? Number(this.dataset.trajectoryAnchor) * 28 : 0;
    });
    const origOffsetParent = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "offsetParent");
    Object.defineProperty(HTMLElement.prototype, "offsetParent", {
      configurable: true,
      get(this: HTMLElement) {
        return this.parentElement?.closest<HTMLElement>(".relative") ?? null;
      },
    });

    const flushRaf = () => {
      act(() => {
        const pending = rafQueue.splice(0, rafQueue.length);
        for (const entry of pending) entry.callback(performance.now());
      });
    };

    try {
      const populated: TrajectoryGraph = {
        rows: [makeRow("r0", 0), makeRow("r1", 1)],
        branches: [],
        maxLane: 0,
        hasBranches: false,
        stats: { commands: 0, inspects: 2, subagents: 0, edits: 0, totalAdded: 0, totalDeleted: 0, other: 0 },
      };
      const empty: TrajectoryGraph = {
        rows: [],
        branches: [],
        maxLane: 0,
        hasBranches: false,
        stats: { commands: 0, inspects: 0, subagents: 0, edits: 0, totalAdded: 0, totalDeleted: 0, other: 0 },
      };
      const onGeometryChange = vi.fn();
      const emptyMap = new Map();

      const view = render(
        <TrajectoryTimeline graph={populated} active={false} stopped={false} hasBodyBelow={false} fileEditDisplayMode="summary" mcpPresetsByName={emptyMap} onGeometryChange={onGeometryChange} />,
      );
      flushRaf();
      expect(view.container.querySelector('[data-testid="trajectory-graph-svg"]')).toBeInTheDocument();
      expect(onGeometryChange).toHaveBeenCalledTimes(1);

      // Transition N -> 0 unmounts MeasuredTrajectoryRail and clears cached geometryRef.
      view.rerender(
        <TrajectoryTimeline graph={empty} active={false} stopped={false} hasBodyBelow={false} fileEditDisplayMode="summary" mcpPresetsByName={emptyMap} onGeometryChange={onGeometryChange} />,
      );
      flushRaf();
      expect(view.container.querySelector('[data-testid="trajectory-graph-svg"]')).toBeNull();

      // Repopulating 0 -> N with identical geometry must re-apply rail geometry and mount the SVG rail.
      view.rerender(
        <TrajectoryTimeline graph={populated} active={false} stopped={false} hasBodyBelow={false} fileEditDisplayMode="summary" mcpPresetsByName={emptyMap} onGeometryChange={onGeometryChange} />,
      );
      flushRaf();
      expect(view.container.querySelector('[data-testid="trajectory-graph-svg"]')).toBeInTheDocument();
      expect(onGeometryChange).toHaveBeenCalledTimes(2);
    } finally {
      if (origOffsetParent) Object.defineProperty(HTMLElement.prototype, "offsetParent", origOffsetParent);
      else delete (HTMLElement.prototype as { offsetParent?: unknown }).offsetParent;
    }
  });

  it("continues from the true frontier when interrupting pending (progress=null) and in-flight (progress=0.5) WAAPI animations", () => {
    Object.defineProperty(window, "matchMedia", {
      configurable: true,
      value: () => ({
        matches: false,
        media: "(prefers-reduced-motion: reduce)",
        addEventListener: () => {},
        removeEventListener: () => {},
      }),
    });
    const getTotalLengthSpy = vi.fn(() => {
      throw new Error("SVGPathElement.getTotalLength() must not be called");
    });
    pathProto.getTotalLength = getTotalLengthSpy;

    let currentPlayState: AnimationPlayState = "running";
    let currentProgress: number | null = null;
    const calls: Array<{ kind: string; d: string; keyframes: Keyframe[]; cancel: ReturnType<typeof vi.fn> }> = [];
    pathProto.animate = function (this: SVGElement, keyframes: Keyframe[] | PropertyIndexedKeyframes | null) {
      const cancel = vi.fn();
      calls.push({
        kind: this.dataset.trajectoryStroke ?? "comet",
        d: this.getAttribute("d") ?? "",
        keyframes: Array.isArray(keyframes) ? keyframes : [],
        cancel,
      });
      return {
        get playState() {
          return currentPlayState;
        },
        effect: {
          getComputedTiming: () => ({ progress: currentProgress }),
        },
        cancel,
      } as unknown as Animation;
    };

    const r0 = makeRow("r0", 0);
    const r1 = makeRow("r1", 1);
    const r2 = makeRow("r2", 2);
    const r3 = makeRow("r3", 3);

    // 1. Initial mount starts a trunk animation (startOffset = 1) that is still pending (progress = null).
    currentPlayState = "running";
    currentProgress = null;
    const view = render(
      <TrajectoryGraphRail rows={[r0]} branches={[]} maxLane={0} geometry={{ height: 32, rowY: [14] }} active stopped={false} hasBodyBelow={false} />,
    );
    const trunk0 = calls.find((c) => c.kind === "trunk")!;
    expect(parseFloat(String(trunk0.keyframes[0]?.strokeDashoffset))).toBeCloseTo(1, 3);

    // 2. Interrupt while still pending (progress = null): must NOT snap r0 to 100%; frontier stays at 0 (offset = 1).
    calls.length = 0;
    view.rerender(
      <TrajectoryGraphRail rows={[r0, r1]} branches={[]} maxLane={0} geometry={{ height: 60, rowY: [14, 42] }} active stopped={false} hasBodyBelow={false} />,
    );
    const trunk1 = calls.find((c) => c.kind === "trunk")!;
    const len1 = estimateSvgPathLength(trunk1.d);
    expect(trunk0.cancel).toHaveBeenCalledTimes(1);
    expect(parseFloat(String(trunk1.keyframes[0]?.strokeDashoffset))).toBeCloseTo(1, 3);

    // 3. Interrupt halfway through trunk1 (progress = 0.5): frontier is at 0.5 * len1, so offset = 1 - (0.5 * len1) / len2.
    currentProgress = 0.5;
    calls.length = 0;
    view.rerender(
      <TrajectoryGraphRail rows={[r0, r1, r2]} branches={[]} maxLane={0} geometry={{ height: 90, rowY: [14, 42, 70] }} active stopped={false} hasBodyBelow={false} />,
    );
    const trunk2 = calls.find((c) => c.kind === "trunk")!;
    const len2 = estimateSvgPathLength(trunk2.d);
    const expectedFromAfterHalf = len1 * 0.5;
    expect(trunk1.cancel).toHaveBeenCalledTimes(1);
    expect(parseFloat(String(trunk2.keyframes[0]?.strokeDashoffset))).toBeCloseTo(1 - expectedFromAfterHalf / len2, 3);

    // 4. Interrupt trunk2 while trunk2 is pending (progress = null): frontier stays at expectedFromAfterHalf, not len2.
    currentProgress = null;
    calls.length = 0;
    view.rerender(
      <TrajectoryGraphRail rows={[r0, r1, r2, r3]} branches={[]} maxLane={0} geometry={{ height: 120, rowY: [14, 42, 70, 98] }} active stopped={false} hasBodyBelow={false} />,
    );
    const trunk3 = calls.find((c) => c.kind === "trunk")!;
    const len3 = estimateSvgPathLength(trunk3.d);
    expect(trunk2.cancel).toHaveBeenCalledTimes(1);
    expect(parseFloat(String(trunk3.keyframes[0]?.strokeDashoffset))).toBeCloseTo(1 - expectedFromAfterHalf / len3, 3);
    expect(getTotalLengthSpy).not.toHaveBeenCalled();
  });
});
