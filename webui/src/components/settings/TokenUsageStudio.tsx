import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";

import { BlurMorph, RollingNumber } from "@/components/ui/motion-primitives";
import { LocalToastViewport, PersistentToast } from "@/components/ui/toast";
import { useLiquidGlass } from "@/lib/liquid-glass";
import { cn } from "@/lib/utils";
import { TokenUsageDailyComposition } from "@/components/settings/TokenUsageDailyComposition";
import { TokenUsageModelTrend } from "@/components/settings/TokenUsageModelTrend";
import { TokenUsageModelsBodySkeleton, TokenUsageStudioSkeleton } from "@/components/settings/TokenUsageSkeleton";
import { GlassCard, UsageSources, UsageTabs, useUsageFormat, useUsageWindow } from "@/components/settings/usage-chart";
import {
  USAGE_MODEL_COLORS, formatSharePercent, summarizeModelLeaderboard, type DailySlot, type Usage,
} from "@/components/settings/usage-activity";

export function useUsageError(error?: boolean, onRetry?: () => void) {
  const { t } = useTranslation();
  const [dismissed, setDismissed] = useState(false);
  useEffect(() => {
    if (!error) setDismissed(false);
  }, [error]);
  const retry = useCallback(() => {
    setDismissed(false);
    onRetry?.();
  }, [onRetry]);
  function notice(kind: "overview" | "details" | "unavailable") {
    const canDismiss = kind !== "unavailable";
    return (
      <PersistentToast
        tone="error"
        message={kind === "details"
          ? t("settings.usage.detailsUnavailable", { defaultValue: "Could not load detailed usage breakdown." })
          : t("settings.usage.unavailable", { defaultValue: "Usage data is unavailable." })}
        action={onRetry ? { label: t("common.retry", { defaultValue: "Retry" }), run: canDismiss ? retry : onRetry } : undefined}
        secondaryAction={canDismiss ? {
          label: t("common.dismiss", { defaultValue: "Dismiss" }),
          run: () => setDismissed(true),
        } : undefined}
      />
    );
  }
  return { dismissed, retry, notice };
}

