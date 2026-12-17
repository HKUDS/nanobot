import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";

import { BlurMorph, RollingNumber } from "@/components/ui/motion-primitives";
import { LocalToastViewport, PersistentToast } from "@/components/ui/toast";
import { useLiquidGlass } from "@/lib/liquid-glass";
import type { SettingsPayload } from "@/lib/types";
import { usageFormats } from "@/lib/usage-number";
import { cn } from "@/lib/utils";
import { TokenUsageDailyComposition } from "@/components/settings/TokenUsageDailyComposition";
import { TokenUsageModelTrend } from "@/components/settings/TokenUsageModelTrend";
import { TokenUsageModelsBodySkeleton, TokenUsageStudioSkeleton } from "@/components/settings/TokenUsageSkeleton";
import { UsageSourceLabel, UsageTabs } from "@/components/settings/usage-chart";
import {
  USAGE_MODEL_COLORS,
  USAGE_SOURCE_COLORS,
  buildDailyWindow,
  formatSharePercent,
  summarizeModelLeaderboard,
  summarizeSources,
  summarizeWindowMetrics,
  todayInTimeZone,
  type DailySlot,
} from "@/components/settings/usage-activity";

type Usage = NonNullable<SettingsPayload["usage"]>;
type BreakdownMode = "models" | "cache";

function GlassCard({ children, className }: { children: ReactNode; className?: string }) {
  const ref = useRef<HTMLElement>(null);
  useLiquidGlass(ref, { rim: "diagonal" });
  return (
    <section ref={ref} className={cn("token-glass-surface select-none p-5 sm:p-6", className)}>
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
    <div ref={ref} className="token-glass-surface flex min-w-0 select-none flex-col justify-between gap-2.5 p-4 sm:p-5">
      <span className="text-[11.5px] font-medium text-muted-foreground">{label}</span>
      <div className="space-y-1.5">
        <p className="text-[22px] font-semibold leading-none tracking-tight tabular-nums text-foreground" title={title}>
          <RollingNumber value={value} numericValue={numericValue} />
        </p>
        {accentBar !== undefined && accentBar !== null && (
          <div className="h-1 w-full overflow-hidden rounded-full bg-foreground/[0.08]" aria-hidden>
            <div
              className="h-full rounded-full bg-[var(--content-link)] transition-[width] duration-300"
              style={{ width: `${Math.min(100, Math.max(0, accentBar * 100))}%` }}
            />
          </div>
        )}
        {meta && <p className="text-[11.5px] leading-4 tabular-nums text-muted-foreground">{meta}</p>}
      </div>
    </div>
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
  const modelsLoading = Boolean(loading && !hasModels);
  const canSwitch = !modelsLoading && hasModelTrend && hasComposition;
  const effectiveMode: BreakdownMode = canSwitch ? breakdownMode : hasModelTrend ? "models" : "cache";
  const visibleModels = showAllModels ? leaderboard : leaderboard.slice(0, 5);
  const hiddenModelCount = Math.max(0, leaderboard.length - 5);
  const topModelTokens = leaderboard[0]?.totalTokens ?? 0;

  return (
    <GlassCard className="space-y-5">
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
        {canSwitch && (
          <UsageTabs
            value={breakdownMode}
            ariaLabel={t("settings.usage.breakdownSwitcher", { defaultValue: "30-day breakdown view" })}
            options={[
              { value: "models", label: t("settings.usage.breakdownModes.models", { defaultValue: "By model" }) },
              { value: "cache", label: t("settings.usage.breakdownModes.cache", { defaultValue: "Cache & output" }) },
            ]}
            onChange={setBreakdownMode}
          />
        )}
      </div>

      <BlurMorph
        contentKey={modelsLoading ? "loading" : hasModels || hasComposition ? `ready-${effectiveMode}` : "empty"}
        variant="block"
      >
        {modelsLoading ? (
          <TokenUsageModelsBodySkeleton animated />
        ) : hasModels || hasComposition ? (
          <div className="space-y-6">
            {effectiveMode === "models" && usage.model_days_30d?.length ? (
              <TokenUsageModelTrend days={days} modelDays={usage.model_days_30d} models={usage.providers_30d} />
            ) : hasComposition ? (
              <TokenUsageDailyComposition days={days} />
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
                    const dotColor = USAGE_MODEL_COLORS[Math.min(index, USAGE_MODEL_COLORS.length - 1)];
                    const barWidth = topModelTokens > 0 && row.totalTokens > 0
                      ? Math.max(2, (row.totalTokens / topModelTokens) * 100)
                      : 0;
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
                            title={t("settings.usage.tokensCount", {
                              defaultValue: "{{tokens}} tokens",
                              tokens: exact(row.totalTokens),
                            })}
                          >
                            <span className="text-[12.5px] font-medium text-foreground">{display(row.totalTokens)}</span>
                            <span className="w-11 text-right text-[11.5px] text-muted-foreground">
                              {formatSharePercent(row.share, percent)}
                            </span>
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
                            <span>{t("settings.usage.requestsShort", { defaultValue: "{{count}} req", count: display(row.requests) })}</span>
                          )}
                          {row.failedRequests > 0 && (
                            <span>{t("settings.usage.failedRequests", { defaultValue: "{{count}} failed", count: display(row.failedRequests) })}</span>
                          )}
                          {row.cacheHitRate !== null && (
                            <span>{t("settings.usage.cacheShort", { defaultValue: "Cache" })} {percent(row.cacheHitRate)}</span>
                          )}
                          {row.tokPerSec !== null && (
                            <span title={t("settings.usage.throughputLabel", { defaultValue: "Output throughput" })}>
                              {t("settings.usage.throughputValue", {
                                defaultValue: "{{value}} tok/s",
                                value: display(Math.round(row.tokPerSec)),
                              })}
                            </span>
                          )}
                          {row.ttftMs !== null && (
                            <span title={t("settings.usage.ttftLabel", { defaultValue: "Time to first token" })}>
                              {t("settings.usage.ttftValue", {
                                defaultValue: "TTFT {{seconds}}s",
                                seconds: seconds(row.ttftMs),
                              })}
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
                      : t("settings.usage.showMoreModels", { defaultValue: "Show {{count}} more models", count: hiddenModelCount })}
                  </button>
                )}
              </div>
            )}
          </div>
        ) : (
          <p className="text-sm text-muted-foreground">
            {t("settings.usage.modelsUnavailable", { defaultValue: "No model breakdown available." })}
          </p>
        )}
      </BlurMorph>
    </GlassCard>
  );
}

