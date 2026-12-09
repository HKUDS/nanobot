import { useId, useState, type ReactNode } from "react";
import { motion } from "motion/react";
import { ACTIVITY_PATH, Activity } from "@/icons";

import { MOTION_EASE } from "@/components/ui/motion-presets";
import { useMotionAllowed } from "@/components/ui/motion-primitives";
import { cn } from "@/lib/utils";

interface ThinkingReasoningShellProps {
  active: boolean;
  expanded: boolean;
  contextual?: boolean;
  showHeader?: boolean;
  collapseLabel?: string;
  contentId?: string;
  label: string;
  preview?: ReactNode;
  compactPreview?: boolean;
  children: ReactNode;
  hasDetails?: boolean;
  onToggle: () => void;
}

export function ThinkingReasoningShell({
  active,
  expanded,
  contextual = false,
  showHeader = true,
  collapseLabel,
  contentId: providedContentId,
  label,
  preview,
  compactPreview = false,
  children,
  hasDetails = true,
  onToggle,
}: ThinkingReasoningShellProps) {
  const generatedContentId = useId();
  const contentId = providedContentId ?? generatedContentId;
  const motionAllowed = useMotionAllowed();
  const [hasExpanded, setHasExpanded] = useState(expanded);
  if (expanded && !hasExpanded) setHasExpanded(true);
  const headerClassName = cn(
    "touch-target inline-flex h-7 min-w-0 items-center gap-1.5 rounded-md px-1.5",
    compactPreview && "col-start-1 row-start-1",
  );
  const labelClassName = "min-w-0 truncate text-[12px] font-normal leading-4 tabular-nums";
  const headerLabel = (
    <span
      data-sheen-text={active ? label : undefined}
      className={cn(labelClassName, "text-muted-foreground", active && "streaming-text-sheen")}
    >
      {label}
    </span>
  );
  const headerContent = (
    <>
      <Activity className={cn("h-3.5 w-3.5 shrink-0", active ? "activity-current" : "text-muted-foreground")} aria-hidden>
        {active ? <path className="activity-current-trace" pathLength={100} d={ACTIVITY_PATH} /> : null}
      </Activity>
      {!compactPreview && headerLabel}
    </>
  );
  return (
    <div
      className="flex w-full max-w-[45rem] animate-in flex-col fade-in duration-300 motion-reduce:animate-none"
      data-state={active ? "thinking" : "done"}
      data-contextual-activity={contextual || undefined}
      data-block-context-rail={contextual && showHeader || undefined}
      data-block-context-expanded={contextual && expanded ? true : undefined}
    >
      {showHeader ? <div className={cn(
        "-ms-1.5 min-h-7 items-center",
        compactPreview ? "grid grid-cols-1" : "flex gap-1.5",
      )}>
        {hasDetails ? (
          <button
            type="button"
            data-thread-disclosure=""
            data-contextual-activity-disclosure
            data-contextual-activity-collapse={expanded || undefined}
            className={cn(
              headerClassName,
              "bg-transparent transition-colors hover:text-foreground",
              "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
            )}
            onClick={onToggle}
            aria-expanded={expanded}
            aria-controls={contentId}
            aria-label={expanded && collapseLabel ? `${label}, ${collapseLabel}` : label}
            aria-live={active ? "polite" : undefined}
          >
            {headerContent}
          </button>
        ) : (
          <div
            className={headerClassName}
            role="status"
            aria-label={label}
            aria-live={active ? "polite" : undefined}
          >
            {headerContent}
          </div>
        )}
        {preview ? (
          <div className={cn("min-w-0 flex-1", compactPreview && "pointer-events-none col-start-1 row-start-1 ms-7")}>
            {preview}
          </div>
        ) : null}
      </div> : null}

      {hasDetails ? (
        <div
          id={contentId}
          {...(!expanded ? { inert: "" } : {})}
          aria-hidden={!expanded}
          className={cn(
            "grid transition-[grid-template-rows,opacity] duration-150 ease-out motion-reduce:transition-none",
            expanded
              ? "grid-rows-[1fr] opacity-100"
              : "pointer-events-none grid-rows-[0fr] opacity-0",
          )}
        >
          <div className="relative min-h-0 overflow-hidden">
            {expanded ? (
              motionAllowed ? (
                <motion.span
                  data-contextual-activity-guide
                  aria-hidden
                  initial={{ scaleY: 0 }}
                  animate={{ scaleY: 1 }}
                  transition={{ duration: 0.22, ease: MOTION_EASE }}
                  className="pointer-events-none absolute inset-y-1 start-[0.4375rem] w-px origin-top rounded-full bg-border"
                />
              ) : (
                <span
                  data-contextual-activity-guide
                  aria-hidden
                  className="pointer-events-none absolute inset-y-1 start-[0.4375rem] w-px rounded-full bg-border"
                />
              )
            ) : null}
            <div
              data-testid={expanded ? "agent-activity-content" : undefined}
              className="mt-1 flex flex-col gap-0.5 pe-1 ps-6"
            >
              {hasExpanded ? children : null}
            </div>
          </div>
        </div>
      ) : null}
    </div>
  );
}
