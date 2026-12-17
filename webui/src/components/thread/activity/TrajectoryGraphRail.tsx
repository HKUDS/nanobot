import { useId, useLayoutEffect, useRef } from "react";
import { useMediaQuery } from "@/hooks/useMediaQuery";
import { branchCssColor as tokenCssColor, type BranchColorToken } from "./tool-event-utils";
import type { TrajectoryBranchEdge, TrajectoryRow } from "./trajectory-graph-model";

const GRAPH_LANE_START_X = 9;
const GRAPH_LANE_STEP = 14;
const GROWTH_EASING = "cubic-bezier(0.22, 1, 0.36, 1)";

export function trajectoryRailWidth(maxLane: number): number {
  return Math.max(20, GRAPH_LANE_START_X + maxLane * GRAPH_LANE_STEP + 9);
}

function branchCssColor(color: BranchColorToken | undefined): string {
  return color ? tokenCssColor(color) : "var(--traj-trunk-strong)";
}

/** Row-1 specular highlight color from nanobot's 3-column brand card for liquid-light shimmer. */
function branchHighlightColor(color: BranchColorToken | undefined): string {
  switch (color) {
    case "brand":
      return "var(--traj-highlight-1)";
    case "teal":
      return "var(--traj-highlight-2)";
    case "indigo":
      return "var(--traj-highlight-3)";
    case "stopped":
      return "var(--traj-highlight-1)";
    case "error":
      return "var(--traj-error)";
    default:
      return "var(--traj-highlight-1)";
  }
}

export interface MeasuredTrajectoryGeometry {
  height: number;
  rowY: number[];
}

interface TrajectoryGraphRailProps {
  rows: TrajectoryRow[];
  branches: TrajectoryBranchEdge[];
  maxLane: number;
  geometry: MeasuredTrajectoryGeometry;
  active: boolean;
  stopped: boolean;
  hasBodyBelow: boolean;
}

interface CommittedRailState {
  ready: boolean;
  seenRowIds: Set<string>;
  nodeDelays: Map<string, number>;
  openBranches: Set<string>;
  seenBranches: Set<string>;
  frontierKey: string;
}

const isEdgeSettled = (edge: TrajectoryBranchEdge, rowY: number[]) =>
  edge.kind === "sync-to-branch"
  || (edge.kind === "parallel"
    ? (edge.outcome === "merged" || edge.outcome === "error") && rowY[edge.joinAfterRow ?? edge.fromRow] !== undefined
    : edge.toRow !== null && rowY[edge.toRow] !== undefined);

/**
 * Precision single-SVG git graph overlay aligned to each row's exact measured header center Y.
 * - Single continuous trunk and branch paths avoid translucent seam dots while animating only
 *   newly appended spans, forks, live downward extensions, and merge-back curves via WAAPI
 *   stroke-frontier progression and a tapered leading-tip glow.
 * - Active running branches carry a soft optical-fiber liquid-light shimmer (流光) using
 *   an animated vertical SVG gradient + ambient bloom (zero harsh dash cutoffs).
 */
