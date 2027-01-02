import { act, render, cleanup, fireEvent, screen, within, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { TrajectoryGraphRail, type MeasuredTrajectoryGeometry } from "@/components/thread/activity/TrajectoryGraphRail";
import { TrajectoryTimeline } from "@/components/thread/activity/TrajectoryTimeline";
import type { TrajectoryBranchEdge, TrajectoryGraph, TrajectoryRow } from "@/components/thread/activity/trajectory-graph-model";
import userEvent, { PointerEventsCheckLevel } from "@testing-library/user-event";
import { FileCode2 } from "@/icons";
import { ActivityStep } from "@/components/thread/activity/ActivityStep";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { McpActivityIcon } from "@/components/thread/activity/McpActivityIcon";
import { McpCatalogContext } from "@/hooks/useMcpPresetCatalog";
import { ThemeProvider } from "@/hooks/useTheme";
import { getToolsCatalog } from "@/lib/tools-catalog-cache";
import { ReasoningRow } from "@/components/thread/activity/ReasoningRow";
import { useState } from "react";
import { ThinkingReasoningShell } from "@/components/thread/activity/ThinkingReasoningShell";
import { createGraphSimulation, updateGraphSimulation, advanceGraphSimulation, startGraphSettlement } from "@/lib/context-graph-layout";
import { createGraphPresentation } from "@/components/thread/graph-presentation";
import type { ContextGraph, ContextSnapshot } from "@/lib/types";
import { ContextInspector } from "@/components/thread/ContextInspector";

describe("trajectory-growth", () => {
  const makeRow = (id: string, index: number, overrides: Partial<TrajectoryRow> = {}): TrajectoryRow => ({
    id, index, kind: "inspect", lane: 0, status: "done",
    payload: { type: "trace-line", line: `read_file(${id})`, status: "done" },
    ...overrides,
  });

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

    it("curves a background task back to the trunk below its fork without another row", () => {
      setupEnv();
      const row = makeRow("audit", 0, { kind: "subagent-fork", lane: 1 });
      const edge: TrajectoryBranchEdge = {
        id: "audit", lane: 1, color: "brand", kind: "async", fromRow: 0, toRow: null, outcome: "open",
      };
      const rail = (branch: TrajectoryBranchEdge) => (
        <TrajectoryGraphRail rows={[row]} branches={[branch]} maxLane={1} geometry={{ height: 26, rowY: [13] }} active stopped={false} hasBodyBelow={false} />
      );
      const view = render(rail(edge));
      expect(view.container.querySelector(".trajectory-shimmer-enter")).not.toBeNull();
      view.rerender(rail({ ...edge, outcome: "merged", toRow: 0, joinAfterRow: 0 }));
      expect(view.container.querySelector(".trajectory-shimmer-enter")).toBeNull();
      const path = view.container.querySelector('[data-trajectory-stroke="async"]')!.getAttribute("d")!;
      const [x, y] = path.split(" ").slice(-2).map(Number);
      expect(x).toBe(9);
      expect(y).toBeGreaterThan(13);
      expect(y).toBeLessThan(26);
    });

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

        expect(events).toEqual([]);
        expect(rafQueue).toHaveLength(1);
        expect(resizeObserverCreations).toBe(1);

        act(() => {
          const pending = rafQueue.splice(0, rafQueue.length);
          for (const entry of pending) entry.callback(performance.now());
        });

        const firstCommitIdx = events.findIndex((entry) => entry.startsWith("commit:"));
        const lastReadIdx = events.map((entry, idx) => (entry.startsWith("read:") ? idx : -1)).reduce((a, b) => Math.max(a, b), -1);
        expect(firstCommitIdx).toBeGreaterThan(lastReadIdx);
        expect(onGeoA).toHaveBeenCalledTimes(1);
        expect(onGeoB).toHaveBeenCalledTimes(1);
        expect(onGeoA.mock.calls[0][0]).toEqual({ height: 64, rowY: [13, 41] });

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

        view.rerender(
          <TrajectoryTimeline graph={empty} active={false} stopped={false} hasBodyBelow={false} fileEditDisplayMode="summary" mcpPresetsByName={emptyMap} onGeometryChange={onGeometryChange} />,
        );
        flushRaf();
        expect(view.container.querySelector('[data-testid="trajectory-graph-svg"]')).toBeNull();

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

      currentPlayState = "running";
      currentProgress = null;
      const view = render(
        <TrajectoryGraphRail rows={[r0]} branches={[]} maxLane={0} geometry={{ height: 32, rowY: [14] }} active stopped={false} hasBodyBelow={false} />,
      );
      const trunk0 = calls.find((c) => c.kind === "trunk")!;
      expect(parseFloat(String(trunk0.keyframes[0]?.strokeDashoffset))).toBeCloseTo(1, 3);

      calls.length = 0;
      view.rerender(
        <TrajectoryGraphRail rows={[r0, r1]} branches={[]} maxLane={0} geometry={{ height: 60, rowY: [14, 42] }} active stopped={false} hasBodyBelow={false} />,
      );
      const trunk1 = calls.find((c) => c.kind === "trunk")!;
      const len1 = estimateSvgPathLength(trunk1.d);
      expect(trunk0.cancel).toHaveBeenCalledTimes(1);
      expect(parseFloat(String(trunk1.keyframes[0]?.strokeDashoffset))).toBeCloseTo(1, 3);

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
});

describe("activity-step", () => {
  afterEach(() => {
    cleanup();
    vi.useRealTimers();
  });

  it("animates a running label with details and keeps the completed activity readable", () => {
    const { rerender } = render(<ActivityStep label="Running Blender" detail="--json project new" active />);

    expect(screen.getByText("Running Blender")).toHaveAttribute("data-sheen-text", "Running Blender");
    expect(screen.getByLabelText("Running Blender, --json project new")).toHaveTextContent("--json project new");

    rerender(<ActivityStep label="Used Blender" detail="--json project new" />);

    expect(screen.getByText("Used Blender")).toHaveClass("text-muted-foreground");
    expect(screen.getByLabelText("Used Blender, --json project new")).toHaveTextContent("Used Blender");
  });

  it("keeps truncated activity details available on keyboard focus", async () => {
    render(<ActivityStep label="Used Blender" detail="--json project new" />);
    const detail = screen.getByText("--json project new");
    Object.defineProperties(detail, {
      scrollWidth: { value: 240 },
      clientWidth: { value: 80 },
    });

    await userEvent.setup({ pointerEventsCheck: PointerEventsCheckLevel.Never }).tab();

    expect(screen.getByLabelText("Used Blender, --json project new")).toHaveFocus();
    const tooltip = await screen.findByRole("tooltip");
    expect(within(tooltip).getByText(/Used Blender/)).toHaveTextContent("--json project new");
  });

  it("does not dismiss a nested path hint when the activity line fits", () => {
    vi.useFakeTimers();
    render(<ActivityStep label="Edited" target={
      <Tooltip delayDuration={800}>
        <TooltipTrigger>verify.py</TooltipTrigger>
        <TooltipContent>src/verify.py</TooltipContent>
      </Tooltip>
    } />);

    fireEvent.pointerMove(screen.getByText("verify.py"), { pointerType: "mouse" });
    act(() => vi.advanceTimersByTime(800));
    expect(screen.getByRole("tooltip")).toHaveTextContent("src/verify.py");
    act(() => vi.advanceTimersByTime(100));
    expect(screen.getByRole("tooltip")).toHaveTextContent("src/verify.py");
  });

  it("describes a named operation marker on keyboard focus before the file action", async () => {
    render(<ActivityStep icon={FileCode2} markerLabel="Created" label={<button>src/app.tsx</button>} />);

    await userEvent.setup({ pointerEventsCheck: PointerEventsCheckLevel.Never }).tab();

    const marker = screen.getByRole("img", { name: "Created" });
    expect(marker).toHaveFocus();
    expect(marker.closest('[aria-hidden="true"]')).toBeNull();
    expect(screen.getByRole("tooltip")).toHaveTextContent("Created");

    await userEvent.setup({ pointerEventsCheck: PointerEventsCheckLevel.Never }).tab();
    expect(screen.getByRole("button", { name: "src/app.tsx" })).toHaveFocus();
  });

  it("uses the shared hover delay for a named operation marker", () => {
    vi.useFakeTimers();
    render(<ActivityStep icon={FileCode2} markerLabel="Created" label={<span>src/app.tsx</span>} />);
    const marker = screen.getByRole("img", { name: "Created" });

    fireEvent.pointerMove(marker, { pointerType: "mouse" });
    act(() => vi.advanceTimersByTime(899));
    expect(screen.queryByRole("tooltip")).not.toBeInTheDocument();
    act(() => vi.advanceTimersByTime(1));
    expect(screen.getByRole("tooltip")).toHaveTextContent("Created");
  });
});

describe("mcp-activity-icon", () => {
  it("selects a themed mark, skips failed URLs within a gateway, and retries on a later visit", () => {
    const first = getToolsCatalog({}, "token");
    const second = getToolsCatalog({}, "token");
    const neutral = "https://docs.example/neutral.png";
    const dark = "https://docs.example/dark.png";
    const view = (scope: typeof first) => <McpCatalogContext.Provider value={scope}><ThemeProvider theme="dark">
      <McpActivityIcon name="docs" icons={[{ src: neutral }, { src: dark, theme: "dark" }]}
        toolIcons={[{ src: "https://docs.example/light.png", theme: "light" }, { src: "https://docs.example/tool.png" }]} />
    </ThemeProvider></McpCatalogContext.Provider>;
    const row = render(view(first));
    const img = () => row.container.querySelector("img")!;
    const tool = "https://docs.example/tool.png";
    expect(img()).toHaveAttribute("src", tool);
    fireEvent.error(img());
    expect(img()).toHaveAttribute("src", dark);
    fireEvent.error(img());
    expect(img()).toHaveAttribute("src", neutral);
    fireEvent.error(img());
    expect(row.container.querySelector('[data-product-icon="mcp"]')).toBeInTheDocument();
    row.rerender(view(second));
    expect(img()).toHaveAttribute("src", tool);
    row.rerender(view(first));
    expect(row.container.querySelector('[data-product-icon="mcp"]')).toBeInTheDocument();
    const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 60_001);
    try {
      row.rerender(view(first));
      expect(img()).toHaveAttribute("src", tool);
    } finally {
      clock.mockRestore();
    }
  });
});