function SourcesSection({ days, locale }: { days: DailySlot[]; locale: string }) {
  const { t } = useTranslation();
  const sources = useMemo(() => summarizeSources(days), [days]);
  const { display, exact, percent } = usageFormats(locale);

  if (!sources.length) return null;

  return (
    <GlassCard className="space-y-4">
      <h4 className="text-sm font-medium text-foreground">
        {t("settings.usage.bySource", { defaultValue: "Usage by source" })}
      </h4>

      <div className="flex h-1.5 w-full overflow-hidden rounded-full bg-foreground/[0.08]" aria-hidden>
        {sources.map((item) => (
          <span
            key={item.source}
            className={cn("h-full", USAGE_SOURCE_COLORS[item.source])}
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
              <span aria-hidden className={cn("size-2 shrink-0 rounded-full", USAGE_SOURCE_COLORS[item.source])} />
              <span><UsageSourceLabel source={item.source} /></span>
            </dt>
            <dd
              className="flex shrink-0 items-baseline gap-3 tabular-nums"
              title={t("settings.usage.tokensCount", {
                defaultValue: "{{tokens}} tokens",
                tokens: exact(item.tokens),
              })}
            >
              <span className="font-medium text-foreground">{display(item.tokens)}</span>
              <span className="w-12 text-right text-[11.5px] text-muted-foreground">
                {formatSharePercent(item.share, percent)}
              </span>
            </dd>
          </div>
        ))}
      </dl>
    </GlassCard>
  );
}

