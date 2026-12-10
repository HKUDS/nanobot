import { useMemo, useRef, useState } from "react";
import { motion } from "motion/react";
import { useTranslation } from "react-i18next";

import { MOTION_SPRINGS } from "@/components/ui/motion-presets";
import { BlurMorph, RollingNumber, useMotionAllowed } from "@/components/ui/motion-primitives";
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@/components/ui/tooltip";
import { useLiquidGlass } from "@/lib/liquid-glass";
import type { SettingsPayload } from "@/lib/types";
import { usageFormats } from "@/lib/usage-number";
import { cn } from "@/lib/utils";
import { SettingsHint } from "@/components/settings/shared/SettingsHint";
import { TokenUsageDailyComposition } from "@/components/settings/TokenUsageDailyComposition";
import { TokenUsageModelTrend } from "@/components/settings/TokenUsageModelTrend";
import {
  buildDailyWindow,
  summarizeHourlyRhythm,
  summarizeModelLeaderboard,
  summarizeSources,
  todayInTimeZone,
  type DailySlot,
  type KnownSourceKey,
} from "@/components/settings/usage-activity";

type Usage = NonNullable<SettingsPayload["usage"]>;

const MODEL_DOT_CLASSES = [
  "bg-[var(--usage-series-first)]",
  "bg-[var(--usage-series-second)]",
  "bg-[var(--content-link)]",
  "bg-[#f4a949] dark:bg-[#fbcb89]",
  "bg-[#50598e] dark:bg-[#c6c9e4]",
  "bg-[var(--code-comment)]",
];

const SOURCE_BAR_CLASSES: Record<KnownSourceKey, string> = {
  user: "bg-[var(--usage-series-first)] dark:bg-[var(--inline-reference-highlight)]",
  dream: "bg-[var(--content-link)]",
  cron: "bg-[var(--usage-series-second)] dark:bg-[var(--mcp-badge-fg)]",
  api: "bg-[#c6681b] dark:bg-[#fbcb89]",
  system: "bg-[var(--code-comment)]",
  other: "bg-foreground/25",
};

function GlassSubcard({
  children,
  className,
}: {
  children: React.ReactNode;
  className?: string;
}) {
  const ref = useRef<HTMLElement>(null);
  useLiquidGlass(ref, { rim: "diagonal" });
  return (
    <section ref={ref} className={cn("token-glass-subcard select-none p-5 sm:p-6", className)}>
      {children}
    </section>
  );
}

function KpiCard({
  label,
  value,
  numericValue,
  title,
  meta,
  accentBar,
}: {
  label: string;
  value: string;
  numericValue?: number;
  title?: string;
  meta?: string;
  accentBar?: number | null;
}) {
  const ref = useRef<HTMLDivElement>(null);
  useLiquidGlass(ref, { rim: "diagonal" });
  return (
    <div ref={ref} className="token-glass-subcard flex min-w-0 select-none flex-col justify-between gap-2.5 p-4 sm:p-5">
      <span className="text-[11.5px] font-medium text-muted-foreground">{label}</span>
      <div className="space-y-1.5">
        <p className="text-[22px] font-semibold leading-none tracking-tight tabular-nums text-foreground" title={title}>
          <RollingNumber value={value} numericValue={numericValue} />
        </p>
        {accentBar !== undefined && accentBar !== null ? (
          <div className="h-1 w-full overflow-hidden rounded-full bg-foreground/[0.08]" aria-hidden>
            <div
              className="h-full rounded-full bg-[var(--content-link)] transition-[width] duration-300"
              style={{ width: `${Math.min(100, Math.max(0, accentBar * 100))}%` }}
            />
          </div>
        ) : null}
        {meta ? <p className="text-[11.5px] leading-4 tabular-nums text-muted-foreground">{meta}</p> : null}
      </div>
    </div>
  );
}

function formatHourRange(hour: number): string {
  const start = String(hour).padStart(2, "0");
  const end = String((hour + 1) % 24).padStart(2, "0");
  return `${start}:00 – ${end}:00`;
}

