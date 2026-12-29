import { useId, useLayoutEffect, useRef, type ReactNode } from "react";
import { useMediaQuery } from "@/hooks/useMediaQuery";
import { branchCssColor, type BranchColorToken } from "./tool-event-utils";
import type { TrajectoryBranchEdge, TrajectoryRow } from "./trajectory-graph-model";

const x0 = 9;
const clamp = (value: number, min: number, max: number) => Math.min(max, Math.max(min, value));
const GROWTH_EASING = "cubic-bezier(0.22, 1, 0.36, 1)";

export function trajectoryRailWidth(maxLane: number, columnWidth = 0): number {
  // Keep three full-size lanes down to 280px rows; compact further inside tight split panes or sidebars.
  const minLimit = columnWidth > 0 && columnWidth < 280 ? 36 : 60;
  const limit = clamp(Math.round(columnWidth / 6), minLimit, 96);
  return clamp(2 * x0 + maxLane * 14, 20, limit);
}

const branchStroke = (token?: BranchColorToken) => token ? branchCssColor(token) : "var(--traj-trunk-strong)";

function branchHighlightColor(color: BranchColorToken): string {
  if (color === "error") return "var(--traj-error)";
  if (color === "teal") return "var(--traj-highlight-2)";
  if (color === "indigo") return "var(--traj-highlight-3)";
  return "var(--traj-highlight-1)";
}

export interface MeasuredTrajectoryGeometry {
  columnWidth?: number;
  height: number;
  rowY: number[];
}

interface TrajectoryGraphRailProps {
  rows: TrajectoryRow[];
  branches: TrajectoryBranchEdge[];
  maxLane: number;
  focusedFork?: string;
  geometry: MeasuredTrajectoryGeometry;
  active: boolean;
  stopped: boolean;
  hasBodyBelow: boolean;
}

interface CommittedRailState {
  nodeDelays: Map<string, number>;
  branchOpen: Map<string, boolean>;
  frontierKey: string;
}

const isEdgeSettled = (edge: TrajectoryBranchEdge, rowY: number[]) =>
  edge.kind === "sync-to-branch"
  || (edge.kind === "parallel"
    ? (edge.outcome === "merged" || edge.outcome === "error") && rowY[edge.joinAfterRow ?? edge.fromRow] !== undefined
    : edge.toRow !== null && rowY[edge.toRow] !== undefined);

const isMerge = (row: TrajectoryRow) => row.kind === "command-merge" || row.kind === "subagent-merge";

function curve(x1: number, y1: number, x2: number, y2: number, offset: number) {
  return `C ${x1} ${y1 + offset}, ${x2} ${y2 - offset}, ${x2} ${y2}`;
}

function stopMark(x: number, y: number, radius = 4, delay?: number) {
  return (
    <line
      x1={x - radius}
      y1={y}
      x2={x + radius}
      y2={y}
      stroke="var(--traj-stopped)"
      strokeWidth="1.75"
      strokeLinecap="round"
      className="trajectory-node-grow trajectory-node-shape"
      style={delay === undefined ? undefined : { animationDelay: `${delay}ms` }}
    />
  );
}

