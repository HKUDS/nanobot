import { useTranslation } from "react-i18next";

import { HoverHint } from "@/components/ui/hover-hint";
import { cn } from "@/lib/utils";
import type { ConnectionStatus } from "@/lib/types";

const COPY: Record<ConnectionStatus, { color: string }> = {
  idle: { color: "text-muted-foreground" },
  connecting: {
    color: "text-amber-700 dark:text-amber-300",
  },
  open: {
    color: "text-emerald-700 dark:text-emerald-400",
  },
  reconnecting: {
    color: "text-amber-700 dark:text-amber-300",
  },
  closed: {
    color: "text-muted-foreground",
  },
  error: {
    color: "text-destructive",
  },
};

export function ConnectionBadge({ status, className }: { status: ConnectionStatus; className?: string }) {
  const { t } = useTranslation();

  const meta = COPY[status];
  const pulsing =
    status === "connecting" ||
    status === "reconnecting" ||
    status === "error";
  const label = t(`connection.${status}`);
  return (
    <HoverHint content={label} side="bottom">
      <span
        className={cn(
          "inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-full transition-colors duration-200",
          "text-muted-foreground/70 hover:bg-sidebar-accent/65",
          meta.color,
          className,
        )}
        aria-live="polite"
        role="status"
      >
        <span className="relative flex h-2 w-2" aria-hidden>
          {pulsing && (
            <span className="absolute inline-flex h-full w-full motion-safe:animate-ping rounded-full bg-current opacity-75" />
          )}
          <span className="relative inline-flex h-2 w-2 rounded-full bg-current transition-colors duration-200" />
        </span>
        <span className="sr-only">{label}</span>
      </span>
    </HoverHint>
  );
}
