import { useState, type ReactNode } from "react";
import { m } from "motion/react";
import { ChevronDown } from "@/icons";
import { MOTION_EASE } from "@/components/ui/motion-presets";
import { useMotionAllowed } from "@/components/ui/motion-primitives";
import { cn } from "@/lib/utils";

export function ConnectionDetails({ summary, children, lazy = false, className, summaryClassName }: {
  summary: string;
  children: ReactNode;
  lazy?: boolean;
  className: string;
  summaryClassName?: string;
}) {
  const allowed = useMotionAllowed();
  const [phase, setPhase] = useState<"closed" | "open" | "closing">("closed");
  const open = phase === "open";
  const mounted = open || (allowed && phase === "closing");
  const collapsed = { height: 0, opacity: 0, y: -4 };
  return (
    <details open={mounted} className={className}>
      <summary onClick={(event) => {
        event.preventDefault();
        setPhase(!open ? "open" : allowed ? "closing" : "closed");
      }} className={cn(
        "flex cursor-pointer list-none items-center gap-1.5 select-none transition-colors hover:text-foreground [&::-webkit-details-marker]:hidden",
        summaryClassName,
      )}>
        <ChevronDown aria-hidden className={cn(
          "h-3.5 w-3.5 shrink-0 transition-transform duration-200 motion-reduce:transition-none",
          open && "rotate-180",
        )} />
        <span>{summary}</span>
      </summary>
      {!allowed ? children : (!lazy || mounted) && (
        <m.div initial={lazy ? collapsed : false} animate={open ? { height: "auto", opacity: 1, y: 0 } : collapsed}
          transition={{ duration: 0.22, ease: MOTION_EASE }}
          onAnimationComplete={() => { if (!open) setPhase("closed"); }} className="overflow-hidden">
          {children}
        </m.div>
      )}
    </details>
  );
}
