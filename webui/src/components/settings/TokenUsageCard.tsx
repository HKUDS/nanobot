import { useMemo, useRef, useState, type KeyboardEvent } from "react";
import { motion } from "motion/react";
import { useTranslation } from "react-i18next";
import { ChevronRight } from "@/icons";

import { MOTION_SPRINGS } from "@/components/ui/motion-presets";
import { BlurMorph, RollingNumber, useMotionAllowed } from "@/components/ui/motion-primitives";
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@/components/ui/tooltip";
import { useLiquidGlass } from "@/lib/liquid-glass";
import type { SettingsPayload } from "@/lib/types";
import { usageFormats } from "@/lib/usage-number";
import { cn } from "@/lib/utils";
import { TokenUsageDetails } from "@/components/settings/TokenUsageDetails";
import { TokenUsageCardSkeleton } from "@/components/settings/TokenUsageSkeleton";
import { UsageSourceLabel, UsageTabs } from "@/components/settings/usage-chart";
import {
  USAGE_SOURCE_COLORS,
  buildDailyWindow,
  buildHeatmapGrid,
  buildWeeklySeries,
  formatMonthShort,
  formatSharePercent,
  summarizeSources,
  summarizeWindowMetrics,
  todayInTimeZone,
  tokenSegments,
  type HeatmapCell,
  type WeeklyBucket,
} from "@/components/settings/usage-activity";

type Usage = NonNullable<SettingsPayload["usage"]>;
export type UsageActivityMode = "daily" | "weekly";

function showLatestWeek(viewport: HTMLDivElement | null) {
  if (!viewport) return;
  const isRtl = getComputedStyle(viewport).direction === "rtl";
  viewport.scrollLeft = isRtl ? -viewport.scrollWidth : viewport.scrollWidth;
}

