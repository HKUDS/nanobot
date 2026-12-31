import { Fragment, useMemo } from "react";
import { TooltipContent } from "@/components/ui/tooltip";
import { cn } from "@/lib/utils";
import { UsageStackedChart, useUsageFormat } from "@/components/settings/usage-chart";
import { modelTrend, USAGE_MODEL_COLORS, type DailySlot, type Usage } from "@/components/settings/usage-activity";

export function TokenUsageModelTrend({ days, modelDays, models }: {
  days: DailySlot[];
  modelDays: NonNullable<Usage["model_days_30d"]>;
  models?: Usage["providers_30d"];
}) {
  const { t, display, exact, percent, seconds } = useUsageFormat();
  const trend = useMemo(() => modelTrend(days, modelDays, models), [days, modelDays, models]);
  const series = trend.series.map(({ key, label }, index) => ({
    label, color: USAGE_MODEL_COLORS[index], cacheHitRate: trend.providers.get(key),
  }));
  series.push({
    label: t("settings.usage.otherModels", { defaultValue: "Other / unattributed" }),
    color: USAGE_MODEL_COLORS[5],
    cacheHitRate: null,
  });
  const throughputUnit = t("settings.usage.throughputUnit", { defaultValue: "tok/s" });
  const secondsUnit = t("settings.usage.secondsUnit", { defaultValue: "s" });
  const columns = trend.columns.map(({ date, usage, values, stats }) => {
    const total = usage?.total_tokens ?? 0;
    const base = t("settings.usage.modelDayLabel", { defaultValue: "{{date}}: {{tokens}} tokens", date, tokens: exact(total) });
    const rows = values.map((value, index) => {
      const { tokPerSec, ttftMs, cacheHitRate } = stats[index] ?? {};
      const speed = tokPerSec == null ? null : Math.round(tokPerSec);
      const ttft = ttftMs == null ? null : seconds(ttftMs);
      const hit = cacheHitRate == null ? null : percent(cacheHitRate);
      const spoken = [`${series[index].label}: ${exact(value)}`];
      if (speed != null) spoken.push(t("settings.usage.throughputValue", { defaultValue: "{{value}} tok/s", value: speed }));
      if (ttft != null) spoken.push(t("settings.usage.ttftSpoken", { defaultValue: "{{seconds}}s to first token", seconds: ttft }));
      if (hit != null) spoken.push(t("settings.usage.cacheHitSpoken", { defaultValue: "{{percent}} cache hit", percent: hit }));
      return { value, index, speed, ttft, hit, spoken: spoken.join(", ") };
    });
    const label = total === 0 ? base : `${base}; ${rows.map((row) => row.spoken).join(", ")}`;
    const ranked = rows.filter((row) => row.value > 0).sort((a, b) => b.value - a.value);
    const tooltip = (
      <TooltipContent className="w-[27rem] max-w-[90vw] select-none p-3">
        <dl className="grid grid-cols-[minmax(0,1fr)_auto_auto_auto_auto_auto_auto] items-baseline gap-x-2 gap-y-2 text-xs">
          <dt className="whitespace-nowrap text-xs font-medium">{date}</dt>
          <dd />
          <dd className="whitespace-nowrap text-[11px] text-muted-foreground">{throughputUnit}</dd>
          <dd className="whitespace-nowrap text-right text-[11px] text-muted-foreground">{t("settings.usage.ttftShort", { defaultValue: "TTFT" })}</dd>
          <dd className="whitespace-nowrap text-[11px] text-muted-foreground">{secondsUnit}</dd>
          <dd className="text-right text-[11px] text-muted-foreground">{t("settings.usage.cacheHitRate")}</dd>
          <dd className="whitespace-nowrap text-right text-[11px] text-muted-foreground">{t("settings.usage.tokensUnit", { defaultValue: "tokens" })}</dd>
          {ranked.map(({ value, index, speed, ttft, hit }) => (
            <Fragment key={index}>
              <dt className="flex min-w-0 items-start gap-2">
                <span aria-hidden className={cn("mt-0.5 h-3 w-1 shrink-0 rounded-full", series[index].color)} />
                <span className="break-words">{series[index].label}</span>
              </dt>
              <dd className="text-right tabular-nums">{speed == null ? "-" : display(speed)}</dd>
              <dd className="min-w-8 whitespace-nowrap tabular-nums">{speed == null ? "" : throughputUnit}</dd>
              <dd className="text-right tabular-nums">{ttft ?? "-"}</dd>
              <dd className="min-w-2 whitespace-nowrap tabular-nums">{ttft == null ? "" : secondsUnit}</dd>
              <dd className="text-right tabular-nums">{hit ?? "-"}</dd>
              <dd className="text-right tabular-nums">{display(value)}</dd>
            </Fragment>
          ))}
          <dt className="col-span-6 border-t border-border/50 pt-2 font-medium">{t("settings.usage.totalTokens", { defaultValue: "Total tokens" })}</dt>
          <dd className="border-t border-border/50 pt-2 text-right font-medium tabular-nums">{display(total)}</dd>
          <dt className="col-span-6 text-muted-foreground">{t("settings.usage.requests")}</dt>
          <dd className="text-right tabular-nums text-muted-foreground">{display(usage?.requests ?? 0)}</dd>
        </dl>
      </TooltipContent>
    );
    return { date, total, values, label, tooltip };
  });
  return (
    <UsageStackedChart
      models
      title={t("settings.usage.modelTrend", { defaultValue: "Model usage over time" })}
      series={series}
      columns={columns}
    />
  );
}
