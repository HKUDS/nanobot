import { memo, useId } from "react";
import { useMediaQuery } from "@/hooks/useMediaQuery";
import type { ThinkingReasoningStatus } from "./ThinkingReasoningShell";

interface TrajectoryMiniGraphProps {
  status: ThinkingReasoningStatus;
  hasBranches?: boolean;
  hasEdits?: boolean;
}

function MiniGraphShimmer({
  id,
  d,
  color,
  halfSpan,
  values,
}: {
  id: string;
  d: string;
  color: string;
  halfSpan: number;
  values: string;
}) {
  return (
    <>
      <defs>
        <linearGradient id={id} gradientUnits="userSpaceOnUse" x1={-halfSpan} y1="0" x2={halfSpan} y2="0">
          <stop offset="0%" stopColor={color} stopOpacity="0" />
          <stop offset="30%" stopColor={color} stopOpacity="0.85" />
          <stop offset="50%" stopColor="var(--traj-highlight-1)" stopOpacity="1" />
          <stop offset="70%" stopColor={color} stopOpacity="0.85" />
          <stop offset="100%" stopColor={color} stopOpacity="0" />
          <animateTransform
            attributeName="gradientTransform"
            type="translate"
            values={values}
            keyTimes="0; 1"
            calcMode="spline"
            keySplines="0.22 1 0.36 1"
            dur="1.85s"
            repeatCount="indefinite"
          />
        </linearGradient>
      </defs>
      <path d={d} stroke={`url(#${id})`} strokeWidth="1.55" strokeLinecap="round" />
    </>
  );
}

/**
 * Iconic micro git-graph glyph for the collapsed/header trajectory trigger:
 * - Linear: subtle commit spine (○──● or ○──◆ when files were modified)
 * - Branched: horizontal fork-and-merge arc showing parallel/async branches merging into context
 * - Active: subtle animated flow along the active spine + pulsing head
 * - Stopped: terminates in a warm-amber stop bar
 */
export const TrajectoryMiniGraph = memo(function TrajectoryMiniGraph({
  status,
  hasBranches = false,
  hasEdits = false,
}: TrajectoryMiniGraphProps) {
  const gradId = useId();
  const reducedMotion = useMediaQuery("(prefers-reduced-motion: reduce)");
  const active = status === "active";
  const stopped = status === "stopped";
  const errored = status === "error";

  const trunkStroke = errored
    ? "var(--traj-error)"
    : stopped
      ? "var(--traj-stopped)"
      : "var(--traj-trunk-strong)";

  if (hasBranches) {
    const arcD = "M 5.5 10.5 C 7.5 10.5 8 4.5 10.5 4.5 H 15 C 17.5 4.5 18 10.5 20 10.5";
    const branchStroke = errored ? "var(--traj-error)" : stopped ? "var(--traj-stopped)" : "var(--traj-branch-1)";
    return (
      <svg
        viewBox="0 0 26 16"
        width="26"
        height="16"
        fill="none"
        aria-hidden="true"
        data-icon="trajectory-mini-graph"
        className="h-4 w-[26px] shrink-0 overflow-visible"
      >
        <path
          d={stopped ? "M 2.5 10.5 H 21.5" : "M 2.5 10.5 H 23"}
          stroke={trunkStroke}
          strokeOpacity={active ? 0.55 : 0.45}
          strokeWidth="1.4"
          strokeLinecap="round"
        />
        <path
          d={arcD}
          stroke={branchStroke}
          strokeOpacity={active ? 0.85 : 0.7}
          strokeWidth="1.35"
          strokeLinecap="round"
        />
        {active && !reducedMotion ? (
          <MiniGraphShimmer id={`${gradId}-mini-b`} d={arcD} color="var(--traj-branch-1)" halfSpan={7} values="0 0; 30 0" />
        ) : null}
        <circle cx="5.5" cy="10.5" r="2" fill="var(--traj-halo)" stroke={trunkStroke} strokeWidth="1.3" />
        <circle cx="12.75" cy="4.5" r="2" fill={branchStroke} />
        {stopped ? (
          <path d="M 22 7.25 V 13.75" stroke="var(--traj-stopped)" strokeWidth="1.6" strokeLinecap="round" />
        ) : (
          <>
            {active ? (
              <circle
                cx="20.5"
                cy="10.5"
                r="2.4"
                fill="none"
                stroke="var(--traj-branch-1)"
                strokeWidth="1.2"
                className="trajectory-node-pulse"
              />
            ) : null}
            <circle
              cx="20.5"
              cy="10.5"
              r="2.2"
              fill="var(--traj-halo)"
              stroke={errored ? "var(--traj-error)" : "var(--traj-branch-1)"}
              strokeWidth="1.35"
            />
            <circle cx="20.5" cy="10.5" r="1.05" fill={errored ? "var(--traj-error)" : "var(--traj-branch-1)"} />
          </>
        )}
      </svg>
    );
  }

  return (
    <svg
      viewBox="0 0 22 16"
      width="22"
      height="16"
      fill="none"
      aria-hidden="true"
      data-icon="trajectory-mini-graph"
      className="h-4 w-[22px] shrink-0 overflow-visible"
    >
      <path
        d={stopped ? "M 3 8 H 18" : "M 3 8 H 19"}
        stroke={trunkStroke}
        strokeOpacity={active ? 0.55 : 0.45}
        strokeWidth="1.4"
        strokeLinecap="round"
      />
      {active && !reducedMotion ? (
        <MiniGraphShimmer id={`${gradId}-mini-l`} d="M 3 8 H 19" color="var(--traj-active)" halfSpan={6} values="-2 0; 26 0" />
      ) : null}
      <circle cx="4.5" cy="8" r="2" fill="var(--traj-halo)" stroke={trunkStroke} strokeWidth="1.3" />
      {hasEdits ? (
        <>
          <path d="M 11.5 3.9 L 15.6 8 L 11.5 12.1 L 7.4 8 Z" fill="var(--traj-halo)" />
          <path d="M 11.5 5.1 L 14.4 8 L 11.5 10.9 L 8.6 8 Z" fill="var(--traj-edit)" />
        </>
      ) : (
        <circle cx="11.5" cy="8" r="1.7" fill={trunkStroke} fillOpacity={0.75} />
      )}
      {stopped ? (
        <path d="M 18.5 4.75 V 11.25" stroke="var(--traj-stopped)" strokeWidth="1.6" strokeLinecap="round" />
      ) : (
        <>
          {active ? (
            <circle
              cx="18"
              cy="8"
              r="2.2"
              fill="none"
              stroke="var(--traj-active)"
              strokeWidth="1.2"
              className="trajectory-node-pulse"
            />
          ) : null}
          <circle cx="18" cy="8" r="2.1" fill={errored ? "var(--traj-error)" : "var(--traj-active)"} />
        </>
      )}
    </svg>
  );
});