function DailyHeatmapStage({
  grid,
  locale,
  segmentLabels,
  hoveredCell,
  onHoverCell,
}: {
  grid: ReturnType<typeof buildHeatmapGrid>;
  locale: string;
  segmentLabels: string[];
  hoveredCell: HeatmapCell | null;
  onHoverCell: (cell: HeatmapCell | null) => void;
}) {
  const { t } = useTranslation();
  const { display, exact, percent } = usageFormats(locale);
  const [focusedDate, setFocusedDate] = useState<string | null>(null);
  const cellRefs = useRef(new Map<string, HTMLSpanElement>());

  const interactiveCells = useMemo(() => {
    const list: Array<{ cell: HeatmapCell; col: number; row: number }> = [];
    grid.columns.forEach((column, col) => {
      column.forEach((cell, row) => {
        if (!cell.future && (cell.tokens > 0 || (cell.usage?.requests ?? 0) > 0)) {
          list.push({ cell, col, row });
        }
      });
    });
    return list;
  }, [grid.columns]);

  const activeDate = useMemo(() => {
    if (!interactiveCells.length) return null;
    if (focusedDate && interactiveCells.some((item) => item.cell.date === focusedDate)) {
      return focusedDate;
    }
    return interactiveCells[interactiveCells.length - 1].cell.date;
  }, [focusedDate, interactiveCells]);

  const handleCellKeyDown = (event: KeyboardEvent<HTMLSpanElement>, col: number, row: number, date: string) => {
    const currentIndex = interactiveCells.findIndex((item) => item.cell.date === date);
    if (currentIndex === -1) return;
    let target: { cell: HeatmapCell; col: number; row: number } | undefined;
    if (event.key === "Home") {
      target = interactiveCells[0];
    } else if (event.key === "End") {
      target = interactiveCells[interactiveCells.length - 1];
    } else if (event.key === "ArrowDown") {
      target = interactiveCells[Math.min(interactiveCells.length - 1, currentIndex + 1)];
    } else if (event.key === "ArrowUp") {
      target = interactiveCells[Math.max(0, currentIndex - 1)];
    } else if (event.key === "ArrowRight") {
      target =
        interactiveCells.find((item) => item.col > col && item.row === row)
        ?? interactiveCells.find((item) => item.col > col)
        ?? interactiveCells[Math.min(interactiveCells.length - 1, currentIndex + 1)];
    } else if (event.key === "ArrowLeft") {
      for (let i = interactiveCells.length - 1; i >= 0; i -= 1) {
        const item = interactiveCells[i];
        if (item.col < col && item.row === row) {
          target = item;
          break;
        }
      }
      if (!target) {
        for (let i = interactiveCells.length - 1; i >= 0; i -= 1) {
          const item = interactiveCells[i];
          if (item.col < col) {
            target = item;
            break;
          }
        }
      }
      target ??= interactiveCells[Math.max(0, currentIndex - 1)];
    } else {
      return;
    }
    event.preventDefault();
    if (!target) return;
    setFocusedDate(target.cell.date);
    onHoverCell(target.cell);
    const node = cellRefs.current.get(target.cell.date);
    node?.focus();
    node?.scrollIntoView?.({ block: "nearest", inline: "nearest" });
  };

  return (
    <div className="select-none" onPointerLeave={() => onHoverCell(null)}>
      <div ref={showLatestWeek} className="token-heatmap-viewport overflow-x-auto pb-1 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
        <div
          className="grid min-w-[440px] gap-[3px] sm:gap-[4px]"
          style={{ gridTemplateColumns: `repeat(${grid.weeks}, minmax(0, 1fr))` }}
          role="group"
          aria-label={t("settings.usage.dailyTrend", { defaultValue: "Daily token usage" })}
        >
          <TooltipProvider delayDuration={0} disableHoverableContent>
            {grid.columns.map((column, colIndex) => (
              <div key={colIndex} className="grid grid-rows-7 gap-[3px] sm:gap-[4px]">
                {column.map((cell, rowIndex) => {
                  if (cell.future) {
                    return (
                      <span
                        key={cell.date}
                        aria-hidden
                        data-future="true"
                        data-level="0"
                        className="token-heatmap-cell aspect-square w-full rounded-[3px]"
                      />
                    );
                  }
                  const segments = tokenSegments(cell.usage);
                  const baseLabel = t("settings.usage.cellTitle", {
                    defaultValue: "{{date}}: {{tokens}} tokens, {{requests}} requests",
                    date: cell.date,
                    tokens: exact(cell.tokens),
                    requests: cell.usage?.requests ?? 0,
                  });
                  const interactive = cell.tokens > 0 || (cell.usage?.requests ?? 0) > 0;
                  if (!interactive) {
                    return (
                      <span
                        key={cell.date}
                        role="img"
                        aria-label={baseLabel}
                        data-level="0"
                        data-today={cell.isToday ? "true" : undefined}
                        className="token-heatmap-cell aspect-square w-full rounded-[3px]"
                      />
                    );
                  }
                  const fullLabel = `${baseLabel}; ${segments.map((value, index) => `${segmentLabels[index]}: ${exact(value)}`).join(", ")}`;
                  const isHovered = hoveredCell?.date === cell.date;
                  return (
                    <Tooltip key={cell.date}>
                      <TooltipTrigger asChild>
                        <span
                          ref={(node) => {
                            if (node) cellRefs.current.set(cell.date, node);
                            else cellRefs.current.delete(cell.date);
                          }}
                          tabIndex={cell.date === activeDate ? 0 : -1}
                          role="img"
                          aria-label={fullLabel}
                          data-level={cell.level}
                          data-today={cell.isToday ? "true" : undefined}
                          data-interactive="true"
                          onPointerEnter={() => onHoverCell(cell)}
                          onFocus={() => {
                            setFocusedDate(cell.date);
                            onHoverCell(cell);
                          }}
                          onBlur={() => onHoverCell(null)}
                          onKeyDown={(event) => handleCellKeyDown(event, colIndex, rowIndex, cell.date)}
                          className={cn(
                            "token-heatmap-cell relative block aspect-square w-full cursor-pointer rounded-[3px]",
                            hoveredCell && !isHovered && "opacity-75",
                          )}
                        />
                      </TooltipTrigger>
                      <TooltipContent className="min-w-52 select-none p-3">
                        <div className="mb-2 flex items-baseline justify-between gap-6 font-medium tabular-nums">
                          <span>{cell.date}</span>
                          <span title={exact(cell.tokens)}>{display(cell.tokens)}</span>
                        </div>
                        <dl className="space-y-1.5 text-xs">
                          <div className="flex justify-between gap-6">
                            <dt className="text-muted-foreground">{t("settings.usage.cachedInput", { defaultValue: "Cached input" })}</dt>
                            <dd className="tabular-nums" title={exact(segments[0])}>{display(segments[0])}</dd>
                          </div>
                          {segments[1] > 0 && (
                            <div className="flex justify-between gap-6">
                              <dt className="text-muted-foreground">{t("settings.usage.cacheWrite", { defaultValue: "Cache write" })}</dt>
                              <dd className="tabular-nums" title={exact(segments[1])}>{display(segments[1])}</dd>
                            </div>
                          )}
                          <div className="flex justify-between gap-6">
                            <dt className="text-muted-foreground">{t("settings.usage.outputTokens", { defaultValue: "Output" })}</dt>
                            <dd className="tabular-nums" title={exact(segments[4])}>{display(segments[4])}</dd>
                          </div>
                          <div className="flex justify-between gap-6 border-t border-border/50 pt-1.5">
                            <dt className="text-muted-foreground">{t("settings.usage.cacheHitRate", { defaultValue: "Cache hit rate" })}</dt>
                            <dd className="tabular-nums">
                              {cell.usage?.cache_read_observed_input_tokens
                                ? percent(cell.usage.cache_read_tokens / cell.usage.cache_read_observed_input_tokens)
                                : "-"}
                            </dd>
                          </div>
                          <div className="flex justify-between gap-6">
                            <dt className="text-muted-foreground">{t("settings.usage.requests", { defaultValue: "Requests" })}</dt>
                            <dd className="tabular-nums">
                              {display(cell.usage?.requests ?? 0)}
                              {(cell.usage?.failed_requests ?? 0) > 0 && (
                                <span className="text-muted-foreground">
                                  {" "}({t("settings.usage.failedRequests", { defaultValue: "{{count}} failed", count: display(cell.usage?.failed_requests ?? 0) })})
                                </span>
                              )}
                            </dd>
                          </div>
                        </dl>
                      </TooltipContent>
                    </Tooltip>
                  );
                })}
              </div>
            ))}
          </TooltipProvider>
        </div>

        <div className="relative mt-2.5 h-4 min-w-[440px] text-[11px] tabular-nums text-muted-foreground/80" aria-hidden>
          {grid.months.map((anchor) => {
            const trailing = anchor.col >= grid.weeks - 2;
            return (
              <span
                key={`${anchor.col}-${anchor.date}`}
                className="absolute top-0 whitespace-nowrap"
                style={trailing ? { insetInlineEnd: 0 } : { insetInlineStart: `${(anchor.col / grid.weeks) * 100}%` }}
              >
                {formatMonthShort(anchor.date, locale)}
              </span>
            );
          })}
        </div>
      </div>

      <div className="mt-2 flex items-center justify-end gap-1.5 text-[10.5px] text-muted-foreground/75" aria-hidden>
        <span>{t("settings.usage.intensityLess", { defaultValue: "Less" })}</span>
        {([0, 1, 2, 3, 4, 5] as const).map((level) => (
          <span key={level} data-level={level} className="token-heatmap-cell inline-block size-2.5 rounded-[2.5px]" />
        ))}
        <span>{t("settings.usage.intensityMore", { defaultValue: "More" })}</span>
      </div>
    </div>
  );
}