function HourlyRhythmSection({
  usage,
  locale,
}: {
  usage: Usage;
  locale: string;
}) {
  const { t } = useTranslation();
  const motionAllowed = useMotionAllowed();
  const [hoveredHour, setHoveredHour] = useState<number | null>(null);
  const rhythm = useMemo(() => summarizeHourlyRhythm(usage.hourly_30d), [usage.hourly_30d]);
  const { display, exact, percent } = usageFormats(locale);

  if (rhythm.totalTokens <= 0) return null;

  const activeBucket = hoveredHour !== null ? rhythm.hours[hoveredHour] : null;
  const sourceLabels: Record<string, string> = {
    user: t("settings.usage.sources.user", { defaultValue: "Chat" }),
    api: t("settings.usage.sources.api", { defaultValue: "API" }),
    cron: t("settings.usage.sources.cron", { defaultValue: "Automations" }),
    dream: t("settings.usage.sources.dream", { defaultValue: "Memory" }),
    system: t("settings.usage.sources.system", { defaultValue: "Auxiliary calls" }),
  };

  return (
    <GlassSubcard className="select-none space-y-4">
      <div className="flex flex-wrap items-baseline justify-between gap-3">
        <div className="flex flex-wrap items-baseline gap-2">
          <h4 className="text-sm font-medium text-foreground">
            {t("settings.usage.hourlyTitle", { defaultValue: "24-hour rhythm" })}
          </h4>
          <BlurMorph contentKey={activeBucket ? `h-${activeBucket.hour}` : "peak"} inline>
            <span className="inline-flex items-baseline gap-2 text-[11px] tabular-nums text-muted-foreground">
              {activeBucket ? (
                <>
                  <span>{formatHourRange(activeBucket.hour)}</span>
                  <span className="text-foreground/80">{display(activeBucket.totalTokens)}</span>
                </>
              ) : rhythm.peakHour !== null ? (
                t("settings.usage.peakHourSummary", {
                  defaultValue: "Peak {{range}}",
                  range: formatHourRange(rhythm.peakHour),
                })
              ) : (
                t("settings.usage.last30Days", { defaultValue: "Last 30 days" })
              )}
            </span>
          </BlurMorph>
        </div>
        {rhythm.backgroundShare > 0 && (
          <span className="text-[11px] tabular-nums text-muted-foreground">
            {t("settings.usage.backgroundShare", {
              defaultValue: "Background {{percent}}",
              percent: rhythm.backgroundShare < 0.001 ? `<${percent(0.001)}` : percent(rhythm.backgroundShare),
            })}
          </span>
        )}
      </div>

      <div onPointerLeave={() => setHoveredHour(null)}>
        <div
          className="grid h-24 grid-cols-[repeat(24,minmax(0,1fr))] items-end gap-1"
          role="group"
          aria-label={t("settings.usage.hourlyTitle", { defaultValue: "24-hour rhythm" })}
        >
          <TooltipProvider delayDuration={0} disableHoverableContent>
            {rhythm.hours.map((bucket) => {
              const heightPct = rhythm.peakTokens > 0 && bucket.totalTokens > 0
                ? Math.max(7, (bucket.totalTokens / rhythm.peakTokens) * 100)
                : 0;
              const isHovered = hoveredHour === bucket.hour;
              const isDimmed = hoveredHour !== null && !isHovered;
              const label = `${formatHourRange(bucket.hour)}: ${exact(bucket.totalTokens)} tokens, ${bucket.requests} requests`;

              if (bucket.totalTokens === 0) {
                return (
                  <span key={bucket.hour} role="img" aria-label={label} className="flex h-full items-end">
                    <span className="h-[3px] w-full rounded-full bg-foreground/[0.06]" />
                  </span>
                );
              }

              const interactivePct = (bucket.interactiveTokens / bucket.totalTokens) * 100;
              const backgroundPct = (bucket.backgroundTokens / bucket.totalTokens) * 100;

              return (
                <Tooltip key={bucket.hour}>
                  <TooltipTrigger asChild>
                    <span
                      tabIndex={0}
                      role="img"
                      aria-label={label}
                      onPointerEnter={() => setHoveredHour(bucket.hour)}
                      onFocus={() => setHoveredHour(bucket.hour)}
                      onBlur={() => setHoveredHour((current) => (current === bucket.hour ? null : current))}
                      className={cn(
                        "flex h-full cursor-pointer items-end rounded-sm transition-opacity duration-150 focus-visible:outline focus-visible:outline-2 focus-visible:outline-ring",
                        isDimmed && "opacity-40",
                      )}
                    >
                      <motion.span
                        initial={motionAllowed ? { scaleY: 0, opacity: 0.4 } : false}
                        animate={motionAllowed ? { scaleY: 1, opacity: 1 } : undefined}
                        transition={{ ...MOTION_SPRINGS.gentle, delay: Math.min(bucket.hour * 0.01, 0.24) }}
                        className={cn(
                          "flex w-full origin-bottom flex-col-reverse overflow-hidden rounded-t-[4px] transition-[filter] duration-150",
                          isHovered && "brightness-110",
                        )}
                        style={{ height: `${heightPct}%` }}
                      >
                        {interactivePct > 0 && (
                          <span className="token-rhythm-bar-interactive w-full shrink-0" style={{ height: `${interactivePct}%` }} />
                        )}
                        {backgroundPct > 0 && (
                          <span className="token-rhythm-bar-background w-full shrink-0" style={{ height: `${backgroundPct}%` }} />
                        )}
                      </motion.span>
                    </span>
                  </TooltipTrigger>
                  <TooltipContent className="min-w-48 select-none p-3">
                    <div className="mb-2 flex items-baseline justify-between gap-6 text-xs font-medium tabular-nums">
                      <span>{formatHourRange(bucket.hour)}</span>
                      <span title={exact(bucket.totalTokens)}>{display(bucket.totalTokens)}</span>
                    </div>
                    <dl className="space-y-1.5 text-xs">
                      {Object.entries(bucket.sources)
                        .filter(([, tokens]) => tokens > 0)
                        .sort((a, b) => b[1] - a[1])
                        .map(([source, tokens]) => (
                          <div key={source} className="flex justify-between gap-6">
                            <dt className="text-muted-foreground">{sourceLabels[source] ?? source}</dt>
                            <dd className="tabular-nums">{display(tokens)}</dd>
                          </div>
                        ))}
                      <div className="flex justify-between gap-6 border-t border-border/50 pt-1.5">
                        <dt className="text-muted-foreground">{t("settings.usage.requests", { defaultValue: "Requests" })}</dt>
                        <dd className="tabular-nums">{display(bucket.requests)}</dd>
                      </div>
                    </dl>
                  </TooltipContent>
                </Tooltip>
              );
            })}
          </TooltipProvider>
        </div>

        <div className="mt-2 flex items-center justify-between text-[10.5px] tabular-nums text-muted-foreground/80" aria-hidden>
          <span>00:00</span>
          <span>06:00</span>
          <span>12:00</span>
          <span>18:00</span>
          <span>23:00</span>
        </div>

        <div className="mt-2.5 flex flex-wrap items-center gap-x-4 gap-y-1 text-[11px] text-muted-foreground">
          <span className="flex items-center gap-1.5">
            <span aria-hidden className="token-rhythm-bar-interactive inline-block size-2 rounded-sm" />
            {t("settings.usage.interactiveWork", { defaultValue: "Interactive" })}
          </span>
          <span className="flex items-center gap-1.5">
            <span aria-hidden className="token-rhythm-bar-background inline-block size-2 rounded-sm" />
            {t("settings.usage.backgroundWork", { defaultValue: "Background (Memory / Automations)" })}
          </span>
        </div>
      </div>
    </GlassSubcard>
  );
}