export function TrajectoryGraphRail({
  rows,
  branches,
  maxLane,
  geometry,
  active,
  stopped,
  hasBodyBelow,
}: TrajectoryGraphRailProps) {
  const gradId = useId();
  const reducedMotion = useMediaQuery("(prefers-reduced-motion: reduce)");
  // Historical turns mount with active=false and render settled static paths without stroke animations.
  const animateRef = useRef(active);
  if (active) animateRef.current = true;
  const shouldAnimate = !reducedMotion && animateRef.current;
  const committedRef = useRef<CommittedRailState>({
    ready: false,
    seenRowIds: new Set(),
    nodeDelays: new Map(),
    openBranches: new Set(),
    seenBranches: new Set(),
    frontierKey: "",
  });

  const width = trajectoryRailWidth(maxLane);
  const { height, rowY } = geometry;
  const ready = rows.length > 0 && rowY.length > 0 && height > 0;
  const geometrySynced = ready && rowY.length === rows.length && rowY.every(Number.isFinite);

  const prev = committedRef.current;
  const isInitialPaint = !prev.ready;
  const lastRowId = rows[rows.length - 1]?.id ?? "";
  const frontierKey = geometrySynced ? `${rows.length}:${lastRowId}` : (prev.frontierKey || `${rowY.length}`);

  // Wave stagger ordering for branches forking or settling together on this update.
  const hasNewLane0 = geometrySynced && !isInitialPaint
    && rows.some((row) => row.lane === 0 && !prev.seenRowIds.has(row.id));
  const settlingLanes = geometrySynced && !isInitialPaint
    ? branches.filter((e) => prev.openBranches.has(e.id) && isEdgeSettled(e, rowY)).map((e) => e.lane)
    : [];
  const maxSettlingLane = settlingLanes.length >= 2 ? Math.max(...settlingLanes) : -1;
  const newForkLanes = geometrySynced && !isInitialPaint
    ? [...new Set(branches
        .filter((e) => !prev.seenBranches.has(e.id) && e.kind !== "sync-to-branch")
        .map((e) => e.lane))].sort((a, b) => a - b)
    : [];

  const initialSweepMs = Math.min(520, Math.max(320, 280 + rows.length * 20));
  const initialDelayForRow = (idx: number) =>
    !shouldAnimate ? 0 : Math.round((idx / Math.max(1, rows.length - 1)) * (initialSweepMs * 0.68));

  const forkDelayForLane = (lane: number, rowIdx: number) => {
    if (!shouldAnimate) return 0;
    if (isInitialPaint) return initialDelayForRow(rowIdx) + Math.max(0, lane - 1) * 35;
    const rank = Math.max(0, newForkLanes.indexOf(lane));
    return (hasNewLane0 ? 45 : 0) + rank * 50;
  };
  const mergeDelayForLane = (lane: number) =>
    !shouldAnimate || maxSettlingLane < 0 ? 0 : Math.max(0, maxSettlingLane - lane) * 55;

  // Latch causal bloom delays per row.id so settled commits never re-animate.
  const nextNodeDelays = new Map<string, number>();
  let newLane0Cursor = 0;
  for (let idx = 0; idx < rows.length; idx += 1) {
    const row = rows[idx];
    const latched = prev.nodeDelays.get(row.id);
    if (latched !== undefined) {
      nextNodeDelays.set(row.id, latched);
      continue;
    }
    if (!shouldAnimate || rowY[idx] === undefined) {
      nextNodeDelays.set(row.id, 0);
      continue;
    }
    if (isInitialPaint) {
      nextNodeDelays.set(row.id, initialDelayForRow(idx) + (row.lane > 0 ? 115 : 35));
    } else if (row.kind === "command-merge" || row.kind === "subagent-merge") {
      const mergeEdge = branches.find((e) => e.toRow === idx);
      nextNodeDelays.set(row.id, (mergeEdge ? mergeDelayForLane(mergeEdge.lane) : 0) + 165);
    } else if (row.kind === "subagent-send") {
      nextNodeDelays.set(row.id, 155);
    } else if (row.lane > 0) {
      nextNodeDelays.set(row.id, forkDelayForLane(row.lane, idx) + 150);
    } else {
      nextNodeDelays.set(row.id, 115 + newLane0Cursor * 40);
      newLane0Cursor += 1;
    }
  }

  useLayoutEffect(() => {
    if (!geometrySynced) return;
    committedRef.current = {
      ready: true,
      seenRowIds: new Set(rows.map((r) => r.id)),
      nodeDelays: nextNodeDelays,
      openBranches: new Set(branches.filter((e) => !isEdgeSettled(e, rowY)).map((e) => e.id)),
      seenBranches: new Set(branches.map((e) => e.id)),
      frontierKey,
    };
  });

  if (!ready) return null;

  const laneX = (lane: number) => GRAPH_LANE_START_X + lane * GRAPH_LANE_STEP;
  const x0 = laneX(0);
  const firstY = rowY[0] ?? 14;
  const lastY = rowY[rows.length - 1] ?? rowY[rowY.length - 1] ?? Math.max(14, height - 14);
  const topY = Math.max(2, firstY - 13);
  const hasSettledTrailingParallel = rows.length > 0 && branches.some(
    (edge) => edge.kind === "parallel"
      && (edge.joinAfterRow ?? edge.fromRow) === rows.length - 1
      && isEdgeSettled(edge, rowY),
  );
  const bottomY = stopped
    ? Math.min(height - 2, lastY + 9)
    : hasSettledTrailingParallel
      ? Math.min(height - 1, lastY + 18)
      : hasBodyBelow
        ? Math.min(height, lastY + 14)
        : Math.min(height, lastY + 11);
  const lastRowDelay = nextNodeDelays.get(lastRowId) ?? 0;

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
        {shouldAnimate ? (
          <filter id={`${gradId}-glow`} x="-60%" y="-20%" width="220%" height="140%">
            <feGaussianBlur stdDeviation="1.6" />
          </filter>
        ) : null}
      </defs>

      {/* 1. Main Agent Context Trunk (Lane 0) — single continuous path with incremental frontier growth */}
      {bottomY > topY ? (
        <GrowingPath
          d={`M ${x0} ${topY} L ${x0} ${bottomY}`}
          growthKey={`trunk:${frontierKey}`}
          delayMs={0}
          durationMs={isInitialPaint ? initialSweepMs : undefined}
          animate={shouldAnimate}
          stroke={`url(#${gradId}-trunk)`}
          strokeWidth="1.5"
          strokeLinecap="round"
          cometColor={active ? "var(--traj-active)" : "var(--traj-trunk-strong)"}
          cometHighlight={active ? "var(--traj-highlight-1)" : "var(--traj-trunk-strong)"}
          cometOpacity={active ? 0.68 : 0.34}
          glowFilterId={`${gradId}-glow`}
          strokeKind="trunk"
        />
      ) : null}

      {/* Stopped terminal cap on the trunk */}
      {stopped ? (
        <line
          x1={x0 - 4.5}
          y1={bottomY}
          x2={x0 + 4.5}
          y2={bottomY}
          stroke="var(--traj-stopped)"
          strokeWidth="1.75"
          strokeLinecap="round"
          className="trajectory-node-grow trajectory-node-shape"
          style={{ animationDelay: `${lastRowDelay}ms` }}
        />
      ) : null}

      {/* 2. Side Branch Edges (Async/Subagent branches + Parallel Tool-Call Braids) */}
      {branches.map((edge, edgeIdx) => {
        if (edge.fromRow >= 0 && rowY[edge.fromRow] === undefined) return null;
        const xB = laneX(edge.lane);
        const stroke = branchCssColor(edge.color);
        const highlight = branchHighlightColor(edge.color);
        const isLiveOpen = edge.outcome === "open" && active;
        const baseStrokeOpacity = edge.outcome === "error"
          ? 0.82
          : isLiveOpen
            ? 0.56
            : edge.color === "brand"
              ? 0.78
              : 0.7;

        // 2A-sync. Main merges INTO active subagent branch (subagent.send)
        if (edge.kind === "sync-to-branch") {
          const ySync = rowY[edge.fromRow] ?? firstY;
          const prevY = edge.fromRow > 0 ? (rowY[edge.fromRow - 1] ?? ySync - 26) : topY;
          const syncDy = Math.min(18, Math.max(10, (ySync - prevY) * 0.62));
          const syncStartY = ySync - syncDy;
          const syncPath = `M ${x0} ${syncStartY} C ${x0} ${syncStartY + syncDy * 0.55}, ${xB} ${ySync - syncDy * 0.55}, ${xB} ${ySync}`;
          return (
            <GrowingPath
              key={edge.id}
              d={syncPath}
              growthKey="sync"
              delayMs={!shouldAnimate ? 0 : isInitialPaint ? initialDelayForRow(edge.fromRow) : 20}
              durationMs={340}
              animate={shouldAnimate}
              stroke={stroke}
              strokeOpacity={0.78}
              strokeWidth="1.5"
              strokeLinecap="round"
              className="trajectory-edge-stroke"
              cometColor={stroke}
              cometHighlight={highlight}
              cometOpacity={0.82}
              glowFilterId={`${gradId}-glow`}
              strokeKind="sync-to-branch"
              edgeId={edge.id}
            />
          );
        }

        // 2A. Simultaneous Parallel Tool-Call Batch Strand
        if (edge.kind === "parallel") {
          const forkRow = edge.forkAtRow ?? edge.fromRow;
          const joinRow = edge.joinAfterRow ?? edge.fromRow;
          const yBatchFirst = rowY[forkRow] ?? firstY;
          const yBatchLast = rowY[joinRow] ?? lastY;
          const yNode = rowY[edge.fromRow] ?? yBatchFirst;

          const prevBeforeBatch = forkRow > 0 ? (rowY[forkRow - 1] ?? yBatchFirst - 26) : topY;
          const forkY = forkRow > 0
            ? yBatchFirst - Math.min(15, Math.max(9, (yBatchFirst - prevBeforeBatch) * 0.54))
            : Math.max(2, yBatchFirst - 13);
          const firstSideNodeY = forkRow === edge.fromRow ? yNode : (rowY[forkRow + 1] ?? yNode);
          const forkLandY = Math.min(firstSideNodeY, forkY + 24);
          const forkCurveDy = Math.max(1, forkLandY - forkY);

          const forkPath = [
            `M ${x0} ${forkY}`,
            `C ${x0} ${forkY + forkCurveDy * 0.55}, ${xB} ${forkLandY - forkCurveDy * 0.55}, ${xB} ${forkLandY}`,
            `L ${xB} ${yNode}`,
          ].join(" ");

          const nextAfterBatch = joinRow < rows.length - 1 ? rowY[joinRow + 1] : undefined;
          const joinY = nextAfterBatch !== undefined
            ? yBatchLast + Math.min(18, Math.max(12, (nextAfterBatch - yBatchLast) * 0.58))
            : Math.min(height - 2, yBatchLast + 16);
          const joinBendY = yBatchLast;
          const joinCurveDy = Math.max(1, joinY - joinBendY);

          const isSettledParallel = isEdgeSettled(edge, rowY);
          const continuousParallelPath = [
            `M ${x0} ${forkY}`,
            `C ${x0} ${forkY + forkCurveDy * 0.55}, ${xB} ${forkLandY - forkCurveDy * 0.55}, ${xB} ${forkLandY}`,
            `L ${xB} ${joinBendY}`,
            `C ${xB} ${joinBendY + joinCurveDy * 0.55}, ${x0} ${joinY - joinCurveDy * 0.55}, ${x0} ${joinY}`,
          ].join(" ");

          const mergingNow = prev.openBranches.has(edge.id) && isSettledParallel;
          const delayMs = mergingNow ? mergeDelayForLane(edge.lane) : forkDelayForLane(edge.lane, forkRow);

          return (
            <g key={edge.id}>
              <GrowingPath
                d={isSettledParallel ? continuousParallelPath : forkPath}
                growthKey={isSettledParallel ? "settled" : "fork"}
                delayMs={delayMs}
                durationMs={mergingNow ? 360 : 380}
                animate={shouldAnimate}
                stroke={stroke}
                strokeOpacity={baseStrokeOpacity}
                strokeWidth="1.5"
                strokeLinecap="round"
                strokeLinejoin="round"
                className="trajectory-edge-stroke"
                cometColor={stroke}
                cometHighlight={highlight}
                cometOpacity={0.86}
                glowFilterId={`${gradId}-glow`}
                strokeKind="parallel"
                edgeId={edge.id}
              />
              {isLiveOpen && !reducedMotion ? (
                <g className="trajectory-shimmer-enter" style={{ animationDelay: `${delayMs + 260}ms` }}>
                  <LiquidShimmerPath
                    id={`${gradId}-p-${edgeIdx}`}
                    d={forkPath}
                    yStart={forkY}
                    yEnd={yNode}
                    color={stroke}
                    highlight={highlight}
                    glowFilterId={`${gradId}-glow`}
                    beginOffset={`${(edge.lane - 1) * 0.28}s`}
                  />
                </g>
              ) : null}
              {edge.outcome === "stopped" ? (
                <line
                  x1={xB - 4}
                  y1={yNode + 8}
                  x2={xB + 4}
                  y2={yNode + 8}
                  stroke="var(--traj-stopped)"
                  strokeWidth="1.75"
                  strokeLinecap="round"
                  className="trajectory-node-grow trajectory-node-shape"
                />
              ) : null}
            </g>
          );
        }

        // 2B. Long-lived Async Command / Subagent Side Branch
        const isMergedAsync = isEdgeSettled(edge, rowY);
        const yFrom = edge.fromRow >= 0 ? (rowY[edge.fromRow] ?? firstY) : topY;
        const yTo = isMergedAsync && edge.toRow !== null ? rowY[edge.toRow] : Math.min(height - 2, lastY + 9);
        const forkStartY = edge.fromRow >= 0
          ? Math.max(topY, edge.fromRow > 0 ? (rowY[edge.fromRow - 1] ?? yFrom - 24) : topY)
          : topY;
        const desiredAsyncForkDy = 15 + Math.min(edge.lane - 1, 2) * 7;
        const forkDy = edge.fromRow > 0
          ? Math.min(desiredAsyncForkDy, Math.max(10, (yFrom - forkStartY) * 0.68))
          : Math.min(14, Math.max(9, yFrom - forkStartY));
        const forkAnchorY = yFrom - forkDy;

        const forkPath = edge.fromRow >= 0
          ? `M ${x0} ${forkAnchorY} C ${x0} ${forkAnchorY + forkDy * 0.54}, ${xB} ${yFrom - forkDy * 0.54}, ${xB} ${yFrom}`
          : null;

        const mergeSpan = edge.fromRow >= 0 ? yTo - yFrom : Math.max(18, yTo - topY);
        const desiredMergeDy = 17 + Math.min(edge.lane - 1, 2) * 7;
        const mergeDy = Math.min(desiredMergeDy, Math.max(10, mergeSpan * 0.58));
        const mergeBendStartY = edge.fromRow >= 0 ? Math.max(yFrom, yTo - mergeDy) : Math.max(topY, yTo - mergeDy);
        const continuousAsyncPath = forkPath
          ? [
              forkPath,
              `L ${xB} ${mergeBendStartY}`,
              `C ${xB} ${mergeBendStartY + mergeDy * 0.54}, ${x0} ${yTo - mergeDy * 0.54}, ${x0} ${yTo}`,
            ].join(" ")
          : [
              `M ${xB} ${topY}`,
              `L ${xB} ${mergeBendStartY}`,
              `C ${xB} ${mergeBendStartY + mergeDy * 0.54}, ${x0} ${yTo - mergeDy * 0.54}, ${x0} ${yTo}`,
            ].join(" ");
        const fullLivePath = forkPath ? `${forkPath} L ${xB} ${yTo}` : `M ${xB} ${yFrom} L ${xB} ${yTo}`;

        const mergingNow = prev.openBranches.has(edge.id) && isMergedAsync;
        const extendingNow = prev.openBranches.has(edge.id) && !isMergedAsync;
        const delayMs = mergingNow
          ? mergeDelayForLane(edge.lane)
          : extendingNow
            ? (!shouldAnimate ? 0 : Math.min(96, edge.lane * 34))
            : forkDelayForLane(edge.lane, Math.max(0, edge.fromRow));

        return (
          <g key={edge.id}>
            {edge.fromRow >= 0 ? (
              <GrowingPath
                d={isMergedAsync ? continuousAsyncPath : fullLivePath}
                growthKey={isMergedAsync ? `merged:${edge.toRow}` : `open:${frontierKey}`}
                delayMs={delayMs}
                durationMs={mergingNow ? 380 : extendingNow ? undefined : 380}
                clampStartFromEnd={mergingNow ? Math.hypot(xB - x0, mergeDy) * 1.12 : undefined}
                animate={shouldAnimate}
                stroke={stroke}
                strokeOpacity={!isMergedAsync && isLiveOpen ? 0.58 : baseStrokeOpacity}
                strokeWidth="1.5"
                strokeLinecap="round"
                strokeLinejoin="round"
                className="trajectory-edge-stroke"
                cometColor={stroke}
                cometHighlight={highlight}
                cometOpacity={0.86}
                glowFilterId={`${gradId}-glow`}
                strokeKind="async"
                edgeId={edge.id}
              />
            ) : (
              <path
                d={isMergedAsync ? continuousAsyncPath : fullLivePath}
                stroke={stroke}
                strokeOpacity={!isMergedAsync && isLiveOpen ? 0.58 : baseStrokeOpacity}
                strokeWidth="1.5"
                strokeDasharray="3 3"
                strokeLinecap="round"
                strokeLinejoin="round"
                className="trajectory-edge-stroke"
              />
            )}
            {!isMergedAsync && isLiveOpen && !reducedMotion && yTo > (forkPath ? forkAnchorY : yFrom) + 6 ? (
              <g
                className="trajectory-shimmer-enter"
                style={{ animationDelay: `${edge.fromRow >= 0 ? delayMs + 260 : 0}ms` }}
              >
                <LiquidShimmerPath
                  id={`${gradId}-a-${edgeIdx}`}
                  d={fullLivePath}
                  yStart={forkPath ? forkAnchorY : yFrom}
                  yEnd={yTo}
                  color={stroke}
                  highlight={highlight}
                  glowFilterId={`${gradId}-glow`}
                  beginOffset={`${(edge.lane - 1) * 0.35}s`}
                />
              </g>
            ) : null}
            {!isMergedAsync && edge.outcome === "stopped" ? (
              <line
                x1={xB - 4}
                y1={yTo}
                x2={xB + 4}
                y2={yTo}
                stroke="var(--traj-stopped)"
                strokeWidth="1.75"
                strokeLinecap="round"
                className="trajectory-node-grow trajectory-node-shape"
              />
            ) : null}
          </g>
        );
      })}

      {/* 3. Commit Nodes (flush against incoming/outgoing wires — no outer knockout gaps) */}
      {rows.map((row, idx) => {
        const cy = rowY[idx];
        if (cy === undefined) return null;
        const cx = laneX(row.lane);
        const isRunning = active && row.status === "running";
        const isError = row.status === "error";
        const delayMs = nextNodeDelays.get(row.id) ?? 0;
        const delay = `${delayMs}ms`;
        const nodeGrowStyle = shouldAnimate
          ? { animationDelay: delay }
          : { animation: "none", animationDelay: "0ms" };
        const pulseDelay = `${delayMs + 170}ms`;

        if (row.kind === "file-edit") {
          const fill = isError ? "var(--traj-error)" : "var(--traj-edit)";
          return (
            <g key={row.id} data-trajectory-node={row.id}>
              {isRunning ? (
                <circle
                  cx={cx}
                  cy={cy}
                  r="4.5"
                  fill="none"
                  stroke={fill}
                  strokeWidth="1.2"
                  className="trajectory-node-pulse trajectory-node-shape"
                  style={{ animationDelay: pulseDelay }}
                />
              ) : null}
              <g className="trajectory-node-grow" style={nodeGrowStyle}>
                <path
                  d={`M ${cx} ${cy - 4.1} L ${cx + 4.1} ${cy} L ${cx} ${cy + 4.1} L ${cx - 4.1} ${cy} Z`}
                  fill={fill}
                  className="trajectory-node-shape"
                />
              </g>
            </g>
          );
        }

        if (row.kind === "command-merge" || row.kind === "subagent-merge" || row.kind === "subagent-send") {
          const color = isError ? "var(--traj-error)" : branchCssColor(row.mergeColor ?? row.branchColor);
          return (
            <g key={row.id} data-trajectory-node={row.id} className="trajectory-node-grow" style={nodeGrowStyle}>
              <circle
                cx={cx}
                cy={cy}
                r="3.8"
                fill="var(--traj-halo)"
                stroke={color}
                strokeWidth="1.5"
                className="trajectory-node-shape"
              />
              <circle cx={cx} cy={cy} r="1.65" fill={color} className="trajectory-node-shape" />
            </g>
          );
        }

        if (row.kind === "reasoning") {
          return (
            <g key={row.id} data-trajectory-node={row.id}>
              {isRunning ? (
                <circle
                  cx={cx}
                  cy={cy}
                  r="3.8"
                  fill="none"
                  stroke="var(--traj-active)"
                  strokeWidth="1.25"
                  className="trajectory-node-pulse trajectory-node-shape"
                  style={{ animationDelay: pulseDelay }}
                />
              ) : null}
              <g className="trajectory-node-grow" style={nodeGrowStyle}>
                <circle
                  cx={cx}
                  cy={cy}
                  r="3.1"
                  fill="var(--traj-halo)"
                  stroke={isRunning ? "var(--traj-active)" : "var(--traj-reasoning)"}
                  strokeWidth="1.45"
                  className="trajectory-node-shape"
                />
              </g>
            </g>
          );
        }

        if (row.kind === "inspect" || row.kind === "web-search") {
          const fill = isError
            ? "var(--traj-error)"
            : row.branchColor
              ? branchCssColor(row.branchColor)
              : isRunning
                ? "var(--traj-active)"
                : "var(--traj-muted)";
          const r = row.lane > 0 ? 3 : 2.6;
          return (
            <g key={row.id} data-trajectory-node={row.id}>
              {isRunning ? (
                <circle
                  cx={cx}
                  cy={cy}
                  r={r + 1.2}
                  fill="none"
                  stroke={fill}
                  strokeWidth="1.25"
                  className="trajectory-node-pulse trajectory-node-shape"
                  style={{ animationDelay: pulseDelay }}
                />
              ) : null}
              <g className="trajectory-node-grow" style={nodeGrowStyle}>
                <circle cx={cx} cy={cy} r={r} fill={fill} className="trajectory-node-shape" />
              </g>
            </g>
          );
        }

        // Command / subagent-fork / tool / command-wait
        const fill = isError
          ? "var(--traj-error)"
          : row.branchColor
            ? branchCssColor(row.branchColor)
            : isRunning
              ? "var(--traj-active)"
              : "var(--traj-ink)";

        return (
          <g key={row.id} data-trajectory-node={row.id}>
            {isRunning ? (
              <circle
                cx={cx}
                cy={cy}
                r="4.2"
                fill="none"
                stroke={fill}
                strokeWidth="1.3"
                className="trajectory-node-pulse trajectory-node-shape"
                style={{ animationDelay: pulseDelay }}
              />
            ) : null}
            <g className="trajectory-node-grow" style={nodeGrowStyle}>
              <circle cx={cx} cy={cy} r="3.3" fill={fill} className="trajectory-node-shape" />
            </g>
          </g>
        );
      })}
    </svg>
  );
}

