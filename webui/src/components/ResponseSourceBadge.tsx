import { useState } from "react";
import { useTranslation } from "react-i18next";
import { PresetProviderIcon } from "@/components/thread/ModelPresetBadge";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { HoverHint } from "@/components/ui/tooltip";
import { useOverlayEscapeFocus } from "@/hooks/useOverlayEscapeFocus";
import type { ResponseSource } from "@/lib/types";
import { cn } from "@/lib/utils";

export function FallbackResponseSources({
  sources,
  showLabel = false,
  className,
  badgeClassName,
}: {
  sources?: ResponseSource[];
  showLabel?: boolean;
  className?: string;
  badgeClassName?: string;
}) {
  const fallbacks = sources?.filter((source) => source.fallback === true) ?? [];
  if (fallbacks.length === 0) return null;
  return (
    <div className={cn("flex min-w-0 max-w-full flex-wrap items-center gap-x-1 gap-y-1", className)}>
      {fallbacks.map((source) => (
        <ResponseSourceBadge
          key={JSON.stringify(source)}
          source={source}
          showLabel={showLabel}
          className={badgeClassName}
        />
      ))}
    </div>
  );
}

/** A persisted invocation identity; deliberately independent of live settings. */
function ResponseSourceBadge({
  source,
  showLabel,
  className,
}: {
  source: ResponseSource;
  showLabel: boolean;
  className?: string;
}) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const escapeFocus = useOverlayEscapeFocus();
  const description = t("message.fallbackResponse", { preset: source.preset });
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <HoverHint content={description} enabled={!open} side="top" align="center"
        contentClassName="max-w-[min(18rem,calc(100vw-2rem))]">
        <PopoverTrigger asChild>
          <button type="button" {...escapeFocus.triggerProps} aria-label={description} className={cn(
            "group touch-target inline-flex min-h-7 min-w-0 max-w-full items-center justify-center rounded-control text-muted-foreground",
            "transition-colors hover:text-foreground",
            "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
            showLabel ? "justify-start gap-[7px] ps-[7px] pe-2 text-sm hover:bg-muted/70" : "h-7 w-7 shrink-0",
            className,
          )}>
            <PresetProviderIcon
              label={source.preset}
              modelDetail={source.model}
              provider={source.provider}
              isHero
            />
            {showLabel ? <span className="min-w-0 max-w-48 truncate">{source.preset}</span> : null}
          </button>
        </PopoverTrigger>
      </HoverHint>
      <PopoverContent side="top" align="end" aria-label={description} {...escapeFocus.contentProps}
        onOpenAutoFocus={(event) => event.preventDefault()}
        className="max-w-[min(18rem,calc(100vw-2rem))] rounded-control px-3 py-2 text-xs leading-relaxed break-words">
        {description}
      </PopoverContent>
    </Popover>
  );
}