function ModelLeaderboardSection({
  usage,
  days,
  locale,
  loading,
}: {
  usage: Usage;
  days: DailySlot[];
  locale: string;
  loading?: boolean;
}) {
  const { t } = useTranslation();
  const { display, exact, percent, seconds } = usageFormats(locale);
  const leaderboard = useMemo(
    () => summarizeModelLeaderboard(usage.providers_30d, usage.model_days_30d),
    [usage.model_days_30d, usage.providers_30d],
  );
  const total30d = days.reduce((sum, day) => sum + (day.usage?.total_tokens ?? 0), 0);
  const estimated30d = days.reduce((sum, day) => sum + (day.usage?.estimated_tokens ?? 0), 0);
  const hasModels = Boolean(usage.model_days_30d?.length || leaderboard.length);

  return (
    <GlassSubcard className="select-none space-y-5">
      <div className="flex flex-wrap items-baseline justify-between gap-3">
        <h4 className="text-sm font-medium text-foreground">
          {t("settings.usage.modelsArenaTitle", { defaultValue: "Models & performance" })}
        </h4>
      </div>

      {estimated30d > 0 && total30d > 0 && (
        <p className="text-[11px] text-muted-foreground">
          {t("settings.usage.estimatedShare", {
            defaultValue: "{{percent}} of tokens are estimated",
            percent: percent(estimated30d / total30d),
          })}
        </p>
      )}

      <BlurMorph contentKey={hasModels ? "ready" : loading ? "loading" : "empty"} variant="block">
        {hasModels ? (
          <div className="space-y-6">
            {usage.model_days_30d?.length ? (
              <TokenUsageModelTrend
                days={days}
                modelDays={usage.model_days_30d}
                models={usage.providers_30d}
              />
            ) : null}

            {leaderboard.length > 0 && (
              <div className="border-t token-glass-divider pt-5">
                <div className="grid grid-cols-[minmax(0,1fr)_auto] items-baseline gap-x-3 pb-2.5 text-[11px] font-medium text-muted-foreground sm:grid-cols-[minmax(0,1fr)_3.25rem_3.5rem_3.75rem_5.25rem]">
                  <span>{t("settings.usage.modelRankingTitle", { defaultValue: "Model breakdown" })}</span>
                  <span className="hidden text-right sm:block" title={t("settings.usage.throughputLabel", { defaultValue: "Output throughput" })}>
                    tok/s
                  </span>
                  <span className="hidden text-right sm:block" title={t("settings.usage.ttftLabel", { defaultValue: "Time to first token" })}>
                    TTFT
                  </span>
                  <span className="hidden text-right sm:block" title={t("settings.usage.cacheHitRate", { defaultValue: "Cache hit rate" })}>
                    {t("settings.usage.cacheShort", { defaultValue: "Cache" })}
                  </span>
                  <span className="text-right">
                    {t("settings.usage.totalTokens", { defaultValue: "Total tokens" })}
                  </span>
                </div>
                <div
                  className="divide-y token-glass-divider"
                  role="list"
                  aria-label={t("settings.usage.modelRankingTitle", { defaultValue: "Model breakdown" })}
                >
                  {leaderboard.map((row, index) => {
                    const dotColor = MODEL_DOT_CLASSES[Math.min(index, MODEL_DOT_CLASSES.length - 1)];
                    return (
                      <div
                        key={row.key}
                        role="listitem"
                        className="-mx-2 grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-3 rounded-control px-2 py-2.5 transition-colors hover:bg-foreground/[0.03] sm:grid-cols-[minmax(0,1fr)_3.25rem_3.5rem_3.75rem_5.25rem]"
                      >
                        <div className="min-w-0">
                          <div className="flex min-w-0 items-center gap-2">
                            <span aria-hidden className={cn("size-2 shrink-0 rounded-full", dotColor)} />
                            <span className="truncate text-[13px] font-medium text-foreground">{row.label}</span>
                          </div>
                          <div className="mt-0.5 flex flex-wrap items-baseline gap-x-2.5 gap-y-0.5 pl-4 text-[11px] tabular-nums text-muted-foreground">
                            <span>{row.provider}</span>
                            {row.requests > 0 && (
                              <span>
                                {t("settings.usage.requestsShort", {
                                  defaultValue: "{{count}} req",
                                  count: display(row.requests),
                                })}
                              </span>
                            )}
                            {row.failedRequests > 0 && (
                              <span>
                                {t("settings.usage.failedRequests", {
                                  defaultValue: "{{count}} failed",
                                  count: display(row.failedRequests),
                                })}
                              </span>
                            )}
                          </div>
                          <div className="mt-1 flex flex-wrap items-baseline gap-x-3 pl-4 text-[11px] tabular-nums text-muted-foreground sm:hidden">
                            {row.tokPerSec !== null && <span>{display(Math.round(row.tokPerSec))} tok/s</span>}
                            {row.ttftMs !== null && <span>TTFT {seconds(row.ttftMs)}s</span>}
                            {row.cacheHitRate !== null && (
                              <span>{t("settings.usage.cacheShort", { defaultValue: "Cache" })} {percent(row.cacheHitRate)}</span>
                            )}
                          </div>
                        </div>

                        <span className="hidden text-right text-[12.5px] tabular-nums text-foreground/85 sm:block">
                          {row.tokPerSec !== null ? display(Math.round(row.tokPerSec)) : "-"}
                        </span>
                        <span className="hidden text-right text-[12.5px] tabular-nums text-foreground/85 sm:block">
                          {row.ttftMs !== null ? `${seconds(row.ttftMs)}s` : "-"}
                        </span>
                        <span className="hidden text-right text-[12.5px] tabular-nums text-foreground/85 sm:block">
                          {row.cacheHitRate !== null ? percent(row.cacheHitRate) : "-"}
                        </span>

                        <div className="text-right tabular-nums" title={`${exact(row.totalTokens)} tokens`}>
                          <div className="text-[12.5px] font-medium text-foreground">{display(row.totalTokens)}</div>
                          <div className="text-[11px] text-muted-foreground">{percent(row.share)}</div>
                        </div>
                      </div>
                    );
                  })}
                </div>
              </div>
            )}
          </div>
        ) : (
          <p className="text-sm text-muted-foreground">
            {t(loading ? "common.loading" : "settings.usage.modelsUnavailable")}
          </p>
        )}
      </BlurMorph>
    </GlassSubcard>
  );
}

