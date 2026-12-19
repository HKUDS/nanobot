import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";

import { usePageVisibility } from "@/hooks/usePageVisibility";
import { useThreadVisibility } from "@/hooks/useThreadVisibility";
import type { ToolProgressEvent } from "@/lib/types";
import { cn } from "@/lib/utils";
import {
  clockSleepSeconds,
  describeClockActivity,
  type ClockIconProps,
  type ClockPresentation,
} from "./clock-activity-model";
import type { GenericToolStatus } from "./generic-tool-model";

export function useClockPresentation(
  event: ToolProgressEvent | undefined,
  status: GenericToolStatus,
  error: string | undefined,
  turnActive: boolean,
): ClockPresentation {
  const { t, i18n } = useTranslation();
  const pageVisible = usePageVisibility();
  const threadVisible = useThreadVisibility();
  const [mountMs] = useState(() => Date.now());
  const [nowMs, setNowMs] = useState(() => Date.now());
  const liveWait = turnActive && status === "running" && clockSleepSeconds(event) > 0;

  useEffect(() => {
    if (!liveWait || !pageVisible || !threadVisible) return undefined;
    setNowMs(Date.now());
    const timer = window.setInterval(() => setNowMs(Date.now()), 1_000);
    return () => window.clearInterval(timer);
  }, [liveWait, pageVisible, threadVisible]);

  return describeClockActivity({
    event, status, error, turnActive, nowMs, fallbackStartedAtMs: mountMs,
    locale: i18n.resolvedLanguage || i18n.language || "en", t,
  });
}

/** Custom 16x16 horology glyph: local-time dial for reads, stopwatch with progress arc for waits. */
export function ClockActivityIcon({
  mode, active = false, error = false, interrupted = false, progress, handAngles, className,
}: ClockIconProps & { className?: string }) {
  const isWait = mode === "wait";
  const cy = isWait ? 9.05 : 8;
  const r = isWait ? 6.1 : 6.2;
  const hourAngle = handAngles?.hour ?? 300;
  const minuteAngle = handAngles?.minute ?? 60;
  const clamped = Math.max(0, Math.min(1, progress ?? (active ? 0.15 : 1)));
  const accent = error ? "var(--traj-error)" : active ? "var(--traj-active)" : interrupted ? "var(--traj-stopped)" : "currentColor";

  return (
    <svg
      viewBox="0 0 16 16" width="16" height="16" fill="none" aria-hidden="true"
      data-icon="clock-activity" data-clock-mode={mode}
      data-clock-state={error ? "error" : active ? "running" : interrupted ? "woken" : "done"}
      className={cn(
        "h-3.5 w-3.5 shrink-0",
        error ? "text-destructive/85" : active ? "text-[var(--traj-active)]" : "text-muted-foreground",
        className,
      )}
    >
      {isWait ? (
        <path d="M 6.45 1.1 H 9.55 M 8 1.1 V 2.85" stroke="currentColor" strokeOpacity={active || error ? 0.9 : 0.72} strokeWidth="1.25" strokeLinecap="round" />
      ) : (
        <path d="M 8 2.75 V 3.5" stroke="currentColor" strokeOpacity="0.4" strokeWidth="1.1" strokeLinecap="round" />
      )}
      <circle cx="8" cy={cy} r={r} fill="currentColor" fillOpacity="0.06" />
      <circle cx="8" cy={cy} r={r} stroke="currentColor" strokeOpacity={error ? 0.85 : isWait && (active || interrupted) ? 0.24 : active ? 0.92 : 0.78} strokeWidth="1.25" />
      {isWait && !error && (active || interrupted) ? (
        <circle
          cx="8" cy={cy} r={r} pathLength={1} transform={`rotate(-90 8 ${cy})`}
          stroke={accent} strokeWidth="1.35" strokeLinecap="round" strokeDasharray="1 1"
          strokeDashoffset={(1 - clamped).toFixed(4)} className="clock-activity-progress"
        />
      ) : null}
      {error ? (
        <>
          <path d={`M 8 ${cy - 2.75} V ${cy + 0.55}`} stroke="currentColor" strokeWidth="1.25" strokeLinecap="round" />
          <circle cx="8" cy={cy + 2.6} r="0.72" fill="currentColor" />
        </>
      ) : active ? (
        <>
          {!isWait ? <path d="M 8 8 L 10.1 9.3" stroke="currentColor" strokeOpacity="0.55" strokeWidth="1.25" strokeLinecap="round" /> : null}
          <g className={isWait ? "clock-activity-wait-sweep" : "clock-activity-sweep"} style={{ transformOrigin: `8px ${cy}px` }}>
            <path d={`M 8 ${cy} V ${cy - 3.7}`} stroke={accent} strokeWidth="1.25" strokeLinecap="round" />
          </g>
          <circle cx="8" cy={cy} r="0.85" fill={accent} />
        </>
      ) : (
        <>
          <g transform={`rotate(${hourAngle.toFixed(1)} 8 ${cy})`}>
            <path d={`M 8 ${cy} V ${cy - 2.7}`} stroke="currentColor" strokeWidth="1.25" strokeLinecap="round" />
          </g>
          <g transform={`rotate(${minuteAngle.toFixed(1)} 8 ${cy})`}>
            <path d={`M 8 ${cy} V ${cy - 3.85}`} stroke={interrupted ? accent : "currentColor"} strokeWidth="1.2" strokeLinecap="round" />
          </g>
          <circle cx="8" cy={cy} r="0.8" fill={interrupted ? accent : "currentColor"} />
        </>
      )}
    </svg>
  );
}