function WeeklyPulseStage({
  buckets,
  locale,
  hoveredWeek,
  onHoverWeek,
}: {
  buckets: WeeklyBucket[];
  locale: string;
  hoveredWeek: WeeklyBucket | null;
  onHoverWeek: (week: WeeklyBucket | null) => void;
}) {
  const { t } = useTranslation();
  const motionAllowed = useMotionAllowed();
  const { display, exact, compact, percent, date: formatDate } = usageFormats(locale);

  const peak = Math.max(0, ...buckets.map((bucket) => bucket.totalTokens));
  const activeBuckets = buckets.filter((bucket) => bucket.totalTokens > 0);
  const average = activeBuckets.length
    ? activeBuckets.reduce((sum, bucket) => sum + bucket.totalTokens, 0) / activeBuckets.length
    : 0;
  const averageTop = peak > 0 ? Math.min(96, Math.max(4, (1 - average / peak) * 100)) : 100;

  const monthAnchors = useMemo(() => {
    const anchors: Array<{ index: number; date: string }> = [];
    let last = "";
    buckets.forEach((bucket, index) => {
      const month = bucket.startDate.slice(0, 7);
      if (month !== last && (!anchors.length || index - anchors[anchors.length - 1].index >= 3)) {
        anchors.push({ index, date: bucket.startDate });
        last = month;
      }
    });
    return anchors;
  }, [buckets]);

  return (
    <div className="select-none" onPointerLeave={() => onHoverWeek(null)}>
      <div className="relative h-[126px] pt-5">
        {peak > 0 && average > 0 && (
          <>
            <span aria-hidden className="pointer-events-none absolute right-0 top-0 text-[10px] tabular-nums text-muted-foreground/80">
              {t("settings.usage.avgShort", { defaultValue: "Avg {{value}}", value: compact(average) })}
            </span>
            <div
              aria-hidden
              className="pointer-events-none absolute inset-x-0 border-t border-dashed border-foreground/15"
              style={{ top: `calc(1.25rem + ${averageTop}% * 0.84)` }}
            />
          </>
        )}
        <div
          className="relative grid h-full items-end gap-1.5"
          style={{ gridTemplateColumns: `repeat(${buckets.length}, minmax(0, 1fr))` }}
          role="group"
          aria-label={t("settings.usage.weeklyTrend", { defaultValue: "Weekly token activity" })}
        >
          <TooltipProvider delayDuration={0} disableHoverableContent>
            {buckets.map((bucket, index) => {
              const isHovered = hoveredWeek?.startDate === bucket.startDate;
              const isDimmed = hoveredWeek !== null && !isHovered;
              const heightPct = peak > 0 && bucket.totalTokens > 0
                ? Math.max(6, (bucket.totalTokens / peak) * 100)
                : 0;
              const label = t("settings.usage.weeklyBarLabel", {
                defaultValue: "{{start}} – {{end}}: {{tokens}} tokens",
                start: bucket.startDate,
                end: bucket.endDate,
                tokens: exact(bucket.totalTokens),
              });
              if (bucket.totalTokens === 0) {
                return (
                  <span key={bucket.startDate} role="img" aria-label={label} className="flex h-full items-end">
                    <span className="h-[3px] w-full rounded-full bg-foreground/[0.06]" />
                  </span>
                );
              }
              return (
                <Tooltip key={bucket.startDate}>
                  <TooltipTrigger asChild>
                    <span
                      tabIndex={0}
                      role="img"
                      aria-label={label}
                      onPointerEnter={() => onHoverWeek(bucket)}
                      onFocus={() => onHoverWeek(bucket)}
                      onBlur={() => onHoverWeek(null)}
                      className={cn(
                        "flex h-full cursor-pointer items-end rounded-sm transition-opacity duration-150 focus-visible:outline focus-visible:outline-2 focus-visible:outline-ring",
                        isDimmed && "opacity-40",
                      )}
                    >
                      <motion.span
                        initial={motionAllowed ? { scaleY: 0, opacity: 0.4 } : false}
                        animate={motionAllowed ? { scaleY: 1, opacity: 1 } : undefined}
                        transition={{ ...MOTION_SPRINGS.gentle, delay: Math.min(index * 0.012, 0.25) }}
                        data-hovered={isHovered ? "true" : undefined}
                        className="token-weekly-bar block w-full origin-bottom rounded-t-[4px] transition-[filter] duration-150"
                        style={{ height: `${heightPct}%` }}
                      />
                    </span>
                  </TooltipTrigger>
                  <TooltipContent className="min-w-52 select-none p-3">
                    <div className="mb-2 flex items-baseline justify-between gap-4 text-xs font-medium tabular-nums">
                      <span>{formatDate(bucket.startDate)} – {formatDate(bucket.endDate)}</span>
                      <span title={exact(bucket.totalTokens)}>{display(bucket.totalTokens)}</span>
                    </div>
                    <dl className="space-y-1.5 text-xs">
                      {bucket.deltaRatio !== null && (
                        <div className="flex justify-between gap-6">
                          <dt className="text-muted-foreground">{t("settings.usage.weekOverWeek", { defaultValue: "vs prior week" })}</dt>
                          <dd className="tabular-nums">
                            {bucket.deltaRatio >= 0 ? `+${percent(bucket.deltaRatio)}` : percent(bucket.deltaRatio)}
                          </dd>
                        </div>
                      )}
                      <div className="flex justify-between gap-6">
                        <dt className="text-muted-foreground">{t("settings.usage.activeDaysLabel", { defaultValue: "Active days" })}</dt>
                        <dd className="tabular-nums">{bucket.activeDays}/7</dd>
                      </div>
                      <div className="flex justify-between gap-6">
                        <dt className="text-muted-foreground">{t("settings.usage.cacheHitRate", { defaultValue: "Cache hit rate" })}</dt>
                        <dd className="tabular-nums">
                          {bucket.cacheObservedInputTokens > 0
                            ? percent(bucket.cacheReadTokens / bucket.cacheObservedInputTokens)
                            : "-"}
                        </dd>
                      </div>
                      <div className="flex justify-between gap-6">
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
      </div>

      <div className="relative mt-2.5 h-4 text-[11px] tabular-nums text-muted-foreground/80" aria-hidden>
        {monthAnchors.map((anchor) => {
          const trailing = anchor.index >= buckets.length - 2;
          return (
            <span
              key={anchor.date}
              className="absolute top-0 whitespace-nowrap"
              style={trailing ? { insetInlineEnd: 0 } : { insetInlineStart: `${(anchor.index / Math.max(1, buckets.length)) * 100}%` }}
            >
              {formatMonthShort(anchor.date, locale)}
            </span>
          );
        })}
      </div>
    </div>
  );
}

export function TokenUsageCard({
  usage,
  timeZone,
  loading,
  unavailablePlaceholder,
  onDetailsOpenChange,
  onOpenUsagePage,
  detailsLoading,
  detailsError,
  onRetryDetails,
  variant = "overview",
}: {
  usage?: Usage;
  timeZone?: string;
  loading?: boolean;
  unavailablePlaceholder?: boolean;
  detailsLoading?: boolean;
  detailsError?: boolean;
  onRetryDetails?: () => void;
  onDetailsOpenChange?: (open: boolean) => void;
  onOpenUsagePage?: () => void;
  variant?: "overview" | "studio";
}) {
  const { t, i18n } = useTranslation();
  const cardRef = useRef<HTMLDivElement>(null);
  useLiquidGlass(cardRef, { rim: "diagonal" });

  const [mode, setMode] = useState<UsageActivityMode>("daily");
  const [hoveredCell, setHoveredCell] = useState<HeatmapCell | null>(null);
  const [hoveredWeek, setHoveredWeek] = useState<WeeklyBucket | null>(null);

  const today = todayInTimeZone(timeZone);
  const isStudio = variant === "studio";
  const days30 = useMemo(() => buildDailyWindow(usage, today, 30), [usage, today]);
  const heatmap = useMemo(() => buildHeatmapGrid(usage, today, 32), [usage, today]);
  const weeklyBuckets = useMemo(() => buildWeeklySeries(usage, today, 20), [usage, today]);
  const sources = useMemo(() => summarizeSources(days30), [days30]);
  const metrics = useMemo(() => summarizeWindowMetrics(usage, days30), [usage, days30]);

  const peakDayTokens = Math.max(metrics.peakDay, heatmap.peakTokens);
  const hasAnyActivity = heatmap.windowTotal > 0 || metrics.total30d > 0;
  const { exact, compact, percent, date: formatDate } = usageFormats(i18n.language);

  const segmentLabels = [
    t("settings.usage.cachedInput", { defaultValue: "Cached input" }),
    t("settings.usage.cacheWrite", { defaultValue: "Cache write" }),
    t("settings.usage.cacheMiss", { defaultValue: "Cache miss" }),
    t("settings.usage.cacheUnknown", { defaultValue: "Cache status unknown" }),
    t("settings.usage.outputTokens", { defaultValue: "Output" }),
    t("settings.usage.otherTokens", { defaultValue: "Other tokens" }),
  ];

  let activeValue = metrics.total30d;
  let captionKey = `mode-${mode}`;
  let captionText = t("settings.usage.last30Days", { defaultValue: "Last 30 days" });
  let studioInlineValue: string | null = null;

  if (mode === "daily") {
    if (hoveredCell) {
      activeValue = hoveredCell.tokens;
      captionKey = `day-${hoveredCell.date}`;
      captionText = formatDate(hoveredCell.date);
      studioInlineValue = compact(hoveredCell.tokens);
    }
  } else if (hoveredWeek) {
    activeValue = hoveredWeek.totalTokens;
    captionKey = `week-${hoveredWeek.startDate}`;
    captionText = `${formatDate(hoveredWeek.startDate)} – ${formatDate(hoveredWeek.endDate)}`;
    studioInlineValue = compact(hoveredWeek.totalTokens);
  } else {
    const latestWeek = weeklyBuckets[weeklyBuckets.length - 1];
    activeValue = latestWeek?.totalTokens ?? 0;
    captionKey = "this-week";
    captionText = t("settings.usage.thisWeek", { defaultValue: "This week" });
    studioInlineValue = latestWeek ? compact(latestWeek.totalTokens) : null;
  }

  const showCardSkeleton = !usage && Boolean(loading || unavailablePlaceholder);

  return (
    <div
      ref={cardRef}
      data-testid="token-usage-card"
      className={cn("token-glass-surface min-w-0 select-none", isStudio ? "p-5 sm:p-6" : "p-6")}
    >
      {showCardSkeleton ? (
        <TokenUsageCardSkeleton
          title={t("settings.usage.shortTitle", { defaultValue: "Token usage" })}
          animated={Boolean(loading)}
          studio={isStudio}
        />
      ) : (
      <div className="space-y-5">
        <div className={cn("flex justify-between gap-3", isStudio ? "items-center" : "items-start", hasAnyActivity && "flex-wrap")}>
          <div className="min-w-0">
            <h3 className="flex flex-wrap items-baseline gap-2 text-sm font-medium leading-5 text-foreground">
              {t("settings.usage.shortTitle", { defaultValue: "Token usage" })}
              {usage && (
                <BlurMorph contentKey={captionKey} inline>
                  <span className="inline-flex items-baseline gap-2 text-[11px] font-normal leading-none tabular-nums text-muted-foreground">
                    <span>{captionText}</span>
                    {isStudio && studioInlineValue && (
                      <span className="font-medium text-foreground/85">{studioInlineValue}</span>
                    )}
                  </span>
                </BlurMorph>
              )}
            </h3>
            {!isStudio && (
              <p
                className="mt-2 text-3xl font-semibold tracking-tight tabular-nums text-foreground"
                aria-label={usage ? t("settings.usage.total30dAria", {
                  defaultValue: "{{tokens}} tokens in the last 30 days",
                  tokens: exact(metrics.total30d),
                }) : undefined}
              >
                <RollingNumber value={usage ? compact(activeValue) : "-"} numericValue={usage ? activeValue : undefined} />
              </p>
            )}
          </div>

          <div className="flex flex-wrap items-center gap-2">
            {usage && hasAnyActivity && (
              <UsageTabs
                value={mode}
                ariaLabel={t("settings.usage.modeSwitcher", { defaultValue: "Token activity view" })}
                options={[
                  { value: "daily", label: t("settings.usage.modes.daily", { defaultValue: "Daily" }) },
                  { value: "weekly", label: t("settings.usage.modes.weekly", { defaultValue: "Weekly" }) },
                ]}
                onChange={(next) => {
                  setMode(next);
                  setHoveredCell(null);
                  setHoveredWeek(null);
                }}
              />
            )}
            {usage && !isStudio && (
              onOpenUsagePage ? (
                <button
                  type="button"
                  onClick={onOpenUsagePage}
                  className="group/details settings-hover flex shrink-0 items-center gap-0.5 rounded-full py-1 pe-2 ps-2.5 text-xs text-muted-foreground transition-colors hover:text-foreground focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
                >
                  {t("settings.usage.viewDetails", { defaultValue: "View details" })}
                  <ChevronRight className="size-3.5 transition-transform duration-150 group-hover/details:translate-x-0.5 motion-reduce:transition-none" aria-hidden />
                </button>
              ) : (
                <TokenUsageDetails
                  usage={usage}
                  timeZone={timeZone}
                  days={days30}
                  onOpenChange={onDetailsOpenChange}
                  loading={detailsLoading}
                  error={detailsError}
                  onRetry={onRetryDetails}
                />
              )
            )}
          </div>
        </div>

        {!usage || !hasAnyActivity ? (
          <p className="pb-2 text-sm text-muted-foreground" role="status">
            {!usage
              ? t("settings.usage.unavailable", { defaultValue: "Usage data is unavailable." })
              : t("settings.usage.noActivity", { defaultValue: "No token usage in the last 30 days." })}
          </p>
        ) : (
          <>
            <BlurMorph contentKey={mode} variant="block">
              {mode === "daily" ? (
                <DailyHeatmapStage
                  grid={heatmap}
                  locale={i18n.language}
                  segmentLabels={segmentLabels}
                  hoveredCell={hoveredCell}
                  onHoverCell={setHoveredCell}
                />
              ) : (
                <WeeklyPulseStage
                  buckets={weeklyBuckets}
                  locale={i18n.language}
                  hoveredWeek={hoveredWeek}
                  onHoverWeek={setHoveredWeek}
                />
              )}
            </BlurMorph>

            {!isStudio && (
              <div className="space-y-3 border-t token-glass-divider pt-3.5">
                <div className="flex flex-wrap items-center gap-x-6 gap-y-2 text-xs">
                  <div className="flex items-baseline gap-1.5" title={exact(Math.round(metrics.dailyAverage30d))}>
                    <span className="text-muted-foreground">{t("settings.usage.dailyAverageLabel", { defaultValue: "Daily avg" })}</span>
                    <span className="font-medium tabular-nums text-foreground">{compact(metrics.dailyAverage30d)}</span>
                  </div>
                  <div className="flex items-baseline gap-1.5">
                    <span className="text-muted-foreground">{t("settings.usage.cacheHitRate", { defaultValue: "Cache hit rate" })}</span>
                    <span className="font-medium tabular-nums text-foreground">
                      {metrics.cacheHitRate !== null ? percent(metrics.cacheHitRate) : "-"}
                    </span>
                  </div>
                  <div className="flex items-baseline gap-1.5" title={exact(peakDayTokens)}>
                    <span className="text-muted-foreground">{t("settings.usage.peakDayLabel", { defaultValue: "Peak day" })}</span>
                    <span className="font-medium tabular-nums text-foreground">{compact(peakDayTokens)}</span>
                  </div>
                </div>

                {sources.length > 0 && (
                  <div className="space-y-2">
                    <div className="flex h-[3px] w-full overflow-hidden rounded-full bg-foreground/[0.08]" aria-hidden>
                      {sources.map((item) => (
                        <span
                          key={item.source}
                          className={cn("h-full", USAGE_SOURCE_COLORS[item.source])}
                          style={{ width: `${Math.max(item.share * 100, 0.8)}%` }}
                        />
                      ))}
                    </div>
                    <dl className="flex flex-wrap gap-x-5 gap-y-1.5 text-[11.5px]" aria-label={t("settings.usage.bySource", { defaultValue: "Usage by source" })}>
                      {sources.map((item) => (
                        <div key={item.source} className="flex min-w-0 items-center gap-1.5">
                          <span aria-hidden className={cn("size-1.5 shrink-0 rounded-full", USAGE_SOURCE_COLORS[item.source])} />
                          <dt className="min-w-0 break-words text-muted-foreground">
                            <UsageSourceLabel source={item.source} />
                          </dt>
                          <dd
                            className="shrink-0 tabular-nums text-foreground/85"
                            title={t("settings.usage.tokensCount", {
                              defaultValue: "{{tokens}} tokens",
                              tokens: exact(item.tokens),
                            })}
                          >
                            {formatSharePercent(item.share, percent)}
                          </dd>
                        </div>
                      ))}
                    </dl>
                  </div>
                )}
              </div>
            )}
          </>
        )}
      </div>
      )}
    </div>
  );
}