function SourcesSection({
  days,
  locale,
}: {
  days: DailySlot[];
  locale: string;
}) {
  const { t } = useTranslation();
  const sources = useMemo(() => summarizeSources(days), [days]);
  const { display, exact, percent } = usageFormats(locale);

  if (!sources.length) return null;

  const sourceLabels: Record<KnownSourceKey, string> = {
    user: t("settings.usage.sources.user", { defaultValue: "Chat" }),
    api: t("settings.usage.sources.api", { defaultValue: "API" }),
    cron: t("settings.usage.sources.cron", { defaultValue: "Automations" }),
    dream: t("settings.usage.sources.dream", { defaultValue: "Memory" }),
    system: t("settings.usage.sources.system", { defaultValue: "Auxiliary calls" }),
    other: t("settings.usage.unclassified", { defaultValue: "Unclassified" }),
  };

  return (
    <GlassSubcard className="select-none space-y-4">
      <div className="flex items-baseline justify-between gap-3">
        <h4 className="text-sm font-medium text-foreground">
          {t("settings.usage.bySource", { defaultValue: "Usage by source" })}
        </h4>
      </div>

      <div className="flex h-1.5 w-full overflow-hidden rounded-full bg-foreground/[0.08]" aria-hidden>
        {sources.map((item) => (
          <span
            key={item.source}
            className={cn("h-full", SOURCE_BAR_CLASSES[item.source])}
            style={{ width: `${Math.max(item.share * 100, 1)}%` }}
          />
        ))}
      </div>

      <dl className="divide-y token-glass-divider">
        {sources.map((item) => (
          <div
            key={item.source}
            className="-mx-2 flex items-center justify-between gap-4 rounded-control px-2 py-2.5 text-[12.5px] transition-colors hover:bg-foreground/[0.03]"
          >
            <dt className="flex min-w-0 items-center gap-2.5 text-foreground/90">
              <span aria-hidden className={cn("size-2 shrink-0 rounded-full", SOURCE_BAR_CLASSES[item.source])} />
              <span>
                {item.source === "system" ? (
                  <SettingsHint
                    description={t("settings.usage.systemHelp", {
                      defaultValue: "Auxiliary calls include chat title generation, other internal tasks, and calls without a recorded source.",
                    })}
                  >
                    {sourceLabels[item.source]}
                  </SettingsHint>
                ) : sourceLabels[item.source]}
              </span>
            </dt>
            <dd className="flex shrink-0 items-baseline gap-3 tabular-nums" title={`${exact(item.tokens)} tokens`}>
              <span className="font-medium text-foreground">{display(item.tokens)}</span>
              <span className="w-12 text-right text-[11.5px] text-muted-foreground">
                {item.share < 0.001 ? `<${percent(0.001)}` : percent(item.share)}
              </span>
            </dd>
          </div>
        ))}
      </dl>
    </GlassSubcard>
  );
}