function KpiCard({ label, title, meta, accentBar, ...number }: {
  label: string;
  value: string;
  numericValue?: number;
  title?: string;
  meta: string;
  accentBar?: number | null;
}) {
  const ref = useRef<HTMLDivElement>(null);
  useLiquidGlass(ref, { rim: "diagonal" });
  return (
    <div ref={ref} className="token-glass-surface flex min-w-0 select-none flex-col justify-between gap-2.5 p-4 sm:p-5">
      <span className="text-[11.5px] font-medium text-muted-foreground">{label}</span>
      <div className="space-y-1.5">
        <p className="text-[22px] font-semibold leading-none tracking-tight tabular-nums text-foreground" title={title}>
          <RollingNumber {...number} />
        </p>
        {accentBar != null && (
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

function ModelLeaderboardSection({ usage, days, total, loading }: {
  usage: Usage;
  days: DailySlot[];
  total: number;
  loading?: boolean;
}) {
  const { t, display, tokenCount, percent, seconds } = useUsageFormat();
  const [mode, setMode] = useState<"models" | "cache">("models");
  const [expanded, setExpanded] = useState(false);
  const { providers_30d: providers, model_days_30d: modelDays } = usage;
  const leaderboard = useMemo(() => summarizeModelLeaderboard(providers, modelDays), [providers, modelDays]);
  const estimated = days.reduce((sum, day) => sum + (day.usage?.estimated_tokens ?? 0), 0);
  const hasTrend = Boolean(modelDays?.length);
  const hasModels = hasTrend || leaderboard.length > 0;
  const canSwitch = hasTrend && total > 0;
  const showTrend = hasTrend && (!canSwitch || mode === "models");
  const state = loading && !hasModels ? "loading" : hasModels || total > 0 ? "ready" : "empty";
  const contentKey = state === "ready" ? `ready-${showTrend ? "models" : "cache"}` : state;
  const ranking = t("settings.usage.modelRankingTitle", { defaultValue: "Favorite models" });
  const hidden = leaderboard.length - 5;

  function renderModel(row: typeof leaderboard[number], index: number) {
    const color = USAGE_MODEL_COLORS[Math.min(index, USAGE_MODEL_COLORS.length - 1)];
    const width = row.totalTokens > 0 ? Math.max(2, row.totalTokens / leaderboard[0].totalTokens * 100) : 0;
    return (
      <div key={row.key} role="listitem" className="-mx-2 rounded-control px-2 py-2.5 transition-colors hover:bg-foreground/[0.03]">
        <div className="flex items-baseline justify-between gap-3">
          <div className="flex min-w-0 items-center gap-2">
            <span aria-hidden className={cn("size-2 shrink-0 rounded-full", color)} />
            <span className="truncate text-[13px] font-medium text-foreground">{row.label}</span>
            {index === 0 && row.totalTokens > 0 && (
              <span className="shrink-0 rounded-full bg-[var(--usage-series-first)]/12 px-2 py-0.5 text-[10.5px] font-medium leading-none text-[#ad450b] dark:bg-[#f4a949]/15 dark:text-[#fbcb89]">
                {t("settings.usage.mostUsedBadge", { defaultValue: "Most used" })}
              </span>
            )}
          </div>
          <div className="flex shrink-0 items-baseline gap-2.5 tabular-nums" title={tokenCount(row.totalTokens)}>
            <span className="text-[12.5px] font-medium text-foreground">{display(row.totalTokens)}</span>
            <span className="w-11 text-right text-[11.5px] text-muted-foreground">{formatSharePercent(row.share, percent)}</span>
          </div>
        </div>
        <div className="mt-1.5 pl-4" aria-hidden>
          <div className="h-1 w-full overflow-hidden rounded-full bg-foreground/[0.06]">
            {width > 0 && (
              <div className={cn("h-full rounded-full transition-[width] duration-300", color)} style={{ width: `${width}%` }} />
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
              {t("settings.usage.throughputValue", { defaultValue: "{{value}} tok/s", value: display(Math.round(row.tokPerSec)) })}
            </span>
          )}
          {row.ttftMs !== null && (
            <span title={t("settings.usage.ttftLabel", { defaultValue: "Time to first token" })}>
              {t("settings.usage.ttftValue", { defaultValue: "TTFT {{seconds}}s", seconds: seconds(row.ttftMs) })}
            </span>
          )}
        </div>
      </div>
    );
  }

  return (
    <GlassCard className="space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap items-baseline gap-2">
          <h4 className="text-sm font-medium text-foreground">
            {t("settings.usage.modelsArenaTitle", { defaultValue: "Models & trends" })}
          </h4>
          {estimated > 0 && total > 0 && (
            <span className="text-[11px] text-muted-foreground">
              {t("settings.usage.estimatedShare", {
                defaultValue: "{{percent}} of tokens are estimated",
                percent: percent(estimated / total),
              })}
            </span>
          )}
        </div>
        {canSwitch && (
          <UsageTabs
            value={mode}
            ariaLabel={t("settings.usage.breakdownSwitcher", { defaultValue: "30-day breakdown view" })}
            options={[
              { value: "models", label: t("settings.usage.breakdownModes.models", { defaultValue: "By model" }) },
              { value: "cache", label: t("settings.usage.breakdownModes.cache", { defaultValue: "Cache & output" }) },
            ]}
            onChange={setMode}
          />
        )}
      </div>
      <BlurMorph contentKey={contentKey} variant="block">
        {state === "loading" ? (
          <TokenUsageModelsBodySkeleton animated />
        ) : state === "empty" ? (
          <p className="text-sm text-muted-foreground">
            {t("settings.usage.modelsUnavailable", { defaultValue: "No model breakdown available." })}
          </p>
        ) : (
          <div className="space-y-6">
            {showTrend && modelDays ? (
              <TokenUsageModelTrend days={days} modelDays={modelDays} models={providers} />
            ) : total > 0 ? <TokenUsageDailyComposition days={days} /> : null}
            {leaderboard.length > 0 && (
              <div className="border-t token-glass-divider pt-5">
                <div className="pb-2 text-[12px] font-medium text-foreground/85">{ranking}</div>
                <div className="divide-y token-glass-divider" role="list" aria-label={ranking}>
                  {(expanded ? leaderboard : leaderboard.slice(0, 5)).map(renderModel)}
                </div>
                {hidden > 0 && (
                  <button
                    type="button"
                    onClick={() => setExpanded((current) => !current)}
                    className="mt-2 rounded-full px-2 py-1 text-[11.5px] font-medium text-muted-foreground transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  >
                    {expanded
                      ? t("settings.usage.showFewerModels", { defaultValue: "Show fewer" })
                      : t("settings.usage.showMoreModels", { defaultValue: "Show {{count}} more models", count: hidden })}
                  </button>
                )}
              </div>
            )}
          </div>
        )}
      </BlurMorph>
    </GlassCard>
  );
}

export function TokenUsageStudio(props: {
  usage?: Usage;
  timeZone?: string;
  days?: DailySlot[];
  loading?: boolean;
  error?: boolean;
  onRetry?: () => void;
  activityCard?: ReactNode;
}) {
  const { usage, loading, error, activityCard } = props;
  const { t, exact, compact, display, percent, tokenCount } = useUsageFormat();
  const { days, metrics } = useUsageWindow(usage, props.timeZone, props.days);
  const { dismissed, notice } = useUsageError(error, props.onRetry);
  if (!usage) return (
    <>
      {!loading && <LocalToastViewport surface="catalog">{notice("unavailable")}</LocalToastViewport>}
      <TokenUsageStudioSkeleton animated={Boolean(loading)} includeActivityCard={Boolean(activityCard)} />
    </>
  );

  const { total30d, requests30d, cacheRead30d, cacheHitRate, peakDay, successRate } = metrics;
  const peak = compact(peakDay);
  return (
    <div className="token-studio-root select-none space-y-4">
      {error && !loading && !dismissed && <LocalToastViewport surface="catalog">{notice("details")}</LocalToastViewport>}
      <div className="token-kpi-grid">
        <KpiCard
          label={t("settings.usage.volume30d", { defaultValue: "30-day volume" })}
          value={compact(total30d)}
          numericValue={total30d}
          title={tokenCount(total30d)}
          meta={t("settings.usage.kpiDailyAndYear", {
            defaultValue: "{{daily}}/day, {{year}} in 12m",
            daily: compact(metrics.dailyAverage30d),
            year: compact(metrics.total365d),
          })}
        />
        <KpiCard
          label={t("settings.usage.cacheHitRate", { defaultValue: "Cache hit rate" })}
          value={cacheHitRate !== null ? percent(cacheHitRate) : "-"}
          numericValue={cacheHitRate !== null ? Math.round(cacheHitRate * 1000) / 10 : undefined}
          accentBar={cacheHitRate}
          title={cacheRead30d > 0 ? t("settings.usage.cachedTokensCount", {
            defaultValue: "{{tokens}} cached tokens",
            tokens: exact(cacheRead30d),
          }) : undefined}
          meta={cacheRead30d > 0
            ? t("settings.usage.cacheSavedSummary", { defaultValue: "{{tokens}} served from cache", tokens: compact(cacheRead30d) })
            : t("settings.usage.cacheNotObserved", { defaultValue: "Not reported by provider" })}
        />
        <KpiCard
          label={t("settings.usage.requests", { defaultValue: "Requests" })}
          value={display(requests30d)}
          numericValue={requests30d}
          title={peakDay > 0 ? t("settings.usage.peakDayTokensCount", {
            defaultValue: "{{tokens}} peak day tokens",
            tokens: exact(peakDay),
          }) : undefined}
          meta={successRate !== null
            ? t("settings.usage.requestsMeta", { defaultValue: "{{rate}} ok, Peak {{peak}}", rate: percent(successRate), peak })
            : t("settings.usage.peakDayValue", { defaultValue: "Peak {{peak}}", peak })}
        />
      </div>
      <ModelLeaderboardSection usage={usage} days={days} total={total30d} loading={loading} />
      {activityCard}
      <UsageSources days={days} />
    </div>
  );
}