export function TrajectoryGraphRail({
  rows,
  branches,
  maxLane,
  focusedFork,
  geometry,
  active,
  stopped,
  hasBodyBelow,
}: TrajectoryGraphRailProps) {
  const gradId = useId();
  const reducedMotion = useMediaQuery("(prefers-reduced-motion: reduce)");
  const animateRef = useRef(active);
  if (active) animateRef.current = true;
  const animate = !reducedMotion && animateRef.current;
  const committedRef = useRef<CommittedRailState | null>(null);
  const prev = committedRef.current;
  const { height, rowY } = geometry;
  const lastIndex = rows.length - 1;
  const ready = rows.length > 0 && rowY.length > 0 && height > 0;
  const synced = ready && rowY.length === rows.length && rowY.every(Number.isFinite);
  const lastRowId = rows[lastIndex]?.id ?? "";
  const frontierKey = synced ? `${rows.length}:${lastRowId}` : prev?.frontierKey ?? `${rowY.length}`;

  const hasNewTrunkNode = synced && prev && rows.some((row) => row.lane === 0 && !prev.nodeDelays.has(row.id));
  const branchOpen = new Map<string, boolean>();
  const settlingLanes: number[] = [];
  const forkLanes = new Set<number>();
  let trailingParallel = false;
  for (const edge of branches) {
    const settled = isEdgeSettled(edge, rowY);
    branchOpen.set(edge.id, !settled);
    if (settled && edge.kind === "parallel" && (edge.joinAfterRow ?? edge.fromRow) === lastIndex) {
      trailingParallel = true;
    }
    if (!synced || !prev) continue;
    if (settled && prev.branchOpen.get(edge.id)) settlingLanes.push(edge.lane);
    if (!prev.branchOpen.has(edge.id) && edge.kind !== "sync-to-branch") forkLanes.add(edge.lane);
  }

  const maxSettlingLane = settlingLanes.length >= 2 ? Math.max(...settlingLanes) : -1;
  const newForkLanes = [...forkLanes].sort((a, b) => a - b);
  const initialSweepMs = clamp(280 + rows.length * 20, 320, 520);
  const initialDelay = (idx: number) => Math.round((idx / Math.max(1, lastIndex)) * (initialSweepMs * 0.68));
  const forkDelay = (lane: number, idx: number) => {
    if (!animate) return 0;
    if (!prev) return initialDelay(idx) + Math.max(0, lane - 1) * 35;
    return (hasNewTrunkNode ? 45 : 0) + Math.max(0, newForkLanes.indexOf(lane)) * 50;
  };
  const mergeDelay = (lane?: number) =>
    !animate || maxSettlingLane < 0 || lane === undefined ? 0 : Math.max(0, maxSettlingLane - lane) * 55;

  let newTrunkNodes = 0;
  function nodeDelay(row: TrajectoryRow, idx: number) {
    if (!animate || rowY[idx] === undefined) return 0;
    if (!prev) return initialDelay(idx) + (row.lane > 0 ? 115 : 35);
    if (isMerge(row)) return mergeDelay(branches.find((edge) => edge.toRow === idx)?.lane) + 165;
    if (row.kind === "subagent-send") return 155;
    if (row.lane > 0) return forkDelay(row.lane, idx) + 150;
    return 115 + newTrunkNodes++ * 40;
  }

  // Keep delays latched by id until the next complete set of row measurements.
  const nodeDelays = new Map<string, number>();
  rows.forEach((row, idx) => {
    nodeDelays.set(row.id, prev?.nodeDelays.get(row.id) ?? nodeDelay(row, idx));
  });
  useLayoutEffect(() => {
    if (synced) committedRef.current = { nodeDelays, branchOpen, frontierKey };
  });

  if (!ready) return null;

  const width = trajectoryRailWidth(maxLane, geometry.columnWidth);
  // Only fold the drawing at the edge. Each task keeps its own path, node and merge point.
  const laneSpan = width - 2 * x0;
  const slots = Math.max(1, Math.min(maxLane, Math.floor(laneSpan / 4)));
  const laneX = (lane: number) => x0 + Math.min(lane, slots) * laneSpan / slots;
  const focused = focusedFork && branches.find(edge => rows[edge.fromRow]?.id === focusedFork);
  const glowFilterId = `${gradId}-glow`;
  const firstY = rowY[0] ?? 14;
  const lastY = rowY[lastIndex] ?? rowY.at(-1) ?? Math.max(14, height - 14);
  const topY = Math.max(2, firstY - 13);
  const openY = Math.min(height - 2, lastY + 9);
  const bottomY = stopped ? openY : trailingParallel
    ? Math.min(height - 1, lastY + 18)
    : Math.min(height, lastY + (hasBodyBelow ? 14 : 11));

  // Both routes fork to a side lane, run straight, then optionally bend back to the trunk.
  function parallelRoute({ fromRow, forkAtRow = fromRow, joinAfterRow = fromRow }: TrajectoryBranchEdge, settled: boolean) {
    const first = rowY[forkAtRow] ?? firstY;
    const node = rowY[fromRow] ?? first;
    const before = rowY[forkAtRow - 1] ?? first - 26;
    const start = forkAtRow > 0 ? first - clamp((first - before) * 0.54, 9, 15) : Math.max(2, first - 13);
    const firstSideNode = forkAtRow === fromRow ? node : rowY[forkAtRow + 1] ?? node;
    const land = Math.min(firstSideNode, start + 24);
    const bend = settled ? rowY[joinAfterRow] ?? lastY : node;
    const next = joinAfterRow < lastIndex ? rowY[joinAfterRow + 1] : undefined;
    const end = !settled ? node : next === undefined
      ? Math.min(height - 2, bend + 16)
      : bend + clamp((next - bend) * 0.58, 12, 18);
    return { start, land, bend, end, forkDy: Math.max(1, land - start), mergeDy: Math.max(1, end - bend) };
  }

  function asyncRoute({ fromRow, toRow, lane, joinAfterRow }: TrajectoryBranchEdge, settled: boolean) {
    const land = fromRow >= 0 ? rowY[fromRow] ?? firstY : topY;
    const end = settled && toRow !== null ? rowY[toRow] + (joinAfterRow !== undefined ? 8 : 0) : openY;
    const before = fromRow > 0 ? Math.max(topY, rowY[fromRow - 1] ?? land - 24) : topY;
    const laneOffset = Math.min(lane - 1, 2) * 7;
    const forkDy = fromRow > 0 ? clamp((land - before) * 0.68, 10, 15 + laneOffset) : clamp(land - before, 9, 14);
    const start = fromRow >= 0 ? land - forkDy : land;
    const span = fromRow >= 0 ? end - land : Math.max(18, end - land);
    const mergeDy = Math.min(span, 17 + laneOffset, Math.max(10, span * 0.58));
    const bend = settled ? Math.max(land, end - mergeDy) : end;
    return { start, land, bend, end, forkDy, mergeDy };
  }

  function renderBranch(edge: TrajectoryBranchEdge, index: number) {
    const { id, fromRow, lane, kind, outcome } = edge;
    if (fromRow >= 0 && rowY[fromRow] === undefined) return null;
    const x = laneX(lane);
    const color = branchStroke(edge.color);
    const highlight = branchHighlightColor(edge.color);
    const appearance = { edge, color, highlight, glowFilterId, animate };
    if (kind === "sync-to-branch") {
      const end = rowY[fromRow] ?? firstY;
      const before = fromRow > 0 ? rowY[fromRow - 1] ?? end - 26 : topY;
      const dy = clamp((end - before) * 0.62, 10, 18);
      const start = end - dy;
      return (
        <GrowingPath
          key={id}
          {...appearance}
          d={`M ${x0} ${start} ${curve(x0, start, x, end, dy * 0.55)}`}
          span={Math.hypot(x - x0, end - start)}
          growthKey="sync"
          delayMs={!animate ? 0 : prev ? 20 : initialDelay(fromRow)}
          durationMs={340}
          strokeOpacity={0.78}
          cometOpacity={0.82}
        />
      );
    }

    const parallel = kind === "parallel";
    const inherited = !parallel && fromRow < 0;
    const settled = !branchOpen.get(id);
    const route = parallel ? parallelRoute(edge, settled) : asyncRoute(edge, settled);
    const { start, land, bend, end, forkDy, mergeDy } = route;
    const tension = parallel ? 0.55 : 0.54;
    const fork = inherited ? `M ${x} ${start}` : `M ${x0} ${start} ${curve(x0, start, x, land, forkDy * tension)}`;
    const merge = settled ? ` ${curve(x, bend, x0, end, mergeDy * tension)}` : "";
    const d = `${fork} L ${x} ${bend}${merge}`;
    const forkSpan = Math.hypot(x - x0, parallel ? land - start : forkDy);
    const span = forkSpan + (bend - land + (settled ? Math.hypot(x - x0, end - bend) : 0));

    const wasOpen = prev?.branchOpen.get(id);
    const merging = wasOpen && settled;
    const extending = !parallel && wasOpen && !settled;
    const forkRow = parallel ? edge.forkAtRow ?? fromRow : Math.max(0, fromRow);
    const delayMs = merging ? mergeDelay(lane) : extending && animate
      ? Math.min(96, lane * 34)
      : forkDelay(lane, forkRow);
    const growthKey = parallel
      ? (settled ? "settled" : "fork")
      : (settled ? `merged:${edge.toRow}` : `open:${frontierKey}`);
    const live = active && outcome === "open";
    const strokeOpacity = live
      ? (parallel || settled ? 0.56 : 0.58)
      : outcome === "error" ? 0.82 : edge.color === "brand" ? 0.78 : 0.7;
    const shimmer = live && !settled && animate && (parallel || end > start + 6);
    return (
      <g key={id} opacity={focused && edge !== focused ? 0.18 : undefined}>
        {inherited ? (
          <path
            d={d}
            stroke={color}
            strokeOpacity={strokeOpacity}
            strokeWidth="1.5"
            strokeDasharray="3 3"
            strokeLinecap="round"
            strokeLinejoin="round"
            className="trajectory-edge-stroke"
          />
        ) : (
          <GrowingPath
            {...appearance}
            d={d}
            span={span}
            growthKey={growthKey}
            delayMs={delayMs}
            durationMs={extending ? undefined : parallel && merging ? 360 : 380}
            clampStartFromEnd={!parallel && merging ? Math.hypot(x - x0, mergeDy) * 1.12 : undefined}
            strokeOpacity={strokeOpacity}
            cometOpacity={0.86}
          />
        )}
        {shimmer ? (
          <g className="trajectory-shimmer-enter" style={{ animationDelay: `${inherited ? 0 : delayMs + 260}ms` }}>
            <LiquidShimmerPath
              id={`${gradId}-${parallel ? "p" : "a"}-${index}`}
              d={d}
              yStart={start}
              yEnd={end}
              color={color}
              highlight={highlight}
              glowFilterId={glowFilterId}
              beginOffset={`${(lane - 1) * (parallel ? 0.28 : 0.35)}s`}
            />
          </g>
        ) : null}
        {!settled && outcome === "stopped" ? stopMark(x, parallel ? end + 8 : end) : null}
      </g>
    );
  }

  function renderNode(row: TrajectoryRow, idx: number) {
    const cy = rowY[idx];
    if (cy === undefined) return null;
    const cx = laneX(row.lane);
    const point = { cx, cy, className: "trajectory-node-shape" };
    const running = active && row.status === "running";
    const error = row.status === "error" ? "var(--traj-error)" : undefined;
    const delay = nodeDelays.get(row.id) ?? 0;
    const style = animate ? { animationDelay: `${delay}ms` } : { animation: "none", animationDelay: "0ms" };
    if (isMerge(row) || row.kind === "subagent-send") {
      const color = error ?? branchStroke(row.mergeColor ?? row.branchColor);
      return (
        <g key={row.id} data-trajectory-node={row.id} className="trajectory-node-grow" style={style}>
          <circle {...point} r="3.8" fill="var(--traj-halo)" stroke={color} strokeWidth="1.5" />
          <circle {...point} r="1.65" fill={color} />
        </g>
      );
    }

    function pulsingNode(shape: ReactNode, stroke: string, radius: number, strokeWidth: number) {
      return (
        <g key={row.id} data-trajectory-node={row.id}>
          {running ? (
            <circle
              cx={cx}
              cy={cy}
              r={radius}
              fill="none"
              stroke={stroke}
              strokeWidth={strokeWidth}
              className="trajectory-node-pulse trajectory-node-shape"
              style={{ animationDelay: `${delay + 170}ms` }}
            />
          ) : null}
          <g className="trajectory-node-grow" style={style}>{shape}</g>
        </g>
      );
    }

    if (row.kind === "file-edit") {
      const fill = error ?? "var(--traj-edit)";
      const diamond = `M ${cx} ${cy - 4.1} L ${cx + 4.1} ${cy} L ${cx} ${cy + 4.1} L ${cx - 4.1} ${cy} Z`;
      return pulsingNode(<path d={diamond} fill={fill} className="trajectory-node-shape" />, fill, 4.5, 1.2);
    }
    if (row.kind === "reasoning") {
      const stroke = running ? "var(--traj-active)" : "var(--traj-reasoning)";
      const ring = <circle {...point} r="3.1" fill="var(--traj-halo)" stroke={stroke} strokeWidth="1.45" />;
      return pulsingNode(ring, stroke, 3.8, 1.25);
    }
    const small = row.kind === "inspect" || row.kind === "web-search";
    const idle = small ? "var(--traj-muted)" : row.status === "stopped" ? "var(--traj-stopped)" : "var(--traj-ink)";
    const fill = error ?? (row.branchColor ? branchCssColor(row.branchColor) : running ? "var(--traj-active)" : idle);
    const r = small ? (row.lane > 0 ? 3 : 2.6) : 3.3;
    return pulsingNode(<circle {...point} r={r} fill={fill} />, fill, small ? r + 1.2 : 4.2, small ? 1.25 : 1.3);
  }

  return (
    <svg
      aria-hidden="true"
      data-testid="trajectory-graph-svg"
      width={width}
      height={height}
      viewBox={`0 0 ${width} ${height}`}
      fill="none"
      className="pointer-events-none absolute start-0 top-0 select-none overflow-visible"
    >
      <defs>
        <linearGradient id={`${gradId}-trunk`} x1="0" y1={topY} x2="0" y2={bottomY} gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="var(--traj-trunk)" stopOpacity="0.25" />
          <stop offset="10%" stopColor="var(--traj-trunk)" stopOpacity="1" />
          <stop offset="88%" stopColor="var(--traj-trunk)" stopOpacity="1" />
          <stop offset="100%" stopColor="var(--traj-trunk)" stopOpacity={stopped ? "1" : hasBodyBelow ? "0.2" : "0.35"} />
        </linearGradient>
        {animate ? (
          <filter id={glowFilterId} x="-60%" y="-20%" width="220%" height="140%">
            <feGaussianBlur stdDeviation="1.6" />
          </filter>
        ) : null}
      </defs>
      {bottomY > topY ? (
        <GrowingPath
          d={`M ${x0} ${topY} L ${x0} ${bottomY}`}
          span={bottomY - topY}
          growthKey={`trunk:${frontierKey}`}
          delayMs={0}
          durationMs={prev ? undefined : initialSweepMs}
          animate={animate}
          stroke={`url(#${gradId}-trunk)`}
          color={active ? "var(--traj-active)" : "var(--traj-trunk-strong)"}
          highlight={active ? "var(--traj-highlight-1)" : "var(--traj-trunk-strong)"}
          cometOpacity={active ? 0.68 : 0.34}
          glowFilterId={glowFilterId}
        />
      ) : null}
      {stopped ? stopMark(x0, bottomY, 4.5, nodeDelays.get(lastRowId) ?? 0) : null}
      {branches.map(renderBranch)}
      {rows.map(renderNode)}
    </svg>
  );
}

