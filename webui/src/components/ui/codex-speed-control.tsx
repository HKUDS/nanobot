import { Zap } from "@/icons";
import { useTranslation } from "react-i18next";

import { Button } from "@/components/ui/button";
import type { ValueField } from "@/components/ui/form-control";
import { HoverHint } from "@/components/ui/hover-hint";
import type { CodexFastMode } from "@/lib/types";
import { cn } from "@/lib/utils";

export function CodexSpeedControl({ value, onChange, ultrafastSupported }: ValueField<CodexFastMode> & { ultrafastSupported?: boolean }) {
  const { t } = useTranslation();
  const title = t("thread.composer.modelOptions.codexFast");
  const help = t("settings.providers.capabilityFastModeHelp");
  const modes = ultrafastSupported || value === "ultrafast" ? [true, "ultrafast"] as const : [true] as const;
  return (
    <div role="group" aria-label={title} className="inline-flex shrink-0 items-center gap-1">
      {modes.map((mode) => {
        const ultra = mode === "ultrafast";
        const label = ultra ? t("thread.composer.modelOptions.ultrafast") : title;
        const selected = value === mode;
        const iconClass = cn(
          ultra ? "relative size-3.5 shrink-0" : "size-3.5 shrink-0",
          "transition-transform duration-200 [transition-timing-function:cubic-bezier(0.34,1.56,0.64,1)] motion-reduce:transition-none",
          selected && (ultra ? "motion-safe:scale-105" : "motion-safe:scale-110"),
        );
        return (
          <HoverHint key={String(mode)} content={<><strong className="block">{label}</strong>{help}</>}>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              aria-label={label}
              aria-pressed={selected}
              className="group/speed h-7 min-w-7 shrink-0 rounded-full p-0 hover:bg-transparent active:bg-transparent aria-pressed:bg-transparent motion-safe:active:transform-none max-sm:h-11 max-sm:min-w-11"
              onClick={() => onChange(selected ? false : mode)}
            >
              <span className={cn(
                "inline-flex h-7 min-w-7 items-center justify-center gap-1 rounded-full px-2 text-[12px] font-medium leading-none transition-[background-color,color,transform] duration-150 [transition-timing-function:cubic-bezier(0.22,1,0.36,1)] motion-safe:group-active/speed:scale-95 motion-reduce:transition-none max-sm:h-8 max-sm:px-2.5",
                selected ? "bg-foreground text-background" : "bg-foreground/[0.07] text-muted-foreground group-hover/speed:bg-foreground/[0.12] group-hover/speed:text-foreground",
              )}>
                <span aria-hidden className="inline-flex items-center justify-center">
                  {ultra ? (
                    <span className={iconClass}>
                      <Zap className="absolute left-0 top-0 size-2.5 opacity-60" />
                      <Zap className="absolute bottom-0 right-0 size-2.5" />
                    </span>
                  ) : <Zap className={iconClass} />}
                </span>
                <span className="whitespace-nowrap">{label}</span>
              </span>
            </Button>
          </HoverHint>
        );
      })}
    </div>
  );
}
