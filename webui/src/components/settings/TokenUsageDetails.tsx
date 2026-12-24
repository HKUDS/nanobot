import { ChevronRight } from "@/icons";
import { useTranslation } from "react-i18next";
import { Dialog, DialogCloseButton, DialogContent, DialogLayoutContext, DialogTitle, DialogTrigger } from "@/components/ui/dialog";
import type { SettingsPayload } from "@/lib/types";
import { TokenUsageStudio } from "@/components/settings/TokenUsageStudio";
import type { DailySlot } from "@/components/settings/usage-activity";

type Usage = NonNullable<SettingsPayload["usage"]>;

export function TokenUsageDetails({
  usage,
  timeZone,
  days,
  onOpenChange,
  loading,
  error,
  onRetry,
}: {
  usage: Usage;
  timeZone?: string;
  days: DailySlot[];
  onOpenChange?: (open: boolean) => void;
  loading?: boolean;
  error?: boolean;
  onRetry?: () => void;
}) {
  const { t } = useTranslation();

  return (
    <DialogLayoutContext.Provider value={null}>
      <Dialog onOpenChange={onOpenChange}>
        <DialogTrigger asChild>
          <button
            type="button"
            className="group/details settings-hover flex shrink-0 items-center gap-0.5 rounded-full py-1 pe-2 ps-2.5 text-xs text-muted-foreground transition-colors hover:text-foreground focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
          >
            {t("settings.usage.viewDetails", { defaultValue: "View details" })}
            <ChevronRight
              className="size-3.5 transition-transform duration-150 group-hover/details:translate-x-0.5 motion-reduce:transition-none"
              aria-hidden
            />
          </button>
        </DialogTrigger>
        <DialogContent
          showCloseButton={false}
          className="max-h-[min(86vh,900px)] w-[min(1060px,calc(100vw-32px))] max-w-none select-none gap-5 overflow-y-auto p-5 sm:p-7"
          aria-describedby={undefined}
        >
          <div className="flex items-center justify-between gap-4">
            <div className="flex min-w-0 flex-wrap items-baseline gap-x-3 gap-y-1">
              <DialogTitle className="text-sm font-medium">{t("settings.usage.shortTitle", { defaultValue: "Token usage" })}</DialogTitle>
              <span className="text-[11px] text-muted-foreground">{t("settings.usage.last30Days", { defaultValue: "Last 30 days" })}</span>
            </div>
            <DialogCloseButton className="-my-1.5 -me-2" />
          </div>
          <TokenUsageStudio usage={usage} timeZone={timeZone} days={days} loading={loading} error={error} onRetry={onRetry} />
        </DialogContent>
      </Dialog>
    </DialogLayoutContext.Provider>
  );
}
