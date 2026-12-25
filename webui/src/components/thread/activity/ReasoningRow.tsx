import { useTranslation } from "react-i18next";

import { LoadingRing } from "@/components/ui/loading-ring";
import { cn } from "@/lib/utils";

import { ActivityStep } from "./ActivityStep";
import { compactReasoningPreview } from "./reasoning-preview";

export function reasoningLabel(preview: string) {
  const animateLabel = preview.length <= 512;
  const label = animateLabel ? preview : preview.slice(0, 512).replace(/[\uD800-\uDBFF]$/, "") + "…";
  return { label, animateLabel, contentClassName: "overflow-hidden" };
}

export function ReasoningRow({ text, streaming, className }: {
  text: string;
  streaming: boolean;
  className?: string;
}) {
  const { t } = useTranslation();
  const fallback = streaming
    ? t("message.reasoningStreaming", { defaultValue: "Thinking…" })
    : t("message.reasoning", { defaultValue: "Thinking" });
  const preview = compactReasoningPreview(text) || fallback;
  const marker = streaming ? (
    <LoadingRing data-testid="activity-reasoning-marker" data-state="thinking" className="h-3 w-3 shrink-0 text-muted-foreground/70" />
  ) : (
    <span
      data-testid="activity-reasoning-marker"
      data-state="done"
      className="block h-3.5 w-[2px] shrink-0 rounded-full bg-muted-foreground/40"
      aria-hidden
    />
  );
  return (
    <ActivityStep
      {...reasoningLabel(preview)}
      marker={marker}
      active={streaming}
      tone={streaming ? "active" : "neutral"}
      tooltipContent={preview}
      labelClassName="font-normal italic text-foreground/[0.66]"
      className={cn("py-1.5", className)}
    />
  );
}
