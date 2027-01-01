import type { ReactNode } from "react";
import { TooltipContent } from "@/components/ui/tooltip";
import { cn } from "@/lib/utils";
import { UsageStackedChart, useUsageFormat } from "@/components/settings/usage-chart";
import { tokenSegments, type DailySlot, type WeeklyBucket } from "@/components/settings/usage-activity";

export function ActivityTooltip({ period, format, children, composition = false }: {
  period: DailySlot | WeeklyBucket;
  format: ReturnType<typeof useUsageFormat>;
  children: ReactNode;
  composition?: boolean;
}) {
  const { t, display, exact, percent, date } = format;
  const weekly = "startDate" in period;
  const title = weekly ? `${date(period.startDate)} – ${date(period.endDate)}` : period.date;
  const total = weekly ? period.totalTokens : period.usage?.total_tokens ?? 0;
  const requests = weekly ? period.requests : period.usage?.requests ?? 0;
  const failed = weekly ? 0 : period.usage?.failed_requests ?? 0;
  const observed = weekly ? period.cacheObservedInputTokens : period.usage?.cache_read_observed_input_tokens;
  const cached = weekly ? period.cacheReadTokens : period.usage?.cache_read_tokens ?? 0;
  return (
    <TooltipContent className={composition ? "min-w-56 select-none p-3" : "min-w-52 select-none p-3"}>
      <div className={cn(
        "mb-2 flex justify-between font-medium tabular-nums",
        !composition && "items-baseline",
        weekly ? "gap-4 text-xs" : "gap-6",
      )}>
        <span>{title}</span>
        <span title={exact(total)}>{display(total)}</span>
      </div>
      <dl className={composition ? "space-y-1.5" : "space-y-1.5 text-xs"}>
        {children}
        <div className={cn("flex justify-between gap-6", !weekly && "border-t border-border/50", !weekly && (composition ? "pt-2" : "pt-1.5"))}>
          <dt className="text-muted-foreground">{t("settings.usage.cacheHitRate", { defaultValue: "Cache hit rate" })}</dt>
          <dd className="tabular-nums">{observed && (!weekly || observed > 0) ? percent(cached / observed) : "-"}</dd>
        </div>
        <div className="flex justify-between gap-6">
          <dt className="text-muted-foreground">{t("settings.usage.requests", { defaultValue: "Requests" })}</dt>
          <dd className="tabular-nums">
            {display(requests)}
            {failed > 0 && (
              <span className="text-muted-foreground">
                {" "}({t("settings.usage.failedRequests", { defaultValue: "{{count}} failed", count: display(failed) })})
              </span>
            )}
          </dd>
        </div>
      </dl>
    </TooltipContent>
  );
}

export function useTokenDays() {
  const format = useUsageFormat();
  const { t, exact, display } = format;
  const series = [
    { label: t("settings.usage.cachedInput", { defaultValue: "Cached input" }), color: "bg-[#f4a949]/45 dark:bg-[#f4a949]/42" },
    { label: t("settings.usage.cacheWrite", { defaultValue: "Cache write" }), color: "bg-[#f4a949] dark:bg-[#ef8e30]/80" },
    { label: t("settings.usage.cacheMiss", { defaultValue: "Cache miss" }), color: "bg-[var(--usage-series-first)] dark:bg-[#fbcb89]" },
    { label: t("settings.usage.cacheUnknown", { defaultValue: "Cache status unknown" }), color: "bg-foreground/15" },
    { label: t("settings.usage.outputTokens", { defaultValue: "Output" }), color: "bg-[var(--content-link)]" },
    { label: t("settings.usage.otherTokens", { defaultValue: "Other tokens" }), color: "bg-[var(--usage-series-second)]" },
  ];
  const title = t("settings.usage.dailyTrend", { defaultValue: "Daily token usage" });

  function column(day: DailySlot, composition: boolean) {
    const { date, usage } = day;
    const total = usage?.total_tokens ?? 0;
    const requests = usage?.requests ?? 0;
    const base = t("settings.usage.cellTitle", {
      defaultValue: "{{date}}: {{tokens}} tokens, {{requests}} requests",
      date, tokens: exact(total), requests,
    });
    const values = tokenSegments(usage);
    const interactive = composition ? total !== 0 : total > 0 || requests > 0;
    const label = interactive ? `${base}; ${values.map((value, i) => `${series[i].label}: ${exact(value)}`).join(", ")}` : base;
    const tooltip = interactive && (
      <ActivityTooltip period={day} format={format} composition={composition}>
        {values.map((value, index) => {
          const show = composition ? index < 5 || value > 0 : index === 0 || index === 4 || (index === 1 && value > 0);
          if (!show) return null;
          return (
            <div key={index} className={cn("flex justify-between gap-6", composition && "items-center")}>
              {composition ? (
                <dt className="flex items-center gap-2 text-muted-foreground">
                  <span aria-hidden className={cn("size-2 shrink-0 rounded-full", series[index].color)} />
                  <span>{series[index].label}</span>
                </dt>
              ) : <dt className="text-muted-foreground">{series[index].label}</dt>}
              <dd className="tabular-nums" title={exact(value)}>{display(value)}</dd>
            </div>
          );
        })}
      </ActivityTooltip>
    );
    return { date, total, values, label, tooltip };
  }
  return { t, series, title, column };
}

export function TokenUsageDailyComposition({ days }: { days: DailySlot[] }) {
  const { series, title, column } = useTokenDays();
  return <UsageStackedChart title={title} series={series} columns={days.map((day) => column(day, true))} />;
}
