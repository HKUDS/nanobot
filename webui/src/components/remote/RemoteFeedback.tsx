import type { ReactNode } from "react";
import { m } from "motion/react";
import { AlertCircle } from "@/icons";
import { MOTION_SPRINGS } from "@/components/ui/motion-presets";
import { useMotionAllowed } from "@/components/ui/motion-primitives";

export function CheckMotion({ children, scale = 0.55, fade = true, className = "inline-flex shrink-0" }: {
  children: ReactNode; scale?: number; fade?: boolean; className?: string;
}) {
  if (!useMotionAllowed()) return <>{children}</>;
  return <m.span className={className} transition={MOTION_SPRINGS.bouncy}
    initial={fade ? { scale, opacity: 0 } : { scale }} animate={fade ? { scale: 1, opacity: 1 } : { scale: 1 }}>
    {children}
  </m.span>;
}

export function RemoteAlert({ message, spaced = false }: { message: string; spaced?: boolean }) {
  return <p role="alert" className={`remote-alert${spaced ? " mt-4" : ""} items-start gap-2 text-[13px] leading-5 text-foreground`}>
    <AlertCircle aria-hidden="true" className="mt-0.5 h-4 w-4 shrink-0 text-muted-foreground" /><span>{message}</span>
  </p>;
}
