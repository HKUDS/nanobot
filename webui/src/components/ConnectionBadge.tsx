import { useTranslation } from "react-i18next";

import { HoverHint } from "@/components/ui/hover-hint";
import { cn } from "@/lib/utils";
import type { ConnectionStatus } from "@/lib/types";

export function ConnectionBadge({ status, className }: { status: ConnectionStatus; className?: string }) {
  const { t } = useTranslation();
  const label = t(`connection.${status}`);
  const connecting = status === "connecting" || status === "reconnecting";
  const color = connecting ? "text-amber-700 dark:text-amber-300"
    : status === "open" ? "text-emerald-700 dark:text-emerald-400"
    : status === "error" ? "text-destructive" : "text-muted-foreground";

  return (
    <HoverHint content={label} side="bottom">
      <span role="status" aria-live="polite" className={cn(
        "inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-full transition-colors duration-200 hover:bg-sidebar-accent/65",
        className,
      )}>
        <span className={cn("relative flex h-2 w-2", color)} aria-hidden>
          {(connecting || status === "error") && (
            <span className="absolute inline-flex h-full w-full motion-safe:animate-ping rounded-full bg-current opacity-75" />
          )}
          <span className="relative inline-flex h-2 w-2 rounded-full bg-current transition-colors duration-200" />
        </span>
        <span className="sr-only">{label}</span>
      </span>
    </HoverHint>
  );
}
