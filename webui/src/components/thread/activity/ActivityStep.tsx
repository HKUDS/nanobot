import { useRef, useState, type CSSProperties, type ReactNode } from "react";
import { motion } from "motion/react";
import type { IconComponent } from "@/icons";

import { MOTION_EASE } from "@/components/ui/motion-presets";
import { useMotionAllowed } from "@/components/ui/motion-primitives";
import { StreamingLabelSheen } from "@/components/ui/streaming-label-sheen";
import { formControlFocusClassName } from "@/components/ui/form-control";
import { HoverHint, Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@/components/ui/tooltip";
import { cn } from "@/lib/utils";

export type ActivityStepTone = "neutral" | "active" | "success" | "error";

export interface ActivityStepProps {
  icon?: IconComponent;
  marker?: ReactNode;
  markerLabel?: string;
  showMarker?: boolean;
  label: ReactNode;
  target?: ReactNode;
  targetMono?: boolean;
  targetClassName?: string;
  detail?: string;
  detailClassName?: string;
  aside?: ReactNode;
  asideClassName?: string;
  tooltipContent?: ReactNode;
  ariaLabel?: string;
  active?: boolean;
  animateLabel?: boolean;
  tone?: ActivityStepTone;
  className?: string;
  contentClassName?: string;
  labelClassName?: string;
  markerClassName?: string;
  trailing?: ReactNode;
  animateEnter?: boolean;
  enterDelay?: number;
  style?: CSSProperties;
}

export function ActivityStep({
  icon: Icon,
  marker,
  markerLabel,
  showMarker = true,
  label,
  target,
  targetMono = false,
  targetClassName,
  detail,
  detailClassName,
  aside,
  asideClassName,
  tooltipContent,
  ariaLabel,
  active = false,
  animateLabel = true,
  tone = active ? "active" : "neutral",
  className,
  contentClassName,
  labelClassName,
  markerClassName,
  trailing,
  animateEnter = false,
  enterDelay = 0,
  style,
}: ActivityStepProps) {
  const lineRef = useRef<HTMLDivElement>(null);
  const [hintOpen, setHintOpen] = useState(false);
  const motionAllowed = useMotionAllowed();
  const hasSecondary = target !== undefined && target !== null && target !== ""
    || Boolean(detail);
  const targetText = typeof target === "string" ? target : undefined;
  const asideText = typeof aside === "string" ? aside : undefined;
  const textLabel = typeof label === "string"
    ? [label, targetText, detail, asideText].filter(Boolean).join("\n")
    : undefined;
  const activityMarker = (
    <span
      data-activity-marker=""
      className={cn(
        "flex h-5 w-[1.125rem] shrink-0 items-center justify-center",
        markerLabel && ["rounded-sm", formControlFocusClassName],
      )}
      aria-hidden={markerLabel ? undefined : true}
      role={markerLabel ? "img" : undefined}
      aria-label={markerLabel}
      tabIndex={markerLabel ? 0 : undefined}
    >
      {marker ?? (
        <span
          className={cn(
            "grid h-3.5 w-3.5 place-items-center transition-colors",
            tone === "error"
              ? "text-destructive/[0.82]"
              : active
                ? "text-foreground/75"
                : "text-muted-foreground/75",
            markerClassName,
          )}
        >
          {Icon ? <Icon className="h-3.5 w-3.5" aria-hidden /> : null}
        </span>
      )}
    </span>
  );

  const line = (
    <div
      ref={lineRef}
      data-testid="activity-line"
      tabIndex={typeof label === "string" ? 0 : undefined}
      aria-label={
        typeof label === "string" && (targetText || detail)
          ? [label, targetText, detail, asideText].filter(Boolean).join(", ")
          : undefined
      }
      className={cn(
        "flex min-w-0 items-center gap-2 overflow-hidden whitespace-nowrap",
        formControlFocusClassName,
      )}
    >
      <span className={cn("flex min-w-0 flex-1 items-baseline", hasSecondary && "gap-1.5")}>
        <StreamingLabelSheen
          active={active && animateLabel}
          className={cn(
            "min-w-0 truncate font-medium",
            hasSecondary ? "max-w-[55%] shrink-0" : "flex-1",
            tone === "error"
              ? "text-destructive/[0.86]"
              : hasSecondary
                ? "text-foreground/[0.78]"
                : "text-muted-foreground",
            labelClassName,
          )}
        >
          {label}
        </StreamingLabelSheen>
        {target !== undefined && target !== null && target !== "" ? (
          <>
            {" "}
            <span
              className={cn(
                "min-w-0 flex-1 truncate font-normal",
                targetMono
                  ? "font-mono text-[11.5px] tracking-[-0.01em] text-muted-foreground"
                  : "text-muted-foreground",
                targetClassName,
              )}
            >
              {target}
            </span>
          </>
        ) : null}
        {detail ? (
          <>
            {" "}
            <span
              className={cn(
                "min-w-0 truncate font-normal text-muted-foreground/80",
                target ? "shrink-0 text-[11.5px]" : "flex-1",
                detailClassName,
              )}
            >
              {detail}
            </span>
          </>
        ) : null}
      </span>
      {aside !== undefined && aside !== null && aside !== "" ? (
        <>
          {" "}
          <span
            className={cn(
              "shrink-0 text-[11px] font-normal tabular-nums",
              tone === "error" ? "text-destructive/[0.82]" : "text-muted-foreground/75",
              asideClassName,
            )}
          >
            {aside}
          </span>
        </>
      ) : null}
      {trailing}
    </div>
  );

  const rootClassName = cn(
    "activity-step-row relative grid min-w-0 items-center py-0.5 text-[12.5px] leading-5",
    showMarker ? "grid-cols-[1.125rem_minmax(0,1fr)] gap-2" : "grid-cols-1",
    className,
  );
  const content = (
    <>
      {showMarker ? markerLabel ? (
        <HoverHint content={markerLabel}>{activityMarker}</HoverHint>
      ) : activityMarker : null}
      <div className={cn("min-w-0", contentClassName)}>
        {typeof label === "string" ? (
          <TooltipProvider>
            <Tooltip open={hintOpen} onOpenChange={(open) => {
              const truncated = Array.from(lineRef.current?.querySelectorAll<HTMLElement>(".truncate") ?? [])
                .some((element) => element.scrollWidth > element.clientWidth);
              setHintOpen(open && (truncated || (tooltipContent !== undefined && tooltipContent !== textLabel)));
            }}>
              <TooltipTrigger asChild>{line}</TooltipTrigger>
              <TooltipContent side="top" className="max-w-[min(34rem,calc(100vw-2rem))] whitespace-pre-wrap break-words font-mono text-[11.5px] leading-relaxed">
                {tooltipContent ?? textLabel}
              </TooltipContent>
            </Tooltip>
          </TooltipProvider>
        ) : line}
      </div>
    </>
  );

  if (animateEnter && motionAllowed) {
    return (
      <motion.div
        data-testid="activity-step"
        aria-label={ariaLabel}
        initial={{ opacity: 0, y: 4, filter: "blur(2px)" }}
        animate={{ opacity: 1, y: 0, filter: "blur(0px)" }}
        transition={{ duration: 0.22, delay: enterDelay, ease: MOTION_EASE }}
        className={rootClassName}
        style={style}
      >
        {content}
      </motion.div>
    );
  }

  return (
    <div
      data-testid="activity-step"
      aria-label={ariaLabel}
      className={rootClassName}
      style={style}
    >
      {content}
    </div>
  );
}