function cubicBezierLength(
  x0: number, y0: number,
  x1: number, y1: number,
  x2: number, y2: number,
  x3: number, y3: number,
): number {
  const steps = 8;
  let len = 0;
  let px = x0;
  let py = y0;
  for (let i = 1; i <= steps; i += 1) {
    const t = i / steps;
    const mt = 1 - t;
    const mt2 = mt * mt;
    const t2 = t * t;
    const x = mt2 * mt * x0 + 3 * mt2 * t * x1 + 3 * mt * t2 * x2 + t2 * t * x3;
    const y = mt2 * mt * y0 + 3 * mt2 * t * y1 + 3 * mt * t2 * y2 + t2 * t * y3;
    len += Math.hypot(x - px, y - py);
    px = x;
    py = y;
  }
  return len;
}

const SVG_CMD_RE = /([MLC])([^MLC]*)/g;
const SVG_NUM_RE = /-?\d+(?:\.\d+)?/g;

/** Pure-JS length estimator for M/L/C trajectory paths (avoids synchronous SVGPathElement.getTotalLength layout flushes). */
export function estimateSvgPathLength(d: string): number {
  let total = 0;
  let cx = 0;
  let cy = 0;
  SVG_CMD_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = SVG_CMD_RE.exec(d)) !== null) {
    const cmd = match[1];
    const nums = match[2].match(SVG_NUM_RE);
    if (!nums) continue;
    if (cmd === "M" && nums.length >= 2) {
      cx = Number(nums[0]);
      cy = Number(nums[1]);
    } else if (cmd === "L") {
      for (let i = 0; i + 1 < nums.length; i += 2) {
        const x = Number(nums[i]);
        const y = Number(nums[i + 1]);
        total += Math.hypot(x - cx, y - cy);
        cx = x;
        cy = y;
      }
    } else if (cmd === "C") {
      for (let i = 0; i + 5 < nums.length; i += 6) {
        const x1 = Number(nums[i]);
        const y1 = Number(nums[i + 1]);
        const x2 = Number(nums[i + 2]);
        const y2 = Number(nums[i + 3]);
        const x3 = Number(nums[i + 4]);
        const y3 = Number(nums[i + 5]);
        total += cubicBezierLength(cx, cy, x1, y1, x2, y2, x3, y3);
        cx = x3;
        cy = y3;
      }
    }
  }
  return total;
}

