import { useId, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import { LayoutGroup } from "motion/react";
import { useTranslation } from "react-i18next";

import { MOTION_SPRINGS } from "@/components/ui/motion-presets";
import { BlurMorph, RollingNumber, SegmentedHighlight } from "@/components/ui/motion-primitives";
import { useLiquidGlass } from "@/lib/liquid-glass";
import type { SettingsPayload } from "@/lib/types";
import { usageFormats } from "@/lib/usage-number";
import { cn } from "@/lib/utils";
import { SettingsHint } from "@/components/settings/shared/SettingsHint";
import { TokenUsageDailyComposition } from "@/components/settings/TokenUsageDailyComposition";
import { TokenUsageModelTrend } from "@/components/settings/TokenUsageModelTrend";
import {
  buildDailyWindow,
  summarizeModelLeaderboard,
  summarizeSources,
  todayInTimeZone,
  type DailySlot,
  type KnownSourceKey,
} from "@/components/settings/usage-activity";

type Usage = NonNullable<SettingsPayload["usage"]>;
type BreakdownMode = "models" | "cache";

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
  children: ReactNode;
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

function BreakdownSwitcher({
  mode,
  onChange,
}: {
  mode: BreakdownMode;
  onChange: (next: BreakdownMode) => void;
}) {
  const { t } = useTranslation();
  const groupId = useId();
  const capsuleRef = useRef<HTMLDivElement>(null);
  const buttonRefs = useRef<Array<HTMLButtonElement | null>>([]);
  useLiquidGlass(capsuleRef, { rim: "along", refract: true });

  const options: Array<{ value: BreakdownMode; label: string }> = [
    { value: "models", label: t("settings.usage.breakdownModes.models", { defaultValue: "By model" }) },
    { value: "cache", label: t("settings.usage.breakdownModes.cache", { defaultValue: "Cache & output" }) },
  ];

  const handleKeyDown = (event: KeyboardEvent<HTMLButtonElement>, index: number) => {
    let nextIndex: number | null = null;
    if (event.key === "ArrowRight") nextIndex = (index + 1) % options.length;
    if (event.key === "ArrowLeft") nextIndex = (index - 1 + options.length) % options.length;
    if (event.key === "Home") nextIndex = 0;
    if (event.key === "End") nextIndex = options.length - 1;
    if (nextIndex === null) return;
    event.preventDefault();
    const target = options[nextIndex];
    if (!target) return;
    onChange(target.value);
    buttonRefs.current[nextIndex]?.focus();
  };

  return (
    <LayoutGroup id={groupId}>
      <div
        ref={capsuleRef}
        role="tablist"
        aria-label={t("settings.usage.breakdownSwitcher", { defaultValue: "30-day breakdown view" })}
        className="token-glass-switcher inline-flex items-center gap-0.5 rounded-full p-0.5 text-[11.5px]"
      >
        {options.map((option, index) => {
          const active = option.value === mode;
          return (
            <button
              key={option.value}
              ref={(node) => { buttonRefs.current[index] = node; }}
              type="button"
              role="tab"
              aria-selected={active}
              tabIndex={active ? 0 : -1}
              onClick={() => onChange(option.value)}
              onKeyDown={(event) => handleKeyDown(event, index)}
              className={cn(
                "relative rounded-full px-2.5 py-1 font-medium transition-colors duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                active ? "text-foreground" : "text-muted-foreground hover:text-foreground",
              )}
            >
              {active ? (
                <SegmentedHighlight
                  layoutId={`token-breakdown-pill-${groupId}`}
                  transition={MOTION_SPRINGS.snappy}
                  className="token-glass-switcher-pill absolute inset-0 rounded-full"
                />
              ) : null}
              <span className="relative z-10 whitespace-nowrap">{option.label}</span>
            </button>
          );
        })}
      </div>
    </LayoutGroup>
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
  const [breakdownMode, setBreakdownMode] = useState<BreakdownMode>("models");
  const [showAllModels, setShowAllModels] = useState(false);
  const leaderboard = useMemo(
    () => summarizeModelLeaderboard(usage.providers_30d, usage.model_days_30d),
    [usage.model_days_30d, usage.providers_30d],
  );
  const total30d = days.reduce((sum, day) => sum + (day.usage?.total_tokens ?? 0), 0);
  const estimated30d = days.reduce((sum, day) => sum + (day.usage?.estimated_tokens ?? 0), 0);
  const hasModelTrend = Boolean(usage.model_days_30d?.length);
  const hasComposition = total30d > 0 && days.length > 0;
  const hasModels = Boolean(hasModelTrend || leaderboard.length);
  const canSwitch = hasModelTrend && hasComposition;
  const effectiveMode: BreakdownMode = canSwitch
    ? breakdownMode
    : hasModelTrend
      ? "models"
      : "cache";
  const visibleModels = showAllModels ? leaderboard : leaderboard.slice(0, 5);
  const hiddenModelCount = Math.max(0, leaderboard.length - 5);
  const topModelTokens = leaderboard[0]?.totalTokens ?? 0;

  return (
    <GlassSubcard className="select-none space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap items-baseline gap-2">
          <h4 className="text-sm font-medium text-foreground">
            {t("settings.usage.modelsArenaTitle", { defaultValue: "Models & trends" })}
          </h4>
          {estimated30d > 0 && total30d > 0 && (
            <span className="text-[11px] text-muted-foreground">
              {t("settings.usage.estimatedShare", {
                defaultValue: "{{percent}} of tokens are estimated",
                percent: percent(estimated30d / total30d),
              })}
            </span>
          )}
        </div>
        {canSwitch && <BreakdownSwitcher mode={breakdownMode} onChange={setBreakdownMode} />}
      </div>

      <BlurMorph
        contentKey={hasModels || hasComposition ? `ready-${effectiveMode}` : loading ? "loading" : "empty"}
        variant="block"
      >
        {hasModels || hasComposition ? (
          <div className="space-y-6">
            {effectiveMode === "models" && usage.model_days_30d?.length ? (
              <TokenUsageModelTrend
                days={days}
                modelDays={usage.model_days_30d}
                models={usage.providers_30d}
              />
            ) : hasComposition ? (
              <TokenUsageDailyComposition days={days} embedded />
            ) : null}

            {leaderboard.length > 0 && (
              <div className="border-t token-glass-divider pt-5">
                <div className="pb-2 text-[12px] font-medium text-foreground/85">
                  {t("settings.usage.modelRankingTitle", { defaultValue: "Favorite models" })}
                </div>
                <div
                  className="divide-y token-glass-divider"
                  role="list"
                  aria-label={t("settings.usage.modelRankingTitle", { defaultValue: "Favorite models" })}
                >
                  {visibleModels.map((row, index) => {
                    const dotColor = MODEL_DOT_CLASSES[Math.min(index, MODEL_DOT_CLASSES.length - 1)];
                    const barWidth = topModelTokens > 0 && row.totalTokens > 0
                      ? Math.max(2, (row.totalTokens / topModelTokens) * 100)
                      : 0;
                    const shareText = row.share > 0 && row.share < 0.001
                      ? `<${percent(0.001)}`
                      : percent(row.share);
                    return (
                      <div
                        key={row.key}
                        role="listitem"
                        className="-mx-2 rounded-control px-2 py-2.5 transition-colors hover:bg-foreground/[0.03]"
                      >
                        <div className="flex items-baseline justify-between gap-3">
                          <div className="flex min-w-0 items-center gap-2">
                            <span aria-hidden className={cn("size-2 shrink-0 rounded-full", dotColor)} />
                            <span className="truncate text-[13px] font-medium text-foreground">{row.label}</span>
                            {index === 0 && row.totalTokens > 0 && (
                              <span className="shrink-0 rounded-full bg-[var(--usage-series-first)]/12 px-2 py-0.5 text-[10.5px] font-medium leading-none text-[#ad450b] dark:bg-[#f4a949]/15 dark:text-[#fbcb89]">
                                {t("settings.usage.mostUsedBadge", { defaultValue: "Most used" })}
                              </span>
                            )}
                          </div>
                          <div
                            className="flex shrink-0 items-baseline gap-2.5 tabular-nums"
                            title={`${exact(row.totalTokens)} tokens`}
                          >
                            <span className="text-[12.5px] font-medium text-foreground">{display(row.totalTokens)}</span>
                            <span className="w-11 text-right text-[11.5px] text-muted-foreground">{shareText}</span>
                          </div>
                        </div>

                        <div className="mt-1.5 pl-4" aria-hidden>
                          <div className="h-1 w-full overflow-hidden rounded-full bg-foreground/[0.06]">
                            {barWidth > 0 && (
                              <div
                                className={cn("h-full rounded-full transition-[width] duration-300", dotColor)}
                                style={{ width: `${barWidth}%` }}
                              />
                            )}
                          </div>
                        </div>

                        <div className="mt-1.5 flex flex-wrap items-baseline gap-x-3 gap-y-0.5 pl-4 text-[11px] tabular-nums text-muted-foreground">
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
                          {row.cacheHitRate !== null && (
                            <span>
                              {t("settings.usage.cacheShort", { defaultValue: "Cache" })} {percent(row.cacheHitRate)}
                            </span>
                          )}
                          {row.tokPerSec !== null && (
                            <span title={t("settings.usage.throughputLabel", { defaultValue: "Output throughput" })}>
                              {display(Math.round(row.tokPerSec))} tok/s
                            </span>
                          )}
                          {row.ttftMs !== null && (
                            <span title={t("settings.usage.ttftLabel", { defaultValue: "Time to first token" })}>
                              TTFT {seconds(row.ttftMs)}s
                            </span>
                          )}
                        </div>
                      </div>
                    );
                  })}
                </div>

                {hiddenModelCount > 0 && (
                  <button
                    type="button"
                    onClick={() => setShowAllModels((current) => !current)}
                    className="mt-2 rounded-full px-2 py-1 text-[11.5px] font-medium text-muted-foreground transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  >
                    {showAllModels
                      ? t("settings.usage.showFewerModels", { defaultValue: "Show fewer" })
                      : t("settings.usage.showMoreModels", {
                          defaultValue: "Show {{count}} more models",
                          count: hiddenModelCount,
                        })}
                  </button>
                )}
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
  activityCard,
}: {
  usage?: Usage;
  timeZone?: string;
  days?: DailySlot[];
  loading?: boolean;
  activityCard?: ReactNode;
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
      {/* Core KPI Strip */}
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

      {/* Unified 30-Day Breakdown (By Model / Cache & Output) + Model Performance Leaderboard */}
      <ModelLeaderboardSection usage={usage} days={days30} locale={i18n.language} loading={loading} />

      {/* Optional Long-Term Activity Card (Daily Heatmap / Weekly Bars) */}
      {activityCard}

      {/* Source Attribution */}
      <SourcesSection days={days30} locale={i18n.language} />
    </div>
  );
}