interface PathColors {
  color: string;
  highlight: string;
  glowFilterId: string;
}

interface GrowingPathProps extends PathColors {
  d: string;
  span: number;
  growthKey: string;
  delayMs: number;
  durationMs?: number;
  clampStartFromEnd?: number;
  animate: boolean;
  stroke?: string;
  strokeOpacity?: number;
  cometOpacity: number;
  edge?: TrajectoryBranchEdge;
}

function GrowingPath({
  d, span: total, growthKey, delayMs, durationMs, clampStartFromEnd, animate,
  color, highlight, glowFilterId, stroke = color, strokeOpacity, cometOpacity, edge,
}: GrowingPathProps) {
  const baseRef = useRef<SVGPathElement>(null);
  const bloomRef = useRef<SVGPathElement>(null);
  const coreRef = useRef<SVGPathElement>(null);
  const prevRef = useRef<{ key: string; len: number; startOffset: number; anim: Animation | null } | null>(null);

  useLayoutEffect(() => {
    const prev = prevRef.current;
    if (!animate) {
      prev?.anim?.cancel();
      prevRef.current = null;
      return;
    }
    const el = baseRef.current;
    if (!el) return;
    const canGrow = total > 0.5 && typeof el.animate === "function";
    if (canGrow && prev?.key === growthKey) {
      prev.len = total;
      return;
    }

    // Interruptions during the delay have no progress yet; resume at the previous start.
    let from = prev?.len ?? 0;
    if (canGrow && prev?.anim?.playState === "running") {
      const progress = prev.anim.effect?.getComputedTiming?.().progress;
      const elapsed = typeof progress === "number" && Number.isFinite(progress) ? progress : 0;
      from *= 1 - prev.startOffset * (1 - elapsed);
    }
    prev?.anim?.cancel();
    from = clamp(from, 0, Math.max(0, total - (clampStartFromEnd ?? 0)));
    const delta = total - from;
    if (!canGrow || delta <= 0.75) {
      prevRef.current = { key: growthKey, len: total, startOffset: 0, anim: null };
      return;
    }

    const fromRatio = from / total;
    const startOffset = 1 - fromRatio;
    const duration = durationMs ?? Math.round(clamp(240 + delta * 1.3, 260, 390));
    const timing = { duration, delay: delayMs, easing: GROWTH_EASING };
    const anim = el.animate(
      [
        { strokeDasharray: "1 2", strokeDashoffset: startOffset.toFixed(4) },
        { strokeDasharray: "1 2", strokeDashoffset: "0" },
      ],
      { ...timing, fill: "backwards" },
    );
    prevRef.current = { key: growthKey, len: total, startOffset, anim };

    if (delta < 4) return;
    for (const [tip, tailPx, peak] of [
      [bloomRef.current, clamp(delta * 0.74, 9, 30), cometOpacity * 0.58],
      [coreRef.current, clamp(delta * 0.34, 4, 12), cometOpacity * 0.94],
    ] as const) {
      if (!tip || typeof tip.animate !== "function") continue;
      tip.getAnimations?.().forEach((a) => a.cancel());
      const tail = Math.min(1, tailPx / total);
      const gap = 1 + tail + 0.1;
      const period = tail + gap;
      const tipDash = `${tail.toFixed(4)} ${gap.toFixed(4)}`;
      tip.animate(
        [
          { strokeDasharray: tipDash, strokeDashoffset: (period + tail - fromRatio).toFixed(4) },
          { strokeDasharray: tipDash, strokeDashoffset: (period + tail - 1).toFixed(4) },
        ],
        { ...timing, fill: "none" },
      );
      tip.animate(
        [{ opacity: 0 }, { opacity: peak, offset: 0.16 }, { opacity: peak * 0.85, offset: 0.54 }, { opacity: 0 }],
        { ...timing, easing: "linear", fill: "none" },
      );
    }
  }, [total, growthKey, delayMs, durationMs, clampStartFromEnd, animate, color, cometOpacity]);

  const path = {
    d,
    pathLength: animate ? 1 : undefined,
    strokeLinecap: "round",
    strokeLinejoin: edge && edge.kind !== "sync-to-branch" ? "round" : undefined,
  } as const;
  const base = (
    <path
      ref={baseRef}
      {...path}
      stroke={stroke}
      strokeOpacity={strokeOpacity}
      strokeWidth="1.5"
      className={edge ? "trajectory-edge-stroke" : undefined}
      data-trajectory-stroke={edge?.kind ?? "trunk"}
      data-trajectory-edge-id={edge?.id}
    />
  );
  if (!animate) return base;
  return (
    <g>
      {base}
      <path ref={bloomRef} {...path} stroke={color} strokeWidth="3.2" filter={`url(#${glowFilterId})`} style={{ opacity: 0 }} />
      <path ref={coreRef} {...path} stroke={highlight} strokeWidth="1.65" style={{ opacity: 0 }} />
    </g>
  );
}