interface GrowingPathProps {
  d: string;
  growthKey: string;
  delayMs: number;
  durationMs?: number;
  clampStartFromEnd?: number;
  animate: boolean;
  stroke: string;
  strokeOpacity?: number;
  strokeWidth?: string | number;
  strokeLinecap?: "butt" | "round" | "square";
  strokeLinejoin?: "miter" | "round" | "bevel";
  className?: string;
  cometColor?: string;
  cometHighlight?: string;
  cometOpacity?: number;
  glowFilterId?: string;
  strokeKind: "trunk" | "parallel" | "async" | "sync-to-branch";
  edgeId?: string;
}

/** Single continuous SVG stroke with normalized pathLength="1" WAAPI frontier drawing (zero getTotalLength layout flushes). */
function GrowingPath({
  d, growthKey, delayMs, durationMs, clampStartFromEnd, animate,
  stroke, strokeOpacity, strokeWidth = "1.5", strokeLinecap = "round", strokeLinejoin,
  className, cometColor, cometHighlight, cometOpacity = 0.85, glowFilterId, strokeKind, edgeId,
}: GrowingPathProps) {
  const baseRef = useRef<SVGPathElement>(null);
  const bloomRef = useRef<SVGPathElement>(null);
  const coreRef = useRef<SVGPathElement>(null);
  const prevRef = useRef<{ key: string; len: number; startOffset: number; anim: Animation | null } | null>(null);

  useLayoutEffect(() => {
    if (!animate) {
      prevRef.current?.anim?.cancel();
      prevRef.current = null;
      return;
    }
    const el = baseRef.current;
    if (!el) return;
    const total = estimateSvgPathLength(d);
    const prev = prevRef.current;

    if (total <= 0.5 || typeof el.animate !== "function") {
      prev?.anim?.cancel();
      prevRef.current = { key: growthKey, len: total, startOffset: 0, anim: null };
      return;
    }
    if (prev?.key === growthKey) {
      prev.len = total;
      return;
    }

    let from = 0;
    if (prev) {
      const running = prev.anim?.playState === "running";
      let liveOffset = prev.startOffset;
      if (running) {
        const progress = prev.anim?.effect?.getComputedTiming?.().progress;
        if (typeof progress === "number" && Number.isFinite(progress)) {
          liveOffset = prev.startOffset * (1 - progress);
        }
      }
      from = running ? Math.max(0, prev.len * (1 - liveOffset)) : prev.len;
      prev.anim?.cancel();
    }
    if (clampStartFromEnd !== undefined) from = Math.min(from, Math.max(0, total - clampStartFromEnd));
    from = Math.max(0, Math.min(from, total));
    const delta = total - from;
    if (delta <= 0.75) {
      prevRef.current = { key: growthKey, len: total, startOffset: 0, anim: null };
      return;
    }

    const fromRatio = Math.max(0, Math.min(1, from / total));
    const startOffset = 1 - fromRatio;
    const dur = durationMs ?? Math.round(Math.min(390, Math.max(260, 240 + delta * 1.3)));
    const dash = "1 2";
    const anim = el.animate(
      [
        { strokeDasharray: dash, strokeDashoffset: `${startOffset.toFixed(4)}` },
        { strokeDasharray: dash, strokeDashoffset: "0" },
      ],
      { duration: dur, delay: delayMs, easing: GROWTH_EASING, fill: "backwards" },
    );
    prevRef.current = { key: growthKey, len: total, startOffset, anim };

    if (delta >= 4 && cometColor) {
      for (const [tip, tailPx, peak] of [
        [bloomRef.current, Math.min(30, Math.max(9, delta * 0.74)), cometOpacity * 0.58],
        [coreRef.current, Math.min(12, Math.max(4, delta * 0.34)), cometOpacity * 0.94],
      ] as const) {
        if (!tip || typeof tip.animate !== "function") continue;
        tip.getAnimations?.().forEach((a) => a.cancel());
        const tail = Math.min(1, tailPx / total);
        const gap = 1 + tail + 0.1;
        const period = tail + gap;
        const tipDash = `${tail.toFixed(4)} ${gap.toFixed(4)}`;
        tip.animate(
          [
            { strokeDasharray: tipDash, strokeDashoffset: `${(period + tail - fromRatio).toFixed(4)}` },
            { strokeDasharray: tipDash, strokeDashoffset: `${(period + tail - 1).toFixed(4)}` },
          ],
          { duration: dur, delay: delayMs, easing: GROWTH_EASING, fill: "none" },
        );
        tip.animate(
          [{ opacity: 0 }, { opacity: peak, offset: 0.16 }, { opacity: peak * 0.85, offset: 0.54 }, { opacity: 0 }],
          { duration: dur, delay: delayMs, easing: "linear", fill: "none" },
        );
      }
    }
  }, [d, growthKey, delayMs, durationMs, clampStartFromEnd, animate, cometColor, cometOpacity]);

  if (!animate) {
    return (
      <path
        ref={baseRef}
        d={d}
        stroke={stroke}
        strokeOpacity={strokeOpacity}
        strokeWidth={strokeWidth}
        strokeLinecap={strokeLinecap}
        strokeLinejoin={strokeLinejoin}
        className={className}
        data-trajectory-stroke={strokeKind}
        data-trajectory-edge-id={edgeId}
      />
    );
  }

  return (
    <g>
      <path
        ref={baseRef}
        d={d}
        pathLength={1}
        stroke={stroke}
        strokeOpacity={strokeOpacity}
        strokeWidth={strokeWidth}
        strokeLinecap={strokeLinecap}
        strokeLinejoin={strokeLinejoin}
        className={className}
        data-trajectory-stroke={strokeKind}
        data-trajectory-edge-id={edgeId}
      />
      {cometColor ? (
        <>
          <path ref={bloomRef} d={d} pathLength={1} stroke={cometColor} strokeWidth="3.2" strokeLinecap="round" strokeLinejoin={strokeLinejoin} filter={glowFilterId ? `url(#${glowFilterId})` : undefined} style={{ opacity: 0 }} />
          <path ref={coreRef} d={d} pathLength={1} stroke={cometHighlight ?? cometColor} strokeWidth="1.65" strokeLinecap="round" strokeLinejoin={strokeLinejoin} style={{ opacity: 0 }} />
        </>
      ) : null}
    </g>
  );
}

