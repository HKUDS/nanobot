import { Fragment, memo, useId } from "react";
import { useMediaQuery } from "@/hooks/useMediaQuery";
import type { ThinkingReasoningStatus } from "./ThinkingReasoningShell";

interface TrajectoryMiniGraphProps {
  status: ThinkingReasoningStatus;
  hasBranches?: boolean;
  hasEdits?: boolean;
}

const arc = "M 5.5 10.5 C 7.5 10.5 8 4.5 10.5 4.5 H 15 C 17.5 4.5 18 10.5 20 10.5";

export const TrajectoryMiniGraph = memo(function TrajectoryMiniGraph({
  status,
  hasBranches = false,
  hasEdits = false,
}: TrajectoryMiniGraphProps) {
  const shimmerId = `${useId()}-mini-${hasBranches ? "b" : "l"}`;
  const reducedMotion = useMediaQuery("(prefers-reduced-motion: reduce)");
  const active = status === "active";
  const stopped = status === "stopped";
  const statusColor = status === "error" ? "var(--traj-error)" : stopped ? "var(--traj-stopped)" : null;
  const trunkStroke = statusColor ?? "var(--traj-trunk-strong)";
  const accent = statusColor ?? (hasBranches ? "var(--traj-branch-1)" : "var(--traj-active)");
  const width = hasBranches ? 26 : 22;
  const cy = hasBranches ? 10.5 : 8;
  const end = { cx: hasBranches ? 20.5 : 18, cy };
  const trunk = hasBranches ? `M 2.5 10.5 H ${stopped ? 21.5 : 23}` : `M 3 8 H ${stopped ? 18 : 19}`;
  const halfSpan = hasBranches ? 7 : 6;

  return (
    <svg
      viewBox={`0 0 ${width} 16`}
      width={width}
      height="16"
      fill="none"
      aria-hidden="true"
      data-icon="trajectory-mini-graph"
      className={`h-4 ${hasBranches ? "w-[26px]" : "w-[22px]"} shrink-0 overflow-visible`}
    >
      <path
        d={trunk}
        stroke={trunkStroke}
        strokeOpacity={active ? 0.55 : 0.45}
        strokeWidth="1.4"
        strokeLinecap="round"
      />
      {hasBranches ? (
        <path
          d={arc}
          stroke={accent}
          strokeOpacity={active ? 0.85 : 0.7}
          strokeWidth="1.35"
          strokeLinecap="round"
        />
      ) : null}
      {active && !reducedMotion ? (
        <Fragment key={shimmerId}>
          <defs>
            <linearGradient id={shimmerId} gradientUnits="userSpaceOnUse" x1={-halfSpan} y1="0" x2={halfSpan} y2="0">
              <stop offset="0%" stopColor={accent} stopOpacity="0" />
              <stop offset="30%" stopColor={accent} stopOpacity="0.85" />
              <stop offset="50%" stopColor="var(--traj-highlight-1)" stopOpacity="1" />
              <stop offset="70%" stopColor={accent} stopOpacity="0.85" />
              <stop offset="100%" stopColor={accent} stopOpacity="0" />
              <animateTransform
                attributeName="gradientTransform"
                type="translate"
                values={hasBranches ? "0 0; 30 0" : "-2 0; 26 0"}
                keyTimes="0; 1"
                calcMode="spline"
                keySplines="0.22 1 0.36 1"
                dur="1.85s"
                repeatCount="indefinite"
              />
            </linearGradient>
          </defs>
          <path d={hasBranches ? arc : trunk} stroke={`url(#${shimmerId})`} strokeWidth="1.55" strokeLinecap="round" />
        </Fragment>
      ) : null}
      <circle cx={hasBranches ? 5.5 : 4.5} cy={cy} r="2" fill="var(--traj-halo)" stroke={trunkStroke} strokeWidth="1.3" />
      {hasBranches ? (
        <circle cx="12.75" cy="4.5" r="2" fill={accent} />
      ) : hasEdits ? (
        <>
          <path d="M 11.5 3.9 L 15.6 8 L 11.5 12.1 L 7.4 8 Z" fill="var(--traj-halo)" />
          <path d="M 11.5 5.1 L 14.4 8 L 11.5 10.9 L 8.6 8 Z" fill="var(--traj-edit)" />
        </>
      ) : (
        <circle cx="11.5" cy="8" r="1.7" fill={trunkStroke} fillOpacity={0.75} />
      )}
      {stopped ? (
        <path
          d={hasBranches ? "M 22 7.25 V 13.75" : "M 18.5 4.75 V 11.25"}
          stroke={accent}
          strokeWidth="1.6"
          strokeLinecap="round"
        />
      ) : (
        <Fragment key={width}>
          {active ? (
            <circle
              {...end}
              r={hasBranches ? 2.4 : 2.2}
              fill="none"
              stroke={accent}
              strokeWidth="1.2"
              className="trajectory-node-pulse"
            />
          ) : null}
          {hasBranches ? <circle {...end} r="2.2" fill="var(--traj-halo)" stroke={accent} strokeWidth="1.35" /> : null}
          <circle {...end} r={hasBranches ? 1.05 : 2.1} fill={accent} />
        </Fragment>
      )}
    </svg>
  );
});