function LiquidShimmerPath({ id, d, yStart, yEnd, color, highlight, glowFilterId, beginOffset }: PathColors & {
  id: string;
  d: string;
  yStart: number;
  yEnd: number;
  beginOffset: string;
}) {
  const bandHalf = 20;
  const fromY = yStart - bandHalf + 2;
  const toY = yEnd + bandHalf - 2;
  const duration = `${clamp((toY - fromY) / 68, 1.5, 2.2).toFixed(2)}s`;
  const bands = [
    { name: "glow", half: bandHalf, shoulder: 32, opacity: 0.45, center: color, peak: 0.82 },
    { name: "core", half: bandHalf * 0.85, shoulder: 28, opacity: 0.88, center: highlight, peak: 1 },
  ];
  return (
    <g>
      <defs>
        {bands.map(({ name, half, shoulder, opacity, center, peak }) => (
          <linearGradient key={name} id={`${id}-${name}`} gradientUnits="userSpaceOnUse" x1="0" y1={-half} x2="0" y2={half}>
            <stop offset="0%" stopColor={color} stopOpacity="0" />
            <stop offset={`${shoulder}%`} stopColor={color} stopOpacity={opacity} />
            <stop offset="50%" stopColor={center} stopOpacity={peak} />
            <stop offset={`${100 - shoulder}%`} stopColor={color} stopOpacity={opacity} />
            <stop offset="100%" stopColor={color} stopOpacity="0" />
            <animateTransform
              attributeName="gradientTransform"
              type="translate"
              values={`0 ${fromY}; 0 ${toY}`}
              keyTimes="0; 1"
              calcMode="spline"
              keySplines="0.33 1 0.68 1"
              dur={duration}
              begin={beginOffset}
              repeatCount="indefinite"
            />
          </linearGradient>
        ))}
      </defs>
      <path d={d} stroke={`url(#${id}-glow)`} strokeWidth="3.6" strokeLinecap="round" filter={`url(#${glowFilterId})`} />
      <path d={d} stroke={`url(#${id}-core)`} strokeWidth="1.55" strokeLinecap="round" />
    </g>
  );
}