export function TokenUsageStudio({
  usage,
  timeZone,
  days: providedDays,
  loading,
}: {
  usage?: Usage;
  timeZone?: string;
  days?: DailySlot[];
  loading?: boolean;
}) {
  const { t, i18n } = useTranslation();
  const today = todayInTimeZone(timeZone);
  const days30 = useMemo(
    () => providedDays ?? buildDailyWindow(usage, today, 30),
    [providedDays, today, usage],
  );
  const { display, exact, compact, percent } = usageFormats(i18n.language);

  if (!usage) {
    return (
      <p className="select-none py-4 text-sm text-muted-foreground" role="status">
        {t("settings.usage.unavailable", { defaultValue: "Usage data is unavailable." })}
      </p>
    );
  }

  const total30d = days30.reduce((sum, day) => sum + (day.usage?.total_tokens ?? 0), 0);
  const total365d = usage.total_tokens_365d ?? usage.days.reduce((sum, d) => sum + d.total_tokens, 0);
  const dailyAverage30d = total30d / Math.max(1, days30.length);
  const cacheRead30d = usage.cache_read_tokens_30d
    ?? days30.reduce((sum, day) => sum + (day.usage?.cache_read_tokens ?? 0), 0);
  const cacheObserved30d = usage.cache_read_observed_input_tokens_30d
    ?? days30.reduce((sum, day) => sum + (day.usage?.cache_read_observed_input_tokens ?? 0), 0);
  const cacheHitRate = usage.cache_read_rate_30d
    ?? (cacheObserved30d > 0 ? cacheRead30d / cacheObserved30d : null);
  const activeDays30d = usage.active_days_30d
    ?? days30.filter((day) => (day.usage?.total_tokens ?? 0) > 0).length;
  const currentStreak = usage.current_streak_days ?? 0;
  const longestStreak = usage.longest_streak_days ?? 0;
  const requests30d = usage.requests_30d
    ?? days30.reduce((sum, day) => sum + (day.usage?.requests ?? 0), 0);
  const failed30d = usage.failed_requests_30d
    ?? days30.reduce((sum, day) => sum + (day.usage?.failed_requests ?? 0), 0);
  const successRate = requests30d > 0 ? Math.max(0, (requests30d - failed30d) / requests30d) : null;
  const peakDay = Math.max(
    usage.peak_day_tokens ?? 0,
    ...days30.map((day) => day.usage?.total_tokens ?? 0),
  );

  return (
    <div className="token-studio-root select-none space-y-4">
      {/* KPI Bento Strip */}
      <div className="token-kpi-grid">
        <KpiCard
          label={t("settings.usage.volume30d", { defaultValue: "30-day volume" })}
          value={compact(total30d)}
          numericValue={total30d}
          title={`${exact(total30d)} tokens`}
          meta={t("settings.usage.kpiDailyAndYear", {
            defaultValue: "{{daily}}/day, {{year}} in 12m",
            daily: compact(dailyAverage30d),
            year: compact(total365d),
          })}
        />
        <KpiCard
          label={t("settings.usage.cacheHitRate", { defaultValue: "Cache hit rate" })}
          value={cacheHitRate !== null ? percent(cacheHitRate) : "-"}
          numericValue={cacheHitRate !== null ? Math.round(cacheHitRate * 1000) / 10 : undefined}
          accentBar={cacheHitRate}
          title={cacheRead30d > 0 ? `${exact(cacheRead30d)} cached tokens` : undefined}
          meta={cacheRead30d > 0
            ? t("settings.usage.cacheSavedSummary", {
                defaultValue: "{{tokens}} served from cache",
                tokens: compact(cacheRead30d),
              })
            : t("settings.usage.cacheNotObserved", { defaultValue: "Not reported by provider" })}
        />
        <KpiCard
          label={t("settings.usage.streakLabel", { defaultValue: "Streak" })}
          value={t("settings.usage.daysCount", { defaultValue: "{{count}}d", count: currentStreak })}
          numericValue={currentStreak}
          meta={t("settings.usage.streakMeta", {
            defaultValue: "Best {{best}}d, {{active}}/30 active",
            best: longestStreak,
            active: activeDays30d,
          })}
        />
        <KpiCard
          label={t("settings.usage.requests", { defaultValue: "Requests" })}
          value={display(requests30d)}
          numericValue={requests30d}
          title={peakDay > 0 ? `${exact(peakDay)} peak day tokens` : undefined}
          meta={successRate !== null
            ? t("settings.usage.requestsMeta", {
                defaultValue: "{{rate}} ok, Peak {{peak}}",
                rate: percent(successRate),
                peak: compact(peakDay),
              })
            : t("settings.usage.peakDayValue", {
                defaultValue: "Peak {{peak}}",
                peak: compact(peakDay),
              })}
        />
      </div>

      {/* Model Arena: Multi-model Trend + Performance Leaderboard */}
      <ModelLeaderboardSection usage={usage} days={days30} locale={i18n.language} loading={loading} />

      {/* 24-Hour Circadian Activity Rhythm */}
      <HourlyRhythmSection usage={usage} locale={i18n.language} />

      {/* 30-Day Cache & Output Breakdown */}
      <TokenUsageDailyComposition days={days30} />

      {/* Source Breakdown */}
      <SourcesSection days={days30} locale={i18n.language} />
    </div>
  );
}