/**
 * Optical-fiber liquid-light shimmer (流光): a smooth multi-stop bell-curve gradient
 * with an ambient feathered bloom + specular highlight core sweeping continuously along a live branch.
 */
function LiquidShimmerPath({
  id,
  d,
  yStart,
  yEnd,
  color,
  highlight,
  glowFilterId,
  beginOffset = "0s",
}: {
  id: string;
  d: string;
  yStart: number;
  yEnd: number;
  color: string;
  highlight: string;
  glowFilterId: string;
  beginOffset?: string;
}) {
  const bandHalf = 20;
  const fromY = yStart - bandHalf + 2;
  const toY = yEnd + bandHalf - 2;
  const duration = `${Math.min(2.2, Math.max(1.5, (toY - fromY) / 68)).toFixed(2)}s`;

  return (
    <g>
      <defs>
        <linearGradient
          id={`${id}-glow`}
          gradientUnits="userSpaceOnUse"
          x1="0"
          y1={-bandHalf}
          x2="0"
          y2={bandHalf}
        >
          <stop offset="0%" stopColor={color} stopOpacity="0" />
          <stop offset="32%" stopColor={color} stopOpacity="0.45" />
          <stop offset="50%" stopColor={color} stopOpacity="0.82" />
          <stop offset="68%" stopColor={color} stopOpacity="0.45" />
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
        <linearGradient
          id={`${id}-core`}
          gradientUnits="userSpaceOnUse"
          x1="0"
          y1={-bandHalf * 0.85}
          x2="0"
          y2={bandHalf * 0.85}
        >
          <stop offset="0%" stopColor={color} stopOpacity="0" />
          <stop offset="28%" stopColor={color} stopOpacity="0.88" />
          <stop offset="50%" stopColor={highlight} stopOpacity="1" />
          <stop offset="72%" stopColor={color} stopOpacity="0.88" />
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
      </defs>
      {/* Feathered ambient bloom */}
      <path
        d={d}
        stroke={`url(#${id}-glow)`}
        strokeWidth="3.6"
        strokeLinecap="round"
        filter={`url(#${glowFilterId})`}
      />
      {/* Crisp liquid-light specular core inside the wire */}
      <path
        d={d}
        stroke={`url(#${id}-core)`}
        strokeWidth="1.55"
        strokeLinecap="round"
      />
    </g>
  );
}
