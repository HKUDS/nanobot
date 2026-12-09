import { useEffect, useId, useRef } from "react";
import { useMediaQuery } from "@/hooks/useMediaQuery";
import type { BranchColorToken, TrajectoryBranchEdge, TrajectoryRow } from "./trajectory-graph-model";

export const GRAPH_LANE_START_X = 9;
export const GRAPH_LANE_STEP = 14;

export function trajectoryRailWidth(maxLane: number): number {
  return Math.max(20, GRAPH_LANE_START_X + maxLane * GRAPH_LANE_STEP + 9);
}

function branchCssColor(color: BranchColorToken | undefined): string {
  switch (color) {
    case "brand":
      return "var(--traj-branch-1)";
    case "teal":
      return "var(--traj-branch-2)";
    case "indigo":
      return "var(--traj-branch-3)";
    case "stopped":
      return "var(--traj-stopped)";
    case "error":
      return "var(--traj-error)";
    default:
      return "var(--traj-trunk-strong)";
  }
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

/**
 * Precision single-SVG git graph overlay aligned to each row's exact measured header center Y.
 * - Per-segment trunk lines + split fork/merge Bézier paths let live nodes & branches grow
 *   organically without flickering or re-animating existing settled commits.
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
  const hasPaintedRef = useRef(false);
  const width = trajectoryRailWidth(maxLane);
  const { height, rowY } = geometry;
  const ready = rows.length > 0 && rowY.length > 0 && height > 0;

  useEffect(() => {
    if (ready) hasPaintedRef.current = true;
  }, [ready]);

  if (!ready) return null;

  const isInitialPaint = !hasPaintedRef.current;
  const stemDelay = (rowIdx: number) => (isInitialPaint ? `${Math.min(rowIdx * 12, 100)}ms` : "0ms");
  const nodeDelay = (rowIdx: number) => (isInitialPaint ? `${Math.min(rowIdx * 12, 100) + 20}ms` : "0ms");

  const laneX = (lane: number) => GRAPH_LANE_START_X + lane * GRAPH_LANE_STEP;
  const x0 = laneX(0);
  const firstY = rowY[0] ?? 14;
  const lastY = rowY[rows.length - 1] ?? Math.max(14, height - 14);
  const topY = Math.max(2, firstY - 13);
  const bottomY = stopped
    ? Math.min(height - 2, lastY + 9)
    : hasBodyBelow
      ? Math.min(height, lastY + 14)
      : Math.min(height, lastY + 11);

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
        <filter id={`${gradId}-glow`} x="-60%" y="-20%" width="220%" height="140%">
          <feGaussianBlur stdDeviation="1.6" />
        </filter>
      </defs>

      {/* 1. Main Agent Context Trunk (Lane 0) — single continuous line so translucent caps never create seam dots */}
      {bottomY > topY ? (
        <line
          x1={x0}
          y1={topY}
          x2={x0}
          y2={bottomY}
          pathLength={1}
          stroke={`url(#${gradId}-trunk)`}
          strokeWidth="1.5"
          strokeLinecap="round"
          className="trajectory-stem-grow"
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
          className="trajectory-node-grow"
          style={{ animationDelay: nodeDelay(rows.length - 1) }}
        />
      ) : null}

      {/* 2. Side Branch Edges (Async/Subagent branches + Parallel Tool-Call Braids) */}
      {branches.map((edge, edgeIdx) => {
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

        // ── 2A-sync. Main merges INTO active subagent branch (subagent.send) ─
        if (edge.kind === "sync-to-branch") {
          const ySync = rowY[edge.fromRow] ?? firstY;
          const prevY = edge.fromRow > 0 ? (rowY[edge.fromRow - 1] ?? ySync - 26) : topY;
          const syncDy = Math.min(18, Math.max(10, (ySync - prevY) * 0.62));
          const syncStartY = ySync - syncDy;
          const syncPath = `M ${x0} ${syncStartY} C ${x0} ${syncStartY + syncDy * 0.55}, ${xB} ${ySync - syncDy * 0.55}, ${xB} ${ySync}`;
          return (
            <path
              key={edge.id}
              d={syncPath}
              pathLength={1}
              stroke={stroke}
              strokeOpacity={0.78}
              strokeWidth="1.5"
              strokeLinecap="round"
              className="trajectory-edge-fork"
              style={{ animationDelay: stemDelay(edge.fromRow) }}
            />
          );
        }

        // ── 2A. Simultaneous Parallel Tool-Call Batch Strand ────────────────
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
          // All strands in a parallel batch share the exact same vertical fork horizon (forkLandY)
          // and merge horizon (joinBendY), which mathematically guarantees concentric, non-crossing
          // curves (x_lane1(y) < x_lane2(y) at every pixel y — zero bulging or overlap!).
          const firstSideNodeY = rowY[forkRow + 1] ?? yNode;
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

          const isSettledParallel = edge.outcome === "merged" || edge.outcome === "error";
          const continuousParallelPath = [
            `M ${x0} ${forkY}`,
            `C ${x0} ${forkY + forkCurveDy * 0.55}, ${xB} ${forkLandY - forkCurveDy * 0.55}, ${xB} ${forkLandY}`,
            `L ${xB} ${joinBendY}`,
            `C ${xB} ${joinBendY + joinCurveDy * 0.55}, ${x0} ${joinY - joinCurveDy * 0.55}, ${x0} ${joinY}`,
          ].join(" ");

          return (
            <g key={edge.id}>
              <path
                d={isSettledParallel ? continuousParallelPath : forkPath}
                pathLength={1}
                stroke={stroke}
                strokeOpacity={baseStrokeOpacity}
                strokeWidth="1.5"
                strokeLinecap="round"
                strokeLinejoin="round"
                className="trajectory-edge-fork"
                style={{ animationDelay: stemDelay(forkRow) }}
              />
              {isLiveOpen && !reducedMotion ? (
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
                />
              ) : null}
            </g>
          );
        }

        // ── 2B. Long-lived Async Command / Subagent Side Branch ─────────────
        const yFrom = edge.fromRow >= 0 ? (rowY[edge.fromRow] ?? firstY) : topY;
        const yTo = edge.toRow !== null ? (rowY[edge.toRow] ?? lastY) : Math.min(height - 2, lastY + 9);
        const forkStartY = edge.fromRow >= 0
          ? Math.max(topY, (edge.fromRow > 0 ? (rowY[edge.fromRow - 1] ?? yFrom - 24) : topY))
          : topY;
        const desiredAsyncForkDy = 15 + Math.min(edge.lane - 1, 2) * 7;
        const forkDy = edge.fromRow > 0
          ? Math.min(desiredAsyncForkDy, Math.max(10, (yFrom - forkStartY) * 0.68))
          : Math.min(14, Math.max(9, yFrom - forkStartY));
        const forkAnchorY = yFrom - forkDy;

        const forkPath = edge.fromRow >= 0
          ? `M ${x0} ${forkAnchorY} C ${x0} ${forkAnchorY + forkDy * 0.54}, ${xB} ${yFrom - forkDy * 0.54}, ${xB} ${yFrom}`
          : null;

        const isMergedAsync = edge.toRow !== null;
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
        const stemPath = `M ${xB} ${yFrom} L ${xB} ${yTo}`;
        const fullLivePath = forkPath ? `${forkPath} L ${xB} ${yTo}` : stemPath;

        return (
          <g key={edge.id}>
            <path
              d={isMergedAsync ? continuousAsyncPath : fullLivePath}
              pathLength={edge.fromRow >= 0 ? 1 : undefined}
              stroke={stroke}
              strokeOpacity={!isMergedAsync && isLiveOpen ? 0.58 : baseStrokeOpacity}
              strokeWidth="1.5"
              strokeDasharray={edge.fromRow < 0 ? "3 3" : undefined}
              strokeLinecap="round"
              strokeLinejoin="round"
              className={edge.fromRow >= 0 ? "trajectory-edge-fork" : undefined}
              style={edge.fromRow >= 0 ? { animationDelay: stemDelay(edge.fromRow) } : undefined}
            />
            {!isMergedAsync && isLiveOpen && !reducedMotion && yTo > (forkPath ? forkAnchorY : yFrom) + 6 ? (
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
        const delay = nodeDelay(idx);

        if (row.kind === "file-edit") {
          const fill = isError ? "var(--traj-error)" : "var(--traj-edit)";
          return (
            <g key={row.id}>
              {isRunning ? (
                <circle
                  cx={cx}
                  cy={cy}
                  r="4.5"
                  fill="none"
                  stroke={fill}
                  strokeWidth="1.2"
                  className="trajectory-node-pulse"
                />
              ) : null}
              <g className="trajectory-node-grow" style={{ animationDelay: delay }}>
                <path
                  d={`M ${cx} ${cy - 4.1} L ${cx + 4.1} ${cy} L ${cx} ${cy + 4.1} L ${cx - 4.1} ${cy} Z`}
                  fill={fill}
                />
              </g>
            </g>
          );
        }

        if (row.kind === "command-merge" || row.kind === "subagent-merge" || row.kind === "subagent-send") {
          const color = isError ? "var(--traj-error)" : branchCssColor(row.mergeColor ?? row.branchColor);
          return (
            <g key={row.id} className="trajectory-node-grow" style={{ animationDelay: delay }}>
              <circle
                cx={cx}
                cy={cy}
                r="3.8"
                fill="var(--traj-halo)"
                stroke={color}
                strokeWidth="1.5"
              />
              <circle cx={cx} cy={cy} r="1.65" fill={color} />
            </g>
          );
        }

        if (row.kind === "reasoning") {
          return (
            <g key={row.id}>
              {isRunning ? (
                <circle
                  cx={cx}
                  cy={cy}
                  r="3.8"
                  fill="none"
                  stroke="var(--traj-active)"
                  strokeWidth="1.25"
                  className="trajectory-node-pulse"
                />
              ) : null}
              <g className="trajectory-node-grow" style={{ animationDelay: delay }}>
                <circle
                  cx={cx}
                  cy={cy}
                  r="3.1"
                  fill="var(--traj-halo)"
                  stroke={isRunning ? "var(--traj-active)" : "var(--traj-reasoning)"}
                  strokeWidth="1.45"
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
            <g key={row.id}>
              {isRunning ? (
                <circle
                  cx={cx}
                  cy={cy}
                  r={r + 1.2}
                  fill="none"
                  stroke={fill}
                  strokeWidth="1.25"
                  className="trajectory-node-pulse"
                />
              ) : null}
              <g className="trajectory-node-grow" style={{ animationDelay: delay }}>
                <circle cx={cx} cy={cy} r={r} fill={fill} />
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
          <g key={row.id}>
            {isRunning ? (
              <circle
                cx={cx}
                cy={cy}
                r="4.2"
                fill="none"
                stroke={fill}
                strokeWidth="1.3"
                className="trajectory-node-pulse"
              />
            ) : null}
            <g className="trajectory-node-grow" style={{ animationDelay: delay }}>
              <circle cx={cx} cy={cy} r="3.3" fill={fill} />
            </g>
          </g>
        );
      })}
    </svg>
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
