import { useTranslation } from "react-i18next";

import { LoadingRing } from "@/components/ui/loading-ring";
import { cn } from "@/lib/utils";

import { ActivityStep } from "./ActivityStep";
import { compactReasoningPreview } from "./reasoning-preview";

export function ReasoningRow({
  text,
  streaming,
  className,
}: {
  text: string;
  streaming: boolean;
  className?: string;
}) {
  const { t } = useTranslation();
  const fallback = streaming
    ? t("message.reasoningStreaming", { defaultValue: "Thinking…" })
    : t("message.reasoning", { defaultValue: "Thinking" });
  const preview = compactReasoningPreview(text) || fallback;
  // CSS ellipsis still lays out the full string, including the animated copy.
  const truncated = preview.length > 512;
  const label = truncated
    ? preview.slice(0, 512).replace(/[\uD800-\uDBFF]$/, "") + "…"
    : preview;
  return (
    <ActivityStep
      marker={<ReasoningMarker streaming={streaming} />}
      active={streaming}
      animateLabel={!truncated}
      tone={streaming ? "active" : "neutral"}
      label={label}
      tooltipContent={preview}
      labelClassName="font-normal italic text-foreground/[0.66]"
      contentClassName="overflow-hidden"
      className={cn("py-1.5", className)}
    />
  );
}

function ReasoningMarker({ streaming }: { streaming: boolean }) {
  if (streaming) {
    return (
      <LoadingRing
        data-testid="activity-reasoning-marker"
        data-state="thinking"
        className="h-3 w-3 shrink-0 text-muted-foreground/70"
      />
    );
  }
  return (
    <span
      data-testid="activity-reasoning-marker"
      data-state="done"
      className="block h-3.5 w-[2px] shrink-0 rounded-full bg-[var(--activity-reasoning-bar)]"
      aria-hidden
    />
  );
}
