import { useTranslation } from "react-i18next";

import { MarkdownText } from "@/components/MarkdownText";
import { DisclosureContent } from "@/components/ui/disclosure";
import { LoadingRing } from "@/components/ui/loading-ring";
import { ChevronRight } from "@/icons";
import { cn } from "@/lib/utils";

import { ActivityStep, useRowDisclosure } from "./ActivityStep";
import { compactReasoningPreview } from "./reasoning-preview";

export function reasoningLabel(preview: string) {
  const animateLabel = preview.length <= 512;
  const label = animateLabel ? preview : preview.slice(0, 512).replace(/[\uD800-\uDBFF]$/, "") + "…";
  return { label, animateLabel, contentClassName: "overflow-hidden" };
}

export function ReasoningRow({ text, streaming, className, onOpenFilePreview }: {
  text: string;
  streaming: boolean;
  className?: string;
  onOpenFilePreview?: (path: string) => void;
}) {
  const { t } = useTranslation();
  const { id, open, mounted, toggle, release, trigger } = useRowDisclosure();
  const trimmed = text.trim();
  const expandable = trimmed.length > 0;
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
    <div data-testid="reasoning-row" className={cn("min-w-0", className)}>
      <div
        onClick={expandable ? (event) => {
          if ((event.target as Element | null)?.closest("button, a") || window.getSelection()?.toString()) return;
          toggle();
        } : undefined}
        className={cn("group/reasoning flex min-w-0 items-center gap-1", expandable && "cursor-pointer")}
      >
        <ActivityStep
          {...reasoningLabel(preview)}
          marker={marker}
          active={streaming}
          tone={streaming ? "active" : "neutral"}
          tooltipContent={open ? undefined : preview}
          labelClassName={cn(
            "font-normal italic text-foreground/[0.66] transition-colors",
            expandable && "group-hover/reasoning:text-foreground/85",
          )}
          className="min-w-0 flex-1 py-1.5"
        />
        {expandable && (
          <button
            type="button"
            data-testid="reasoning-row-toggle"
            {...trigger}
            aria-label={open
              ? t("message.collapseReasoning", { defaultValue: "Collapse thinking" })
              : t("message.expandReasoning", { defaultValue: "Expand thinking" })}
            onClick={toggle}
            className="touch-target inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-mark text-muted-foreground/60 transition-colors hover:bg-muted/50 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          >
            <ChevronRight
              className={cn("h-3 w-3 transition-transform duration-200 motion-reduce:transition-none", open && "rotate-90 text-foreground/80")}
              aria-hidden
            />
          </button>
        )}
      </div>
      {expandable && (
        <DisclosureContent id={id} open={open} onExitComplete={release}>
          {mounted && (
            <div
              data-testid="reasoning-row-content"
              className="ms-[1.625rem] pb-1.5 pt-0.5 text-[12px] leading-5 text-muted-foreground/85"
            >
              <MarkdownText
                className="text-[12px] leading-5 [&_li]:my-0.5 [&_ol]:my-1 [&_p]:my-1 [&_ul]:my-1"
                streaming={streaming}
                onOpenFilePreview={onOpenFilePreview}
              >
                {trimmed}
              </MarkdownText>
            </div>
          )}
        </DisclosureContent>
      )}
    </div>
  );
}
