import { render } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { TrajectoryGraphRail } from "@/components/thread/activity/TrajectoryGraphRail";
import type { TrajectoryBranchEdge, TrajectoryRow } from "@/components/thread/activity/trajectory-graph-model";

const makeRow = (id: string, index: number, overrides: Partial<TrajectoryRow> = {}): TrajectoryRow => ({
  id, index, kind: "inspect", lane: 0, status: "done",
  payload: { type: "trace-line", line: `read_file(${id})`, status: "done" },
  ...overrides,
});

function approxLength(d: string): number {
  const nums = d.match(/-?\d+(?:\.\d+)?/g)?.map(Number) ?? [];
  let total = 0;
  for (let i = 2; i < nums.length; i += 2) total += Math.hypot(nums[i] - nums[i - 2], nums[i + 1] - nums[i - 1]);
  return total;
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
    pathProto.getTotalLength = function (this: SVGElement) {
      return approxLength(this.getAttribute("d") ?? "");
    };
    const calls: Array<{ kind: string; keyframes: Keyframe[]; options: KeyframeAnimationOptions }> = [];
    pathProto.animate = function (this: SVGElement, keyframes: Keyframe[] | PropertyIndexedKeyframes | null, options?: number | KeyframeAnimationOptions) {
      const kind = this.dataset.trajectoryStroke ?? "comet";
      calls.push({
        kind,
        keyframes: Array.isArray(keyframes) ? keyframes : [],
        options: typeof options === "object" && options ? options : {},
      });
      return { playState: "finished", cancel: vi.fn() } as unknown as Animation;
    };
    return calls;
  }

  it("grows only newly appended trunk and merge spans while skipping layout-only resizes", () => {
    const calls = setupEnv(false);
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
    const len1 = parseFloat(String(initialTrunk.keyframes[0]?.strokeDashoffset));
    expect(len1).toBeGreaterThan(0);

    // Live append: trunk animates only (len2 - len1), side node waits causally for its fork curve.
    calls.length = 0;
    view.rerender(
      <TrajectoryGraphRail rows={[r0, r1, r2]} branches={[openEdge]} maxLane={1} geometry={{ height: 84, rowY: [14, 40, 66] }} active stopped={false} hasBodyBelow={false} />,
    );
    const liveTrunk = calls.find((c) => c.kind === "trunk")!;
    const liveDelta = parseFloat(String(liveTrunk.keyframes[0]?.strokeDashoffset));
    const trunkTotal = parseFloat(String(liveTrunk.keyframes[0]?.strokeDasharray));
    expect(liveDelta).toBeGreaterThan(0);
    expect(liveDelta).toBeCloseTo(trunkTotal - len1, 0);
    const sideNode = view.container.querySelector('[data-trajectory-node="r2"] .trajectory-node-grow') as HTMLElement;
    expect(parseInt(sideNode.style.animationDelay, 10)).toBeGreaterThan(100);
    const forkCall = calls.find((c) => c.kind === "parallel")!;
    const forkLen = parseFloat(String(forkCall.keyframes[0]?.strokeDashoffset));

    // Live merge: animates only the new merge S-curve after the already-drawn fork prefix.
    calls.length = 0;
    const mergedEdge: TrajectoryBranchEdge = { ...openEdge, toRow: 2, outcome: "merged" };
    view.rerender(
      <TrajectoryGraphRail rows={[r0, r1, { ...r2, status: "done" }]} branches={[mergedEdge]} maxLane={1} geometry={{ height: 96, rowY: [14, 40, 66] }} active stopped={false} hasBodyBelow={false} />,
    );
    const mergeCall = calls.find((c) => c.kind === "parallel")!;
    const mergeDelta = parseFloat(String(mergeCall.keyframes[0]?.strokeDashoffset));
    const mergedTotal = parseFloat(String(mergeCall.keyframes[0]?.strokeDasharray));
    expect(mergeDelta).toBeGreaterThan(0);
    expect(mergeDelta).toBeCloseTo(mergedTotal - forkLen, 0);

    // Layout-only resize (same rows & topology, drawer opened): zero stroke re-animations.
    calls.length = 0;
    view.rerender(
      <TrajectoryGraphRail rows={[r0, r1, { ...r2, status: "done" }]} branches={[mergedEdge]} maxLane={1} geometry={{ height: 240, rowY: [14, 184, 210] }} active stopped={false} hasBodyBelow={false} />,
    );
    expect(calls).toHaveLength(0);
  });

  it("skips stroke animations and delays under prefers-reduced-motion", () => {
    const calls = setupEnv(true);
    const view = render(
      <TrajectoryGraphRail rows={[makeRow("r0", 0), makeRow("r1", 1)]} branches={[]} maxLane={0} geometry={{ height: 60, rowY: [14, 40] }} active stopped={false} hasBodyBelow={false} />,
    );
    expect(calls).toHaveLength(0);
    const node = view.container.querySelector('[data-trajectory-node="r1"] .trajectory-node-grow') as HTMLElement;
    expect(node.style.animationDelay).toBe("0ms");
  });
});
