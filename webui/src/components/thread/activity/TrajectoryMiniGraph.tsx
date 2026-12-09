import { useId } from "react";
import { useMediaQuery } from "@/hooks/useMediaQuery";
import { cn } from "@/lib/utils";
import type { ThinkingReasoningStatus } from "./ThinkingReasoningShell";

interface TrajectoryMiniGraphProps {
  status: ThinkingReasoningStatus;
  hasBranches?: boolean;
  hasEdits?: boolean;
  className?: string;
}

/**
 * Iconic micro git-graph glyph for the collapsed/header trajectory trigger:
 * - Linear: subtle commit spine (○──● or ○──◆ when files were modified)
 * - Branched: horizontal fork-and-merge arc showing parallel/async branches merging into context
 * - Active: subtle animated flow along the active spine + pulsing head
 * - Stopped/Interrupted: terminates in a warm-amber horizontal stop bar
 */
export function TrajectoryMiniGraph({
  status,
  hasBranches = false,
  hasEdits = false,
  className,
}: TrajectoryMiniGraphProps) {
  const gradId = useId();
  const reducedMotion = useMediaQuery("(prefers-reduced-motion: reduce)");
  const active = status === "active";
  const stopped = status === "stopped" || status === "interrupted";
  const errored = status === "error";

  const trunkStroke = errored
    ? "var(--traj-error)"
    : stopped
      ? "var(--traj-stopped)"
      : "var(--traj-trunk-strong)";

  if (hasBranches) {
    return (
      <svg
        viewBox="0 0 26 16"
        width="26"
        height="16"
        fill="none"
        aria-hidden="true"
        data-icon="trajectory-mini-graph"
        className={cn("h-4 w-[26px] shrink-0 overflow-visible", className)}
      >
        {/* Main trunk */}
        <path
          d={stopped ? "M 2.5 10.5 H 21.5" : "M 2.5 10.5 H 23"}
          stroke={trunkStroke}
          strokeOpacity={active ? 0.55 : 0.45}
          strokeWidth="1.4"
          strokeLinecap="round"
        />
        {/* Side branch fork & merge arc */}
        <path
          d="M 5.5 10.5 C 7.5 10.5 8 4.5 10.5 4.5 H 15 C 17.5 4.5 18 10.5 20 10.5"
          stroke={errored ? "var(--traj-error)" : stopped ? "var(--traj-stopped)" : "var(--traj-branch-1)"}
          strokeOpacity={active ? 0.85 : 0.7}
          strokeWidth="1.35"
          strokeLinecap="round"
        />
        {active && !reducedMotion ? (
          <>
            <defs>
              <linearGradient id={`${gradId}-mini-b`} gradientUnits="userSpaceOnUse" x1="-7" y1="0" x2="7" y2="0">
                <stop offset="0%" stopColor="var(--traj-branch-1)" stopOpacity="0" />
                <stop offset="30%" stopColor="var(--traj-branch-1)" stopOpacity="0.85" />
                <stop offset="50%" stopColor="var(--traj-highlight-1)" stopOpacity="1" />
                <stop offset="70%" stopColor="var(--traj-branch-1)" stopOpacity="0.85" />
                <stop offset="100%" stopColor="var(--traj-branch-1)" stopOpacity="0" />
                <animateTransform
                  attributeName="gradientTransform"
                  type="translate"
                  values="0 0; 30 0"
                  keyTimes="0; 1"
                  calcMode="spline"
                  keySplines="0.22 1 0.36 1"
                  dur="1.85s"
                  repeatCount="indefinite"
                />
              </linearGradient>
            </defs>
            <path
              d="M 5.5 10.5 C 7.5 10.5 8 4.5 10.5 4.5 H 15 C 17.5 4.5 18 10.5 20 10.5"
              stroke={`url(#${gradId}-mini-b)`}
              strokeWidth="1.55"
              strokeLinecap="round"
            />
          </>
        ) : null}
        {/* Fork node */}
        <circle cx="5.5" cy="10.5" r="2" fill="var(--traj-halo)" stroke={trunkStroke} strokeWidth="1.3" />
        {/* Branch commit node */}
        <circle
          cx="12.75"
          cy="4.5"
          r="2"
          fill={errored ? "var(--traj-error)" : stopped ? "var(--traj-stopped)" : "var(--traj-branch-1)"}
        />
        {/* Merge / head node */}
        {stopped ? (
          <path
            d="M 22 7.25 V 13.75"
            stroke="var(--traj-stopped)"
            strokeWidth="1.6"
            strokeLinecap="round"
          />
        ) : hasEdits ? (
          <>
            <path
              d="M 20 6.4 L 24.1 10.5 L 20 14.6 L 15.9 10.5 Z"
              fill="var(--traj-halo)"
            />
            <path
              d="M 20 7.6 L 22.9 10.5 L 20 13.4 L 17.1 10.5 Z"
              fill="var(--traj-edit)"
            />
          </>
        ) : (
          <>
            {active ? (
              <circle
                cx="20"
                cy="10.5"
                r="2.4"
                fill="none"
                stroke="var(--traj-branch-1)"
                strokeWidth="1.2"
                className="trajectory-node-pulse"
              />
            ) : null}
            <circle
              cx="20"
              cy="10.5"
              r="2.4"
              fill="var(--traj-halo)"
              stroke={errored ? "var(--traj-error)" : "var(--traj-branch-1)"}
              strokeWidth="1.35"
            />
            <circle
              cx="20"
              cy="10.5"
              r="1.05"
              fill={errored ? "var(--traj-error)" : "var(--traj-branch-1)"}
            />
          </>
        )}
      </svg>
    );
  }

  // Linear commit spine
  return (
    <svg
      viewBox="0 0 22 16"
      width="22"
      height="16"
      fill="none"
      aria-hidden="true"
      data-icon="trajectory-mini-graph"
      className={cn("h-4 w-[22px] shrink-0 overflow-visible", className)}
    >
      <path
        d={stopped ? "M 3 8 H 18" : "M 3 8 H 19"}
        stroke={trunkStroke}
        strokeOpacity={active ? 0.55 : 0.45}
        strokeWidth="1.4"
        strokeLinecap="round"
      />
      {active && !reducedMotion ? (
        <>
          <defs>
            <linearGradient id={`${gradId}-mini-l`} gradientUnits="userSpaceOnUse" x1="-6" y1="0" x2="6" y2="0">
              <stop offset="0%" stopColor="var(--traj-active)" stopOpacity="0" />
              <stop offset="30%" stopColor="var(--traj-active)" stopOpacity="0.85" />
              <stop offset="50%" stopColor="var(--traj-highlight-1)" stopOpacity="1" />
              <stop offset="70%" stopColor="var(--traj-active)" stopOpacity="0.85" />
              <stop offset="100%" stopColor="var(--traj-active)" stopOpacity="0" />
              <animateTransform
                attributeName="gradientTransform"
                type="translate"
                values="-2 0; 26 0"
                keyTimes="0; 1"
                calcMode="spline"
                keySplines="0.22 1 0.36 1"
                dur="1.85s"
                repeatCount="indefinite"
              />
            </linearGradient>
          </defs>
          <path
            d="M 3 8 H 19"
            stroke={`url(#${gradId}-mini-l)`}
            strokeWidth="1.55"
            strokeLinecap="round"
          />
        </>
      ) : null}
      {/* Origin commit */}
      <circle cx="4.5" cy="8" r="2" fill="var(--traj-halo)" stroke={trunkStroke} strokeWidth="1.3" />
      {/* Middle / edit node */}
      {hasEdits ? (
        <>
          <path
            d="M 11.5 3.9 L 15.6 8 L 11.5 12.1 L 7.4 8 Z"
            fill="var(--traj-halo)"
          />
          <path
            d="M 11.5 5.1 L 14.4 8 L 11.5 10.9 L 8.6 8 Z"
            fill="var(--traj-edit)"
          />
        </>
      ) : (
        <circle cx="11.5" cy="8" r="1.7" fill={trunkStroke} fillOpacity={0.75} />
      )}
      {/* Tail cap */}
      {stopped ? (
        <path
          d="M 18.5 4.75 V 11.25"
          stroke="var(--traj-stopped)"
          strokeWidth="1.6"
          strokeLinecap="round"
        />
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
          <circle
            cx="18"
            cy="8"
            r="2.1"
            fill={errored ? "var(--traj-error)" : "var(--traj-active)"}
          />
        </>
      )}
    </svg>
  );
}
