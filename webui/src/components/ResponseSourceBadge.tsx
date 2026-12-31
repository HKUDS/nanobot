import { useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { PresetProviderIcon } from "@/components/thread/ModelPresetBadge";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { HoverHint } from "@/components/ui/tooltip";
import { useOverlayEscapeFocus } from "@/hooks/useOverlayEscapeFocus";
import type { ResponseSource } from "@/lib/types";
import { cn } from "@/lib/utils";

export function MessageDetailsButton({ children, label, title = label, details, className, hintClassName, panelClassName, align }: {
  children: ReactNode;
  label: string;
  title?: string;
  details: ReactNode;
  className: string;
  hintClassName: string;
  panelClassName: string;
  align: "center" | "end";
}) {
  const [open, setOpen] = useState(false);
  const escapeFocus = useOverlayEscapeFocus();
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <HoverHint content={details} enabled={!open} side="top" align={align} contentClassName={hintClassName}>
        <PopoverTrigger asChild>
          <button type="button" {...escapeFocus.triggerProps} aria-label={label} className={cn(
            "touch-target inline-flex items-center focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
            className,
          )}>
            {children}
          </button>
        </PopoverTrigger>
      </HoverHint>
      <PopoverContent side="top" align="end" aria-label={title} {...escapeFocus.contentProps}
        onOpenAutoFocus={event => event.preventDefault()}
        className={cn("rounded-control px-3 text-xs", panelClassName)}>
        {details}
      </PopoverContent>
    </Popover>
  );
}

const SOURCE_WIDTH = "max-w-[min(18rem,calc(100vw-2rem))]";

export function FallbackResponseSources({ sources, showLabel = false, className, badgeClassName }: {
  sources?: ResponseSource[];
  showLabel?: boolean;
  className?: string;
  badgeClassName?: string;
}) {
  const { t } = useTranslation();
  const fallbacks = sources?.filter(source => source.fallback === true);
  if (!fallbacks?.length) return null;
  return (
    <div className={cn("flex min-w-0 max-w-full flex-wrap items-center gap-x-1 gap-y-1", className)}>
      {fallbacks.map(source => {
        const description = t("message.fallbackResponse", { preset: source.preset });
        return (
          <MessageDetailsButton key={JSON.stringify(source)} label={description} details={description}
            align="center" hintClassName={SOURCE_WIDTH} panelClassName={cn(SOURCE_WIDTH, "py-2 leading-relaxed break-words")}
            className={cn(
              "group min-h-7 min-w-0 max-w-full justify-center rounded-control text-muted-foreground transition-colors hover:text-foreground",
              showLabel ? "justify-start gap-[7px] ps-[7px] pe-2 text-sm hover:bg-muted/70" : "h-7 w-7 shrink-0",
              badgeClassName,
            )}>
            <PresetProviderIcon label={source.preset} modelDetail={source.model} provider={source.provider} isHero />
            {showLabel && <span className="min-w-0 max-w-48 truncate">{source.preset}</span>}
          </MessageDetailsButton>
        );
      })}
    </div>
  );
}