describe("reasoning-row", () => {
  it("shows clipped reasoning in the shared tooltip on hover and keyboard focus", async () => {
    const user = userEvent.setup({ pointerEventsCheck: PointerEventsCheckLevel.Never });
    const text = 'The user is saying "hi" again. I should respond in Chinese, concisely and in a friendly manner.';
    const { container } = render(<ReasoningRow text={text} streaming={false} />);
    const line = screen.getByTestId("activity-line");

    const clippedLabel = line.querySelector(".truncate") as HTMLElement;
    Object.defineProperties(clippedLabel, {
      clientWidth: { value: 100 },
      scrollWidth: { value: 200 },
    });

    expect(container.querySelector("[title]")).toBeNull();
    await user.hover(line);
    expect(await screen.findByRole("tooltip")).toHaveTextContent(text);
    await user.unhover(line);
    await user.tab();
    expect(line).toHaveFocus();
    expect(await screen.findByRole("tooltip")).toHaveTextContent(text);
    await user.keyboard("{Escape}");
    expect(screen.queryByRole("tooltip")).not.toBeInTheDocument();
  });

  it("bounds reasoning text without repainting a truncated label and keeps the complete tooltip current", async () => {
    const user = userEvent.setup({ pointerEventsCheck: PointerEventsCheckLevel.Never });
    const text = "A long reasoning paragraph. ".repeat(2_000) + "original tail";
    const { container, rerender } = render(<ReasoningRow text={text} streaming />);
    const line = screen.getByTestId("activity-line");

    expect(line.textContent).toBe(text.slice(0, 512) + "…");
    expect(container.querySelector("[data-sheen-text]")).toBeNull();
    expect(screen.getByTestId("activity-reasoning-marker")).toHaveAttribute("data-state", "thinking");
    expect(screen.queryByRole("tooltip")).not.toBeInTheDocument();

    await user.tab();
    expect(line).toHaveFocus();
    expect(await screen.findByRole("tooltip")).toHaveTextContent(text);
    rerender(<ReasoningRow text={text + " latest tail"} streaming />);
    expect(screen.getByRole("tooltip")).toHaveTextContent(text + " latest tail");
    await user.keyboard("{Escape}");
    expect(screen.queryByRole("tooltip")).not.toBeInTheDocument();
    expect(line.textContent).toBe(text.slice(0, 512) + "…");
  });

  it("uses the motion-safe loading ring while streaming and an editorial bar when done", () => {
    const { rerender } = render(<ReasoningRow text="Working" streaming />);
    const streamingMarker = screen.getByTestId("activity-reasoning-marker");
    expect(streamingMarker).toHaveAttribute("data-state", "thinking");
    expect(streamingMarker.querySelector(".loading-ring-arc")).toBeInTheDocument();
    expect(streamingMarker).not.toHaveClass("animate-spin");

    rerender(<ReasoningRow text="Working" streaming={false} />);
    const doneMarker = screen.getByTestId("activity-reasoning-marker");
    expect(doneMarker).toHaveAttribute("data-state", "done");
    expect(doneMarker.querySelector(".loading-ring-arc")).toBeNull();
    expect(doneMarker).not.toHaveClass("animate-spin");
  });

  it("keeps the existing text animation for short active reasoning", () => {
    const { container } = render(<ReasoningRow text="Short active reasoning" streaming />);
    expect(container.querySelector("[data-sheen-text]")).toHaveAttribute("data-sheen-text", "Short active reasoning");
  });

  it("does not split a surrogate pair at the reasoning preview boundary", () => {
    render(<ReasoningRow text={"x".repeat(511) + "🚀 tail"} streaming />);
    expect(screen.getByTestId("activity-line").textContent).toBe("x".repeat(511) + "…");
  });

  it("expands and collapses full reasoning text beyond 512 characters on click", async () => {
    const user = userEvent.setup({ pointerEventsCheck: PointerEventsCheckLevel.Never });
    const text = "Step detail. ".repeat(60) + "Final verification note.";
    render(<ReasoningRow text={text} streaming={false} />);

    const toggle = screen.getByTestId("reasoning-row-toggle");
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByTestId("reasoning-row-content")).not.toBeInTheDocument();

    await user.click(toggle);
    expect(toggle).toHaveAttribute("aria-expanded", "true");
    expect(screen.getByTestId("reasoning-row-content")).toHaveTextContent("Final verification note.");

    await user.click(toggle);
    expect(toggle).toHaveAttribute("aria-expanded", "false");
  });
});

