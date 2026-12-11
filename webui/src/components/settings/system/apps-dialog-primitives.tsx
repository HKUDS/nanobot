import type { ReactNode } from "react";
import { X } from "@/icons";

import { Button } from "@/components/ui/button";
import { DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { BlurMorph, RollingNumber } from "@/components/ui/motion-primitives";
import { cn } from "@/lib/utils";

export const APPS_DIALOG_CARD_CLASS =
  "rounded-floating border border-foreground/[0.08] bg-background/85 shadow-[0_1px_3px_hsl(var(--foreground)/0.04)] dark:border-white/[0.09] dark:bg-card/55";

export type AppsDialogStatusTone = "success" | "warning" | "neutral";

export function AppsDialogHeader({
  icon,
  title,
  description,
  statusLabel,
  statusTone,
  closeLabel,
  onClose,
  children,
}: {
  icon?: ReactNode;
  title: string;
  description: string;
  statusLabel: string;
  statusTone: AppsDialogStatusTone;
  closeLabel: string;
  onClose: () => void;
  children?: ReactNode;
}) {
  return (
    <div className="shrink-0 border-b border-foreground/[0.07] px-5 pt-4 pb-3.5 dark:border-white/[0.08] sm:px-6">
      <div className="flex items-center gap-3">
        {icon ? <div className="shrink-0">{icon}</div> : null}
        <div className="min-w-0 flex-1">
          <DialogTitle className="truncate text-[16.5px] font-semibold leading-6 tracking-[-0.015em]">
            {title}
          </DialogTitle>
          <DialogDescription className="sr-only">
            {description}
          </DialogDescription>
        </div>
        <div className="flex shrink-0 items-center gap-1.5">
          <AppsDialogStatusPill tone={statusTone}>{statusLabel}</AppsDialogStatusPill>
          <Button
            type="button"
            size="icon"
            variant="ghost"
            aria-label={closeLabel}
            onClick={onClose}
            className="-mr-1 h-8 w-8 shrink-0 rounded-full text-muted-foreground hover:bg-foreground/[0.06] hover:text-foreground dark:hover:bg-white/[0.08]"
          >
            <X className="h-4 w-4" aria-hidden />
          </Button>
        </div>
      </div>
      {children ? <div className="mt-3.5">{children}</div> : null}
    </div>
  );
}

export function AppsDialogStatusPill({
  children,
  tone,
}: {
  children: ReactNode;
  tone: AppsDialogStatusTone;
}) {
  const contentKey = `${tone}:${typeof children === "string" || typeof children === "number" ? children : "node"}`;
  return (
    <span
      className={cn(
        "inline-flex shrink-0 items-center gap-1.5 rounded-full ps-2.5 pe-3 py-1 text-[12px] font-medium ring-1 ring-inset transition-colors duration-200",
        tone === "success" && "bg-emerald-500/10 text-emerald-700 ring-emerald-500/20 dark:text-emerald-300 dark:ring-emerald-400/20",
        tone === "warning" && "bg-destructive/10 text-destructive ring-destructive/20",
        tone === "neutral" && "bg-foreground/[0.05] text-muted-foreground ring-foreground/[0.08] dark:bg-white/[0.07] dark:ring-white/[0.1]",
      )}
    >
      <span className={cn("h-1.5 w-1.5 rounded-full bg-current", tone === "neutral" && "opacity-55")} aria-hidden />
      <BlurMorph contentKey={contentKey} inline>{children}</BlurMorph>
    </span>
  );
}

export function AppsDialogTabBadge({ count, active }: { count: number; active: boolean }) {
  return (
    <span
      aria-hidden
      className={cn(
        "rounded-full px-1.5 py-0.5 text-[11px] font-medium leading-none tabular-nums transition-colors",
        active
          ? "bg-foreground/[0.08] text-foreground/80 dark:bg-white/[0.12] dark:text-foreground"
          : "bg-foreground/[0.06] text-muted-foreground dark:bg-white/[0.08]",
      )}
    >
      <RollingNumber value={count} />
    </span>
  );
}
