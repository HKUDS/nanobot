import { useCallback, useId, useRef, useState, type CSSProperties, type ReactNode } from "react";
import { m } from "motion/react";
import type { IconComponent } from "@/icons";

import { MOTION_EASE } from "@/components/ui/motion-presets";
import { useMotionAllowed } from "@/components/ui/motion-primitives";
import { StreamingLabelSheen } from "@/components/ui/streaming-label-sheen";
import { formControlFocusClassName } from "@/components/ui/form-control";
import { HoverHint } from "@/components/ui/tooltip";
import { cn } from "@/lib/utils";

export const TRAJECTORY_ROW_CLASS = "trajectory-row-line flex min-h-[26px] min-w-0 items-center gap-1.5 rounded-md px-1.5 py-0.5 text-[12px] leading-5";
export type ActivityStepTone = "neutral" | "active" | "success" | "error";

interface ActivityStepProps {
  icon?: IconComponent;
  marker?: ReactNode;
  markerLabel?: string;
  showMarker?: boolean;
  label: ReactNode;
  target?: ReactNode;
  targetMono?: boolean;
  targetClassName?: string;
  detail?: string;
  aside?: ReactNode;
  tooltipContent?: ReactNode;
  ariaLabel?: string;
  active?: boolean;
  animateLabel?: boolean;
  tone?: ActivityStepTone;
  className?: string;
  contentClassName?: string;
  labelClassName?: string;
  animateEnter?: boolean;
  enterDelay?: number;
  style?: CSSProperties;
}

type LineProps = Pick<ActivityStepProps,
  "label" | "target" | "targetMono" | "aside" | "active" | "marker" | "labelClassName" | "targetClassName" | "animateLabel"
> & {
  anchorIndex?: number;
  error?: boolean;
  tooltip?: string;
  primaryAction?: boolean;
};

export function useRowDisclosure(onLayoutChange?: () => void) {
  const id = useId();
  const [state, setState] = useState<"open" | "closing" | "closed">("closed");
  const open = state === "open";
  const change = useCallback((next: typeof state) => {
    setState(next);
    if (onLayoutChange) requestAnimationFrame(onLayoutChange);
  }, [onLayoutChange]);
  const release = useCallback(() => change("closed"), [change]);
  return {
    id, open, mounted: state !== "closed", toggle: () => change(open ? "closing" : "open"), release,
    trigger: { "aria-expanded": open, "aria-controls": id },
  };
}

export function toolLabel({ label, detail, aside }: { label: string; detail: string; aside?: string }) {
  return { label, target: detail || undefined, aside: aside || undefined };
}

// An anchored line is part of the timeline; an unanchored one is a compact wheel step.
export function ToolLine({ anchorIndex, primaryAction, error, tooltip, ...line }: LineProps) {
  const { label, active, marker, target } = line;
  if (anchorIndex !== undefined) {
    return <ActivityLine {...line} primaryAction={primaryAction} anchorIndex={anchorIndex} tone={error ? "error" : undefined} tooltipContent={tooltip} />;
  }
  const prompt = label === "$";
  return (
    <ActivityStep
      {...line}
      showMarker={Boolean(marker)}
      animateLabel={line.animateLabel ?? !prompt}
      tone={error ? "error" : active ? "active" : "success"}
      className="text-[12px]"
      labelClassName={cn(
        "font-normal",
        error ? "text-destructive/85" : prompt ? "font-mono text-[11.5px] text-muted-foreground/60"
          : target && !primaryAction ? "text-muted-foreground" : "text-foreground/85",
        line.labelClassName,
      )}
      targetClassName={cn(primaryAction ? "text-muted-foreground" : error ? "text-destructive/85" : "text-foreground/85", line.targetClassName)}
      tooltipContent={tooltip}
    />
  );
}