describe("thinking-reasoning-shell", () => {
  function renderShell(expanded: boolean) {
    return render(
      <ThinkingReasoningShell
        active={false}
        expanded={expanded}
        label="Thought"
        onToggle={vi.fn()}
      >
        <button type="button">Hidden action</button>
      </ThinkingReasoningShell>,
    );
  }

  describe("ThinkingReasoningShell", () => {
    it("keeps the same header and content layout when live activity completes", () => {
      const shell = (active: boolean) => (
        <ThinkingReasoningShell active={active} expanded label={active ? "Working" : "Worked"}
          collapseLabel="Collapse activity details" onToggle={vi.fn()}>
          <p>A processing step</p>
        </ThinkingReasoningShell>
      );
      const view = render(shell(true));
      const button = screen.getByRole("button", { name: "Working, Collapse activity details" });
      const content = screen.getByTestId("agent-activity-content");
      const headerClass = button.className;
      const contentClass = content.className;
      const activitySvg = button.querySelector("svg");
      expect(activitySvg).toHaveAttribute("data-icon", "trajectory-mini-graph");
      expect(activitySvg?.querySelector("circle.trajectory-node-pulse")).toBeInTheDocument();
      expect(screen.getByText("Working")).toHaveAttribute("data-sheen-text", "Working");
      expect(view.container.firstElementChild).toHaveAttribute("data-state", "thinking");

      view.rerender(shell(false));

      expect(screen.getByRole("button", { name: "Worked, Collapse activity details" })).toBe(button);
      expect(button.querySelector("circle.trajectory-node-pulse")).toBeNull();
      expect(view.container.firstElementChild).toHaveAttribute("data-state", "done");
      expect(screen.getByText("Worked")).toHaveClass("text-foreground/80");
      expect(screen.getByText("Worked")).not.toHaveAttribute("data-sheen-text");
      expect(button.className).toBe(headerClass);
      expect(screen.getByTestId("agent-activity-content")).toBe(content);
      expect(content.className).toBe(contentClass);
    });

    it("aligns the waiting status with the disclosure shown when details arrive", () => {
      const shell = (hasDetails: boolean) => (
        <ThinkingReasoningShell active expanded hasDetails={hasDetails} label="Working"
          onToggle={vi.fn()}><p>A processing step</p></ThinkingReasoningShell>
      );
      const view = render(shell(false));
      const status = screen.getByRole("status", { name: "Working" });
      expect(status).toHaveClass("touch-target", "h-7", "px-1.5");
      expect(status.querySelector("svg")).toHaveAttribute("data-icon", "trajectory-mini-graph");
      expect(screen.getByText("Working")).toHaveAttribute("data-sheen-text", "Working");
      expect(screen.queryByRole("button")).not.toBeInTheDocument();

      view.rerender(shell(true));
      expect(screen.getByRole("button", { name: "Working" })).toHaveClass(...status.classList);
      expect(screen.getByText("Working")).toHaveAttribute("data-sheen-text", "Working");
    });

    it("mounts details on first expansion and preserves their state across folding", () => {
      const mounted = vi.fn();
      function Details() {
        const [count, setCount] = useState(() => { mounted(); return 0; });
        return <button onClick={() => setCount(count + 1)}>Count {count}</button>;
      }
      const shell = (expanded: boolean) => (
        <ThinkingReasoningShell active={false} expanded={expanded} label="Thought"
          onToggle={() => {}}><Details /></ThinkingReasoningShell>
      );
      const view = render(shell(false));
      expect(mounted).toHaveBeenCalledTimes(0);
      view.rerender(shell(true));
      fireEvent.click(screen.getByText("Count 0"));
      view.rerender(shell(false));
      view.rerender(shell(true));
      expect(screen.getByRole("button", { name: "Count 1" })).toBeVisible();
      expect(mounted).toHaveBeenCalledTimes(1);
    });
    it("makes collapsed descendants inert as well as visually hidden", () => {
      const { rerender } = renderShell(false);
      const disclosure = screen.getByRole("button", { name: "Thought" });
      const collapsible = disclosure.parentElement?.nextElementSibling;

      expect(collapsible).toHaveAttribute("inert");
      expect(collapsible).toHaveAttribute("aria-hidden", "true");

      rerender(
        <ThinkingReasoningShell
          active={false}
          expanded
          label="Thought"
          onToggle={vi.fn()}
        >
          <button type="button">Hidden action</button>
        </ThinkingReasoningShell>,
      );

      const expandedCollapsible = disclosure.parentElement?.nextElementSibling;
      expect(expandedCollapsible).not.toHaveAttribute("inert");
      expect(expandedCollapsible).toHaveAttribute("aria-hidden", "false");
    });

    it("auto-follows live overflow smoothly to the bottom, pauses when the user scrolls up, and resumes at the bottom", () => {
      let now = 0;
      let nextId = 1;
      const queued = new Map<number, FrameRequestCallback>();
      const rafSpy = vi.spyOn(globalThis, "requestAnimationFrame").mockImplementation((cb) => {
        const id = nextId++;
        queued.set(id, cb);
        return id;
      });
      const cafSpy = vi.spyOn(globalThis, "cancelAnimationFrame").mockImplementation((id) => {
        queued.delete(id);
      });
      const stepFrames = (count: number) => {
        for (let i = 0; i < count && queued.size > 0; i += 1) {
          now += 16;
          const batch = [...queued.values()];
          queued.clear();
          act(() => {
            for (const cb of batch) cb(now);
          });
        }
      };

      try {
        const renderLive = (count: number, active = true) => (
          <ThinkingReasoningShell active={active} expanded label={active ? "Working" : "Worked"} onToggle={vi.fn()}>
            {Array.from({ length: count }, (_, index) => <div key={index}>Step {index + 1}</div>)}
          </ThinkingReasoningShell>
        );

        const view = render(renderLive(12, true));
        const scrollport = view.container.querySelector(".trajectory-shell-scrollport") as HTMLDivElement;
        expect(scrollport).toBeTruthy();

        let mockScrollHeight = 600;
        Object.defineProperty(scrollport, "clientHeight", { configurable: true, get: () => 300 });
        Object.defineProperty(scrollport, "scrollHeight", { configurable: true, get: () => mockScrollHeight });

        mockScrollHeight = 660;
        view.rerender(renderLive(14, true));
        stepFrames(1);
        expect(scrollport.scrollTop).toBeGreaterThan(0);
        expect(scrollport.scrollTop).toBeLessThan(360);
        stepFrames(40);
        expect(scrollport.scrollTop).toBe(360);

        scrollport.scrollTop = 40;
        fireEvent.scroll(scrollport);
        mockScrollHeight = 760;
        view.rerender(renderLive(16, true));
        stepFrames(40);
        expect(scrollport.scrollTop).toBe(40);

        scrollport.scrollTop = 450;
        fireEvent.scroll(scrollport);
        mockScrollHeight = 840;
        view.rerender(renderLive(18, true));
        stepFrames(40);
        expect(scrollport.scrollTop).toBe(540);

        mockScrollHeight = 880;
        view.rerender(renderLive(19, false));
        stepFrames(40);
        expect(scrollport.scrollTop).toBe(580);
      } finally {
        rafSpy.mockRestore();
        cafSpy.mockRestore();
      }
    });

    it("contains vertical overscroll only while expanded with overflow and forwards wheel input on the rail", () => {
      const shell = (expanded: boolean, count: number) => (
        <ThinkingReasoningShell active={false} expanded={expanded} label="Worked" onToggle={vi.fn()}>
          {Array.from({ length: count }, (_, i) => <div key={i}>Step {i + 1}</div>)}
        </ThinkingReasoningShell>
      );
      const view = render(shell(true, 4));
      const scrollport = view.container.querySelector(".trajectory-shell-scrollport") as HTMLDivElement;
      let mockScrollHeight = 120;
      Object.defineProperty(scrollport, "clientHeight", { configurable: true, get: () => 300 });
      Object.defineProperty(scrollport, "scrollHeight", { configurable: true, get: () => mockScrollHeight });

      view.rerender(shell(true, 5));
      expect(scrollport).not.toHaveClass("overscroll-y-contain");

      mockScrollHeight = 720;
      scrollport.scrollTop = 200;
      view.rerender(shell(true, 20));
      expect(scrollport).toHaveClass("overscroll-y-contain");

      const wheel = new WheelEvent("wheel", { bubbles: true, cancelable: true, deltaY: -80 });
      act(() => { screen.getByTestId("trajectory-scroll-rail").dispatchEvent(wheel); });
      expect(wheel.defaultPrevented).toBe(true);
      expect(scrollport.scrollTop).toBe(120);

      view.rerender(shell(false, 20));
      expect(scrollport).not.toHaveClass("overscroll-y-contain");
    });

    it("omits aria-live on the header button and announces verb transitions in a dedicated sr-only live region without 1s timer spam", () => {
      vi.useFakeTimers();
      try {
        let verb = "Thinking";
        const renderClocked = () => (
          <ThinkingReasoningShell
            active
            clockActive
            expanded={false}
            resolveHeader={(nowMs) => ({
              label: verb,
              announcement: verb,
              elapsed: { text: `${Math.max(1, Math.floor((nowMs - startMs) / 1000))}s`, ms: nowMs - startMs },
            })}
            onToggle={vi.fn()}
          >
            <div>Step</div>
          </ThinkingReasoningShell>
        );
        const startMs = Date.now();
        const view = render(renderClocked());
        const button = screen.getByRole("button");
        expect(button).not.toHaveAttribute("aria-live");

        const liveRegion = view.container.querySelector<HTMLElement>('.sr-only[aria-live="polite"]')!;
        expect(liveRegion).toBeInTheDocument();
        expect(liveRegion).toHaveTextContent("");

        act(() => { vi.advanceTimersByTime(3_000); });
        expect(liveRegion).toHaveTextContent("");

        verb = "Running command";
        view.rerender(renderClocked());
        expect(liveRegion).toHaveTextContent("Running command");
      } finally {
        vi.useRealTimers();
      }
    });

    it("pauses live auto-follow when the user drags TrajectoryScrollRail", () => {
      let now = 0;
      let nextId = 1;
      const queued = new Map<number, FrameRequestCallback>();
      const rafSpy = vi.spyOn(globalThis, "requestAnimationFrame").mockImplementation((cb) => {
        const id = nextId++;
        queued.set(id, cb);
        return id;
      });
      const cafSpy = vi.spyOn(globalThis, "cancelAnimationFrame").mockImplementation((id) => {
        queued.delete(id);
      });
      const stepFrames = (count: number) => {
        for (let i = 0; i < count && queued.size > 0; i += 1) {
          now += 16;
          const batch = [...queued.values()];
          queued.clear();
          act(() => {
            for (const cb of batch) cb(now);
          });
        }
      };

      try {
        const renderLive = (count: number) => (
          <ThinkingReasoningShell active expanded label="Working" onToggle={vi.fn()}>
            {Array.from({ length: count }, (_, index) => <div key={index}>Step {index + 1}</div>)}
          </ThinkingReasoningShell>
        );
        const view = render(renderLive(12));
        const scrollport = view.container.querySelector(".trajectory-shell-scrollport") as HTMLDivElement;
        let mockScrollHeight = 600;
        Object.defineProperty(scrollport, "clientHeight", { configurable: true, get: () => 200 });
        Object.defineProperty(scrollport, "scrollHeight", { configurable: true, get: () => mockScrollHeight });

        view.rerender(renderLive(14));
        stepFrames(40);
        expect(scrollport.scrollTop).toBe(400);

        const lens = view.container.querySelector<HTMLElement>(".trajectory-scroll-lens")!;
        fireEvent.pointerDown(lens, { button: 0, pointerId: 1, clientY: 180 });
        scrollport.scrollTop = 120;
        fireEvent.scroll(scrollport);
        fireEvent.pointerUp(lens, { button: 0, pointerId: 1, clientY: 60 });

        mockScrollHeight = 820;
        view.rerender(renderLive(18));
        stepFrames(40);
        expect(scrollport.scrollTop).toBe(120);
      } finally {
        rafSpy.mockRestore();
        cafSpy.mockRestore();
      }
    });
  });
});