export function TokenUsageStudio({
  usage,
  timeZone,
  days: providedDays,
  loading,
  error,
  onRetry,
  activityCard,
}: {
  usage?: Usage;
  timeZone?: string;
  days?: DailySlot[];
  loading?: boolean;
  error?: boolean;
  onRetry?: () => void;
  activityCard?: ReactNode;
}) {
  const { t, i18n } = useTranslation();
  const [errorDismissed, setErrorDismissed] = useState(false);
  const today = todayInTimeZone(timeZone);
  const days30 = useMemo(() => providedDays ?? buildDailyWindow(usage, today, 30), [providedDays, today, usage]);
  const metrics = useMemo(() => summarizeWindowMetrics(usage, days30), [usage, days30]);
  const { display, exact, compact, percent } = usageFormats(i18n.language);

  useEffect(() => {
    if (!error) setErrorDismissed(false);
  }, [error]);

  if (!usage) {
    const includeActivityCard = Boolean(activityCard);
    if (loading) {
      return <TokenUsageStudioSkeleton animated includeActivityCard={includeActivityCard} />;
    }
    return (
      <>
        <LocalToastViewport surface="catalog">
          <PersistentToast
            tone="error"
            message={t("settings.usage.unavailable", { defaultValue: "Usage data is unavailable." })}
            action={onRetry ? { label: t("common.retry", { defaultValue: "Retry" }), run: onRetry } : undefined}
          />
        </LocalToastViewport>
        <TokenUsageStudioSkeleton animated={false} includeActivityCard={includeActivityCard} />
      </>
    );
  }

  const showDetailsErrorToast = Boolean(error && !loading && !errorDismissed);

  return (
    <div className="token-studio-root select-none space-y-4">
      {showDetailsErrorToast ? (
        <LocalToastViewport surface="catalog">
          <PersistentToast
            tone="error"
            message={t("settings.usage.detailsUnavailable", {
              defaultValue: "Could not load detailed usage breakdown.",
            })}
            action={onRetry ? {
              label: t("common.retry", { defaultValue: "Retry" }),
              run: () => {
                setErrorDismissed(false);
                onRetry();
              },
            } : undefined}
            secondaryAction={{
              label: t("common.dismiss", { defaultValue: "Dismiss" }),
              run: () => setErrorDismissed(true),
            }}
          />
        </LocalToastViewport>
      ) : null}
      <div className="token-kpi-grid">
        <KpiCard
          label={t("settings.usage.volume30d", { defaultValue: "30-day volume" })}
          value={compact(metrics.total30d)}
          numericValue={metrics.total30d}
          title={t("settings.usage.tokensCount", {
            defaultValue: "{{tokens}} tokens",
            tokens: exact(metrics.total30d),
          })}
          meta={t("settings.usage.kpiDailyAndYear", {
            defaultValue: "{{daily}}/day, {{year}} in 12m",
            daily: compact(metrics.dailyAverage30d),
            year: compact(metrics.total365d),
          })}
        />
        <KpiCard
          label={t("settings.usage.cacheHitRate", { defaultValue: "Cache hit rate" })}
          value={metrics.cacheHitRate !== null ? percent(metrics.cacheHitRate) : "-"}
          numericValue={metrics.cacheHitRate !== null ? Math.round(metrics.cacheHitRate * 1000) / 10 : undefined}
          accentBar={metrics.cacheHitRate}
          title={metrics.cacheRead30d > 0 ? t("settings.usage.cachedTokensCount", {
            defaultValue: "{{tokens}} cached tokens",
            tokens: exact(metrics.cacheRead30d),
          }) : undefined}
          meta={metrics.cacheRead30d > 0
            ? t("settings.usage.cacheSavedSummary", {
                defaultValue: "{{tokens}} served from cache",
                tokens: compact(metrics.cacheRead30d),
              })
            : t("settings.usage.cacheNotObserved", { defaultValue: "Not reported by provider" })}
        />
        <KpiCard
          label={t("settings.usage.requests", { defaultValue: "Requests" })}
          value={display(metrics.requests30d)}
          numericValue={metrics.requests30d}
          title={metrics.peakDay > 0 ? t("settings.usage.peakDayTokensCount", {
            defaultValue: "{{tokens}} peak day tokens",
            tokens: exact(metrics.peakDay),
          }) : undefined}
          meta={metrics.successRate !== null
            ? t("settings.usage.requestsMeta", {
                defaultValue: "{{rate}} ok, Peak {{peak}}",
                rate: percent(metrics.successRate),
                peak: compact(metrics.peakDay),
              })
            : t("settings.usage.peakDayValue", {
                defaultValue: "Peak {{peak}}",
                peak: compact(metrics.peakDay),
              })}
        />
      </div>

      <ModelLeaderboardSection usage={usage} days={days30} locale={i18n.language} loading={loading} />
      {activityCard}
      <SourcesSection days={days30} locale={i18n.language} />
    </div>
  );
}