function ActivityLine({
  anchorIndex, primaryAction, marker, label, target, targetMono, targetClassName, detail, aside,
  tooltipContent, active, animateLabel = true, tone, labelClassName,
}: ActivityStepProps & Pick<LineProps, "anchorIndex" | "primaryAction">) {
  const ref = useRef<HTMLDivElement>(null);
  const commit = anchorIndex !== undefined;
  const error = tone === "error";
  const hasTarget = target != null && target !== "";
  const secondary = hasTarget || Boolean(detail);
  const targetText = typeof target === "string" ? target : undefined;
  const parts = [label, targetText, detail, typeof aside === "string" ? aside : undefined].filter(Boolean);
  const text = typeof label === "string" ? parts.join("\n") : undefined;
  const hint = tooltipContent ?? text;
  const focusable = commit ? Boolean(hint) : typeof label === "string";
  const accessible = commit
    ? (typeof hint === "string" && hint ? hint.replace(/\n+/g, ", ") : undefined)
    : focusable && (targetText || detail) ? parts.join(", ") : undefined;
  const wrapAside = commit && typeof aside === "string";
  const suffix = aside != null && aside !== "" ? (
    <>{" "}<span className={cn(
      "shrink-0 text-[11px] font-normal tabular-nums",
      wrapAside && "max-w-full whitespace-normal [overflow-wrap:anywhere]",
      commit ? ["leading-4", error ? "text-destructive/85" : "text-muted-foreground/70"]
        : error ? "text-destructive/[0.82]" : "text-muted-foreground/75",
    )}>{aside}</span></>
  ) : null;
  const line = (
    <div
      ref={ref}
      data-trajectory-anchor={commit && anchorIndex >= 0 ? anchorIndex : undefined}
      data-testid="activity-line"
      tabIndex={focusable ? 0 : undefined}
      aria-label={accessible}
      className={cn(
        commit ? TRAJECTORY_ROW_CLASS : "flex min-w-0 items-center gap-2 overflow-hidden whitespace-nowrap",
        (!commit || focusable) && formControlFocusClassName,
      )}
    >
      {commit && marker ? <span data-activity-marker="" className="inline-flex h-5 shrink-0 items-center">{marker}</span> : null}
      <span className={cn("flex min-w-0 flex-1 items-baseline", commit ? "gap-1.5 overflow-hidden whitespace-nowrap" : secondary && "gap-1.5",
        wrapAside && "flex-wrap gap-y-0")}>
        {commit ? (
          <span
            data-sheen-text={active && typeof label === "string" ? label : undefined}
            className={cn(
              "block min-w-0 truncate font-normal leading-5",
              hasTarget ? "max-w-[52%] shrink-0" : "shrink",
              active && "streaming-text-sheen",
              error ? "text-destructive/85" : primaryAction || !hasTarget ? "text-foreground/85" : "text-muted-foreground",
            )}
          >
            {label}
          </span>
        ) : (
          <StreamingLabelSheen
            active={!!active && animateLabel}
            className={cn(
              "min-w-0 truncate font-medium",
              secondary ? "max-w-[55%] shrink-0" : "flex-1",
              error ? "text-destructive/[0.86]" : secondary ? "text-foreground/[0.78]" : "text-muted-foreground",
              labelClassName,
            )}
          >
            {label}
          </StreamingLabelSheen>
        )}
        {hasTarget ? (
          <>{" "}<span className={cn(
            "min-w-0 truncate font-normal",
            commit ? "shrink leading-5" : "flex-1",
            targetMono && "font-mono text-[11.5px] tracking-[-0.01em]",
            commit && !targetMono && !primaryAction ? "text-foreground/85" : "text-muted-foreground",
            targetClassName,
          )}>{target}</span></>
        ) : null}
        {detail ? (
          <>{" "}<span className={cn("min-w-0 truncate font-normal text-muted-foreground/80", target ? "shrink-0 text-[11.5px]" : "flex-1")}>
            {detail}
          </span></>
        ) : null}
        {commit && suffix}
      </span>
      {!commit && suffix}
    </div>
  );
  if (!focusable) return line;
  return (
    <HoverHint
      content={hint}
      contentClassName={cn("max-w-[min(34rem,calc(100vw-2rem))] font-mono text-[11.5px] leading-relaxed", !commit && "whitespace-pre-wrap break-words")}
      shouldOpen={tooltipContent !== undefined && (commit || tooltipContent !== text) ? undefined : () =>
        Array.from(ref.current?.querySelectorAll<HTMLElement>(".truncate") ?? []).some(el => el.scrollWidth > el.clientWidth)}
    >
      {line}
    </HoverHint>
  );
}

export function ActivityStep(props: ActivityStepProps) {
  const { icon: Icon, marker, markerLabel, showMarker = true, animateEnter, enterDelay = 0 } = props;
  const motionAllowed = useMotionAllowed();
  const activityMarker = showMarker && (
    <span
      data-activity-marker=""
      className={cn("flex h-5 w-[1.125rem] shrink-0 items-center justify-center", markerLabel && ["rounded-sm", formControlFocusClassName])}
      aria-hidden={markerLabel ? undefined : true}
      role={markerLabel ? "img" : undefined}
      aria-label={markerLabel}
      tabIndex={markerLabel ? 0 : undefined}
    >
      {marker ?? (
        <span className={cn(
          "grid h-3.5 w-3.5 place-items-center transition-colors",
          props.tone === "error" ? "text-destructive/[0.82]" : props.active ? "text-foreground/75" : "text-muted-foreground/75",
        )}>
          {Icon ? <Icon className="h-3.5 w-3.5" aria-hidden /> : null}
        </span>
      )}
    </span>
  );
  const root = {
    "data-testid": "activity-step",
    "aria-label": props.ariaLabel,
    style: props.style,
    className: cn(
      "activity-step-row relative grid min-w-0 items-center py-0.5 text-[12.5px] leading-5",
      showMarker ? "grid-cols-[1.125rem_minmax(0,1fr)] gap-2" : "grid-cols-1",
      props.className,
    ),
  };
  const content = (
    <>
      {activityMarker && markerLabel ? <HoverHint content={markerLabel}>{activityMarker}</HoverHint> : activityMarker}
      <div className={cn("min-w-0", props.contentClassName)}><ActivityLine {...props} /></div>
    </>
  );
  if (!animateEnter || !motionAllowed) return <div {...root}>{content}</div>;
  return (
    <m.div
      {...root}
      initial={{ opacity: 0, y: 4, filter: "blur(2px)" }}
      animate={{ opacity: 1, y: 0, filter: "blur(0px)" }}
      transition={{ duration: 0.22, delay: enterDelay, ease: MOTION_EASE }}
    >
      {content}
    </m.div>
  );
}