describe("context-graph-motion", () => {
  const first: ContextGraph = { nodes: [{ path: "a.md", name: "a.md", state: "loaded", tokens: 100 }], edges: [] };
  const next: ContextGraph = { nodes: [...first.nodes, { path: "b.md", name: "b.md", state: "discovered", tokens: 0 }],
    edges: [{ source: "a.md", target: "b.md" }] };

  describe("context graph continuity", () => {
    it("reintroduces a loaded filename when fast replay reverses its unfinished exit", () => {
      const presentation = createGraphPresentation();
      const loaded: ContextGraph = { nodes: [{ path: "loop.py", name: "loop.py", state: "loaded", tokens: 200 }], edges: [] };
      presentation.update(loaded, null);
      presentation.advance(2000, true);
      presentation.update({ nodes: [], edges: [] }, null);
      presentation.advance(200, false);
      const exiting = presentation.frame.nodes[0];
      expect(exiting.presence).toBeGreaterThan(0);
      expect(exiting.labelRemaining).toBe(0);
      presentation.update(loaded, null);
      expect(presentation.frame.nodes[0]).toBe(exiting);
      expect(exiting.labelRemaining).toBe(1600);
      presentation.advance(300, false);
      presentation.update(loaded, "loop.py");
      expect(exiting.labelRemaining).toBe(1300);
    });

    it("briefly introduces new labels without restarting existing labels on graph or focus updates", () => {
      const presentation = createGraphPresentation();
      presentation.update(first, null);
      presentation.advance(1000, false);
      expect(presentation.frame.nodes[0].labelRemaining).toBe(600);
      presentation.update(next, "a.md");
      presentation.advance(300, false);
      expect(presentation.frame.nodes.map((node) => node.labelRemaining)).toEqual([300, 0]);
      const loaded: ContextGraph = { ...next, nodes: next.nodes.map((node) => ({ ...node, state: "loaded" })) };
      presentation.update(loaded, null);
      presentation.advance(300, false);
      expect(presentation.frame.nodes.map((node) => node.labelRemaining)).toEqual([0, 1300]);
      presentation.update(loaded, "b.md");
      presentation.advance(300, false);
      expect(presentation.frame.nodes[1].labelRemaining).toBe(1000);
      presentation.update(next, null);
      expect(presentation.advance(0, true).moving).toBe(false);
      expect(presentation.frame.nodes.map((node) => node.labelRemaining)).toEqual([0, 0]);
    });

    it("retains existing particles and grows a linked node near its neighbour", () => {
      const sim = createGraphSimulation(first, new Map(), 600, 300).stop();
      const original = sim.nodes()[0];
      original.x = 100; original.y = 100; original.vx = 2;
      updateGraphSimulation(sim, next, new Map(), 600, 300);
      expect(sim.nodes()[0]).toBe(original);
      expect(original.vx).toBe(2);
      expect(Math.hypot(sim.nodes()[1].x - 100, sim.nodes()[1].y - 100)).toBeLessThan(20);
      const cache = new Map(sim.nodes().map((node) => [node.path, { x: node.x, y: node.y }]));
      updateGraphSimulation(sim, first, cache, 600, 300);
      updateGraphSimulation(sim, next, cache, 600, 300);
      expect(sim.nodes()[1].x).toBe(cache.get("b.md")!.x);
      expect(sim.nodes()[1].y).toBe(cache.get("b.md")!.y);
      sim.stop();
    });

    it("settles reduced motion in slices to the same finite layout", () => {
      const previous = new Map([["a.md", { x: 50, y: 80 }], ["b.md", { x: 150, y: 130 }]]);
      const reference = createGraphSimulation(next, previous, 600, 300).stop();
      const sliced = createGraphSimulation(next, previous, 600, 300).stop();
      reference.alpha(1).alphaTarget(0).tick(300);
      const advance = startGraphSettlement(sliced);
      expect(advance(0)).toBe(false);
      let slices = 1;
      while (!advance(0)) slices++;
      expect(slices).toBe(299);
      expect(sliced.nodes().map(({ x, y }) => ({ x, y }))).toEqual(reference.nodes().map(({ x, y }) => ({ x, y })));
      expect(sliced.nodes().every((node) => node.vx === 0 && node.vy === 0)).toBe(true);
      expect(sliced.alpha()).toBe(0);
    });

    it("reaches the same layout at slow and fast paint rates without stretching physical time", () => {
      const previous = new Map([["a.md", { x: 50, y: 80 }], ["b.md", { x: 150, y: 130 }]]);
      const simulate = (frameMs: number) => {
        const sim = createGraphSimulation(next, previous, 600, 300).stop();
        let elapsed = 0;
        while (sim.alpha() > sim.alphaMin()) {
          advanceGraphSimulation(sim, frameMs, Infinity);
          elapsed += frameMs;
        }
        return { elapsed, positions: sim.nodes().map(({ x, y }) => ({ x, y })) };
      };
      const fast = simulate(1000 / 60), slow = simulate(50);
      expect(slow.positions).toEqual(fast.positions);
      expect(Math.abs(slow.elapsed - fast.elapsed)).toBeLessThan(51);
      const bounded = createGraphSimulation(next, previous, 600, 300).stop();
      const reference = createGraphSimulation(next, previous, 600, 300).stop().tick();
      advanceGraphSimulation(bounded, 10_000, 0);
      expect(bounded.nodes().map(({ x, y }) => ({ x, y }))).toEqual(reference.nodes().map(({ x, y }) => ({ x, y })));
    });

    it("reverses an in-flight exit from its current opacity when a graph returns", () => {
      const presentation = createGraphPresentation();
      presentation.update(next, null);
      for (let index = 0; index < 20; index++) presentation.advance(1000 / 60, false);
      const node = () => presentation.frame.nodes.find((item) => item.path === "b.md")!;
      expect(node().presence).toBeGreaterThan(0.7);
      presentation.update(first, null);
      for (let index = 0; index < 8; index++) presentation.advance(1000 / 60, false);
      const fading = node().presence;
      expect(fading).toBeGreaterThan(0);
      expect(fading).toBeLessThan(0.5);
      presentation.update(next, null);
      expect(node().presence).toBe(fading);
      for (let index = 0; index < 20; index++) presentation.advance(1000 / 60, false);
      expect(node().presence).toBeGreaterThan(0.9);
      expect(presentation.frame.edges).toHaveLength(1);
    });
  });
});

