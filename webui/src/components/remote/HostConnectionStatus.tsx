import { CircleAlert } from "@/icons";
import { useTranslation } from "react-i18next";
import { LoadingRing } from "@/components/ui/loading-ring";
import { BlurMorph } from "@/components/ui/motion-primitives";
import { cn } from "@/lib/utils";

import type { HostConnectionState } from "./remote-context";

/** Connectivity is independent of which host the user is currently viewing. */
export function HostConnectionStatus({ state, compact = false }: {
  state: HostConnectionState;
  compact?: boolean;
}) {
  const { t } = useTranslation();
  const label = t(`connection.${state}`);
  return <span role="status" title={compact ? label : undefined} className="inline-flex shrink-0 items-center gap-1.5 text-xs text-muted-foreground">
    <BlurMorph contentKey={state} variant="icon" className="h-3.5 w-3.5">
      {state === "connecting" ? <LoadingRing className="h-3.5 w-3.5" />
        : state === "error" ? <CircleAlert aria-hidden className="h-3.5 w-3.5 text-amber-600 dark:text-amber-400" />
        : <span aria-hidden className={cn("h-1.5 w-1.5 rounded-full transition-colors duration-200", state === "open" ? "bg-emerald-500" : "bg-muted-foreground/40")} />}
    </BlurMorph>
    {compact ? <span className="sr-only">{label}</span> : <BlurMorph contentKey={state} className="justify-start">{label}</BlurMorph>}
  </span>;
}