describe("context-inspector", () => {
  const snapshots: ContextSnapshot[] = [
    { id: "first", contextWindowTokens: 10000, usage: { prompt_tokens: 1000 }, graph: {
      nodes: [{ path: "/a.md", name: "a.md", state: "loaded", tokens: 100 }], edges: [],
    } },
    { id: "second", contextWindowTokens: 10000, usage: { prompt_tokens: 2000, cached_tokens: 800 }, graph: {
      nodes: [{ path: "/a.md", name: "a.md", state: "loaded", tokens: 100 }, { path: "/b.md", name: "b.md", state: "discovered", tokens: 0 }],
      edges: [{ source: "/a.md", target: "/b.md" }],
    } },
  ];

  describe("Context inspector", () => {
    it("exposes graph nodes with roving tabIndex, arrow-key navigation, and path-qualified accessible labels", async () => {
      const user = userEvent.setup({ pointerEventsCheck: PointerEventsCheckLevel.Never });
      const richSnapshots: ContextSnapshot[] = [{
        id: "rich",
        contextWindowTokens: 10000,
        usage: { prompt_tokens: 2000 },
        graph: {
          nodes: [
            { path: "src/app/index.ts", name: "index.ts", state: "loaded", tokens: 100 },
            { path: "src/lib/index.ts", name: "index.ts", state: "discovered", tokens: 0 },
            { path: "README.md", name: "README.md", state: "loaded", tokens: 240 },
          ],
          edges: [{ source: "src/app/index.ts", target: "src/lib/index.ts" }],
        },
      }];
      render(<ContextInspector context={null} rounds={[]} snapshots={richSnapshots} />);
      const first = await screen.findByRole("button", { name: "src/app/index.ts, Loaded, About 100 tokens" });
      const second = screen.getByRole("button", { name: "src/lib/index.ts, Not loaded" });
      const third = screen.getByRole("button", { name: "README.md, Loaded, About 240 tokens" });

      expect(first).toHaveAttribute("tabindex", "0");
      expect(second).toHaveAttribute("tabindex", "-1");
      expect(third).toHaveAttribute("tabindex", "-1");

      act(() => first.focus());
      await user.keyboard("{ArrowRight}");
      expect(second).toHaveFocus();
      expect(second).toHaveAttribute("tabindex", "0");
      expect(first).toHaveAttribute("tabindex", "-1");

      await user.keyboard("{End}");
      expect(third).toHaveFocus();
      expect(third).toHaveAttribute("tabindex", "0");

      await user.keyboard("{Home}");
      expect(first).toHaveFocus();

      await user.keyboard("{Enter}");
      expect(await screen.findByText("About 100 tokens")).toBeVisible();
      expect(first).toHaveFocus();

      await user.keyboard("{Escape}");
      await user.tab();
      expect(screen.getByRole("button", { name: "Zoom in" })).toHaveFocus();
    });

    it("opens the selected file through the supplied preview action without loading its context", async () => {
      const open = vi.fn();
      const user = userEvent.setup({ pointerEventsCheck: PointerEventsCheckLevel.Never });
      render(<ContextInspector context={null} rounds={[]} snapshots={snapshots} onOpenFile={open} />);
      const node = await screen.findByRole("button", { name: "/a.md, Loaded, About 100 tokens" });
      await user.hover(node);
      expect(screen.queryByText("About 100 tokens")).not.toBeInTheDocument();
      await user.click(node);
      expect(await screen.findByText("About 100 tokens")).toBeVisible();
      expect(screen.getByText("/a.md")).toBeVisible();
      expect(open).not.toHaveBeenCalled();
      await user.click(screen.getByRole("button", { name: "Open file" }));
      expect(open).toHaveBeenCalledWith("/a.md");
      expect(snapshots[1].graph.nodes[1].state).toBe("discovered");
    });

    it("exposes clickable/focusable token breakdown, graph zoom controls, and direct Tab flow into node details", async () => {
      const open = vi.fn();
      const user = userEvent.setup({ pointerEventsCheck: PointerEventsCheckLevel.Never });
      render(<ContextInspector context={null} rounds={[]} snapshots={snapshots} onOpenFile={open} />);

      const meter = screen.getByRole("button", { name: "Open context usage" });
      expect(screen.getByRole("progressbar").closest("button")).toBeNull();
      act(() => meter.focus());
      expect(screen.getByText("2k / 10k")).toBeVisible();
      await user.click(meter);
      const breakdownDialog = await screen.findByRole("dialog", { name: "Context usage" });
      expect(breakdownDialog).toHaveTextContent("2k / 10k");
      expect(breakdownDialog).toHaveTextContent("40%");
      await user.keyboard("{Escape}");
      await waitFor(() => expect(screen.queryByRole("dialog", { name: "Context usage" })).not.toBeInTheDocument());

      expect(screen.getByRole("button", { name: "Zoom in" })).toBeInTheDocument();
      expect(screen.getByRole("button", { name: "Zoom out" })).toBeInTheDocument();
      expect(screen.getByRole("button", { name: "Reset zoom" })).toBeInTheDocument();

      const firstNode = await screen.findByRole("button", { name: "/a.md, Loaded, About 100 tokens" });
      act(() => firstNode.focus());
      await user.keyboard("{Enter}");
      const openButton = await screen.findByRole("button", { name: "Open file" });
      expect(screen.getByText("/a.md")).toBeVisible();
      await user.tab();
      expect(openButton).toHaveFocus();
      await user.tab({ shift: true });
      expect(firstNode).toHaveFocus();
      await user.tab();
      expect(openButton).toHaveFocus();
      await user.tab();
      expect(screen.getByRole("button", { name: "Zoom in" })).toHaveFocus();
    });
  });


  it("stops playback at compaction and shows the new baseline", async () => {
    const { rerender } = render(<ContextInspector context={null} rounds={[]} snapshots={snapshots} />);
    fireEvent.click(screen.getByRole("button", { name: "Play context history" }));
    const compacted: ContextSnapshot = { id: "compacted", graph: { nodes: [{ path: "/system.md", name: "system.md", state: "loaded", tokens: 300 }], edges: [] },
      estimatedTokens: 1500, contextWindowTokens: 10000 };
    rerender(<ContextInspector context={null} rounds={[]} snapshots={[compacted]} />);
    expect(screen.getByRole("progressbar")).toHaveAttribute("aria-valuenow", "15");
    expect(screen.getByText("≈15%")).toBeVisible();
    await waitFor(() => expect(screen.queryByRole("button", { name: /\/a\.md/ })).not.toBeInTheDocument());
    expect(screen.getByRole("button", { name: /\/system\.md/ })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Play context history" })).toBeDisabled();
    const pending: ContextSnapshot = { id: "after-compaction", graph: compacted.graph, contextWindowTokens: 10000 };
    rerender(<ContextInspector context={null} rounds={[]} snapshots={[compacted, pending]} />);
    expect(screen.getByRole("progressbar")).toHaveAttribute("aria-valuenow", "15");
    expect(screen.getByText("≈15%")).toBeVisible();
  });


  it("keeps the latest measured usage while the live graph advances and updates on completion", async () => {
    const measured = { ...snapshots[1], usage: { ...snapshots[1].usage, generation_ms: 2000 } };
    const history = [snapshots[0], measured];
    const { rerender } = render(<ContextInspector context={null} rounds={[]} snapshots={history} />);
    const meter = screen.getByRole("progressbar").parentElement!.parentElement!;
    fireEvent.pointerEnter(meter);
    expect(screen.getByText("2k / 10k")).toBeVisible();
    expect(screen.getByText("40%")).toBeVisible();
    const pending: ContextSnapshot = { id: "third", contextWindowTokens: 20000, graph: {
      nodes: [{ path: "/c.md", name: "c.md", state: "loaded", tokens: 100 }], edges: [],
    } };
    rerender(<ContextInspector context={null} rounds={[]} snapshots={[...history, pending]} />);
    expect(screen.getByRole("progressbar")).toHaveAttribute("aria-valuenow", "20");
    expect(screen.getByText("2k / 10k")).toBeVisible();
    expect(screen.getByText("40%")).toBeVisible();
    expect(screen.getByText("2s")).toBeVisible();
    expect(await screen.findByRole("button", { name: /\/c\.md/ })).toBeInTheDocument();
    rerender(<ContextInspector context={null} rounds={[]} snapshots={[...history, {
      ...pending, usage: { context_tokens: 3000, prompt_tokens: 3000, cached_tokens: 1500, generation_ms: 4000 },
    }]} />);
    expect(screen.getByRole("progressbar")).toHaveAttribute("aria-valuenow", "15");
    expect(screen.getByText("3k / 20k")).toBeVisible();
    expect(screen.getByText("50%")).toBeVisible();
    expect(screen.getByText("4s")).toBeVisible();
    rerender(<ContextInspector context={null} rounds={[]} snapshots={[{
      id: "compacted", estimatedTokens: 1500, contextWindowTokens: 10000, graph: { nodes: [], edges: [] },
    }]} />);
    expect(screen.getByText("≈1.5k / 10k")).toBeVisible();
    expect(screen.queryByText("50%")).not.toBeInTheDocument();
    expect(screen.queryByText("4s")).not.toBeInTheDocument();
    rerender(<ContextInspector context={null} rounds={[]} snapshots={[pending]} />);
    expect(screen.getByRole("progressbar")).not.toHaveAttribute("aria-valuenow");
    expect(screen.getByText("- / 20k")).toBeVisible();
  });
});
