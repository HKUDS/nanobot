import { useCallback, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";
import { m } from "motion/react";
import { useTranslation } from "react-i18next";

import { MOTION_SPRINGS } from "@/components/ui/motion-presets";
import { BlurMorph, RollingNumber, useMotionAllowed } from "@/components/ui/motion-primitives";
import { Tooltip, TooltipProvider, TooltipTrigger } from "@/components/ui/tooltip";
import { useLiquidGlass } from "@/lib/liquid-glass";
import { cn } from "@/lib/utils";
import { ActivityTooltip, useTokenDays } from "@/components/settings/TokenUsageDailyComposition";
import { detailsButton, TokenUsageDetails } from "@/components/settings/TokenUsageDetails";
import { TokenUsageCardSkeleton } from "@/components/settings/TokenUsageSkeleton";
import { UsageSources, UsageTabs, useUsageFormat, useUsageWindow } from "@/components/settings/usage-chart";
import {
  buildHeatmapGrid,
  buildWeeklySeries,
  formatMonthShort,
  formatWeekdayShort,
  type HeatmapCell,
  type Usage,
  type WeeklyBucket,
} from "@/components/settings/usage-activity";

function showLatestWeek(viewport: HTMLDivElement | null) {
  if (!viewport) return;
  const isRtl = getComputedStyle(viewport).direction === "rtl";
  viewport.scrollLeft = isRtl ? -viewport.scrollWidth : viewport.scrollWidth;
}

function measureScrollFade(viewport: HTMLDivElement) {
  const maxScroll = Math.max(0, viewport.scrollWidth - viewport.clientWidth);
  if (maxScroll <= 1) return { left: false, right: false };
  const isRtl = getComputedStyle(viewport).direction === "rtl";
  return {
    left: isRtl ? viewport.scrollLeft > -(maxScroll - 1) : viewport.scrollLeft > 1,
    right: isRtl ? viewport.scrollLeft < -1 : viewport.scrollLeft < maxScroll - 1,
  };
}

function MonthAxis({ months, weeks, heatmap = false }: {
  months: Array<{ col: number; date: string }>;
  weeks: number;
  heatmap?: boolean;
}) {
  const { i18n } = useTranslation();
  return (
    <div className={cn("relative mt-2.5 h-4 text-[11px] tabular-nums text-muted-foreground/80", heatmap && "min-w-[440px]")} aria-hidden>
      {months.map(({ col, date }) => (
        <span
          key={date}
          className="absolute top-0 whitespace-nowrap"
          style={col >= weeks - 2 ? { insetInlineEnd: 0 } : { insetInlineStart: `${col / weeks * 100}%` }}
        >
          {formatMonthShort(date, i18n.language)}
        </span>
      ))}
    </div>
  );
}

type StageHover<T> = { hovered: T | null; onHover: (item: T | null) => void };
type Grid = ReturnType<typeof buildHeatmapGrid>;

function DailyHeatmapStage({ grid, hovered, onHover }: StageHover<HeatmapCell> & { grid: Grid }) {
  const { i18n } = useTranslation();
  const { t, title, column } = useTokenDays();
  const [focusedDate, setFocusedDate] = useState<string | null>(null);
  const [fade, setFade] = useState({ left: false, right: false });
  const viewportRef = useRef<HTMLDivElement | null>(null);
  const refs = useRef(new Map<string, HTMLSpanElement>());
  const active = useMemo(() => grid.columns.flatMap((week, col) =>
    week.map((cell, row) => ({ cell, col, row })).filter(({ cell }) => cell.tokens > 0 || (cell.usage?.requests ?? 0) > 0),
  ), [grid]);
  const activeDate = active.some(({ cell }) => cell.date === focusedDate) ? focusedDate : active.at(-1)?.cell.date;
  const weekdayLabels = useMemo(
    () => [0, 1, 2, 3, 4, 5, 6].map((dayIndex) => (
      dayIndex === 0 || dayIndex === 2 || dayIndex === 4
        ? formatWeekdayShort(dayIndex, i18n.language)
        : ""
    )),
    [i18n.language],
  );

  const syncFade = useCallback((viewport: HTMLDivElement | null) => {
    if (!viewport) return;
    const next = measureScrollFade(viewport);
    setFade((current) => (current.left === next.left && current.right === next.right ? current : next));
  }, []);

  const setViewport = useCallback((node: HTMLDivElement | null) => {
    viewportRef.current = node;
    if (!node) return;
    showLatestWeek(node);
    syncFade(node);
  }, [syncFade]);

  useLayoutEffect(() => {
    const node = viewportRef.current;
    if (!node) return;
    syncFade(node);
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => syncFade(node));
    observer.observe(node);
    return () => observer.disconnect();
  }, [grid.weeks, syncFade]);

  function focus(cell: HeatmapCell) {
    setFocusedDate(cell.date);
    onHover(cell);
  }

  function navigate(event: KeyboardEvent<HTMLSpanElement>, cell: HeatmapCell) {
    const index = active.findIndex((item) => item.cell === cell);
    if (index < 0) return;
    const { key } = event;
    const current = active[index];
    const step = key === "ArrowLeft" || key === "ArrowUp" ? -1 : 1;
    let target = active[index + step] ?? current;
    if (key === "Home") target = active[0];
    else if (key === "End") target = active[active.length - 1];
    else if (key === "ArrowLeft" || key === "ArrowRight") {
      // Prefer the same weekday, then the nearest active day in another week.
      const ahead = step > 0 ? active.slice(index + 1) : active.slice(0, index).reverse();
      target = ahead.find((item) => item.row === current.row) ?? ahead.find((item) => item.col !== current.col) ?? target;
    } else if (key !== "ArrowUp" && key !== "ArrowDown") return;
    event.preventDefault();
    focus(target.cell);
    const node = refs.current.get(target.cell.date);
    node?.focus();
    node?.scrollIntoView?.({ block: "nearest", inline: "nearest" });
  }

  function renderCell(cell: HeatmapCell) {
    const { date, future, level, isToday } = cell;
    const props = { "data-level": level, "data-today": isToday ? "true" : undefined };
    const day = future ? null : column(cell, false);
    if (!day) return (
      <span
        key={date}
        {...props}
        aria-hidden="true"
        data-future="true"
        className="token-heatmap-cell aspect-square w-full rounded-[3px]"
      />
    );
    if (!day.interactive) return (
      <Tooltip key={date}>
        <TooltipTrigger asChild>
          <span
            {...props}
            role="img"
            aria-label={day.label}
            onPointerEnter={() => onHover(cell)}
            className="token-heatmap-cell aspect-square w-full rounded-[3px]"
          />
        </TooltipTrigger>
        {day.tooltip}
      </Tooltip>
    );
    return (
      <Tooltip key={date}>
        <TooltipTrigger asChild>
          <span
            {...props}
            ref={(node) => {
              if (node) refs.current.set(date, node);
              else refs.current.delete(date);
            }}
            tabIndex={date === activeDate ? 0 : -1}
            role="img"
            aria-label={day.label}
            data-interactive="true"
            onPointerEnter={() => onHover(cell)}
            onFocus={() => focus(cell)}
            onBlur={() => onHover(null)}
            onKeyDown={(event) => navigate(event, cell)}
            className={cn(
              "token-heatmap-cell relative block aspect-square w-full cursor-pointer rounded-[3px]",
              hovered && hovered.date !== date && "opacity-75",
            )}
          />
        </TooltipTrigger>
        {day.tooltip}
      </Tooltip>
    );
  }

  return (
    <div className="select-none" onPointerLeave={() => onHover(null)}>
      <div className="flex items-stretch gap-2">
        <div
          aria-hidden="true"
          data-testid="token-heatmap-weekdays"
          className="mb-[30px] grid shrink-0 grid-rows-7 items-center gap-[3px] text-[10px] leading-none text-muted-foreground/80 sm:gap-[4px]"
        >
          {weekdayLabels.map((label, row) => (
            <span key={row} className="whitespace-nowrap">{label}</span>
          ))}
        </div>
        <div
          ref={setViewport}
          onScroll={(event) => syncFade(event.currentTarget)}
          data-fade-left={fade.left ? "true" : undefined}
          data-fade-right={fade.right ? "true" : undefined}
          className="token-heatmap-viewport min-w-0 flex-1 overflow-x-auto pb-1 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
        >
          <div
            className="grid min-w-[440px] gap-[3px] sm:gap-[4px]"
            style={{ gridTemplateColumns: `repeat(${grid.weeks}, minmax(0, 1fr))` }}
            role="group"
            aria-label={title}
          >
            <TooltipProvider delayDuration={0} disableHoverableContent>
              {grid.columns.map((week, col) => (
                <div key={col} className="grid grid-rows-7 gap-[3px] sm:gap-[4px]">
                  {week.map(renderCell)}
                </div>
              ))}
            </TooltipProvider>
          </div>
          <MonthAxis months={grid.months} weeks={grid.weeks} heatmap />
        </div>
      </div>
      <div className="mt-2 flex items-center justify-end gap-1.5 text-[10.5px] text-muted-foreground/75" aria-hidden>
        <span>{t("settings.usage.intensityLess", { defaultValue: "Less" })}</span>
        {[0, 1, 2, 3, 4, 5].map((level) => (
          <span key={level} data-level={level} className="token-heatmap-cell inline-block size-2.5 rounded-[2.5px]" />
        ))}
        <span>{t("settings.usage.intensityMore", { defaultValue: "More" })}</span>
      </div>
    </div>
  );
}

function WeeklyPulseStage({ buckets, hovered, onHover }: StageHover<WeeklyBucket> & { buckets: WeeklyBucket[] }) {
  const format = useUsageFormat();
  const { t, exact, compact, percent } = format;
  const motionAllowed = useMotionAllowed();
  const active = buckets.map((bucket) => bucket.totalTokens).filter((tokens) => tokens > 0);
  const peak = Math.max(0, ...active);
  const average = active.reduce((sum, tokens) => sum + tokens, 0) / Math.max(1, active.length);
  const averageTop = peak > 0 ? Math.min(96, Math.max(4, (1 - average / peak) * 100)) : 100;
  const months: Array<{ col: number; date: string }> = [];
  buckets.forEach(({ startDate }, col) => {
    const last = months.at(-1);
    if (!last || (col - last.col >= 3 && last.date.slice(0, 7) !== startDate.slice(0, 7))) {
      months.push({ col, date: startDate });
    }
  });

  function renderWeek(bucket: WeeklyBucket, index: number) {
    const { startDate, endDate, totalTokens, deltaRatio } = bucket;
    const label = t("settings.usage.weeklyBarLabel", {
      defaultValue: "{{start}} – {{end}}: {{tokens}} tokens",
      start: startDate, end: endDate, tokens: exact(totalTokens),
    });
    if (totalTokens === 0) return (
      <span key={startDate} role="img" aria-label={label} className="flex h-full items-end">
        <span className="h-[3px] w-full rounded-full bg-foreground/[0.06]" />
      </span>
    );
    const selected = hovered?.startDate === startDate;
    const height = totalTokens > 0 ? Math.max(6, totalTokens / peak * 100) : 0;
    return (
      <Tooltip key={startDate}>
        <TooltipTrigger asChild>
          <span
            tabIndex={0}
            role="img"
            aria-label={label}
            onPointerEnter={() => onHover(bucket)}
            onFocus={() => onHover(bucket)}
            onBlur={() => onHover(null)}
            className={cn(
              "flex h-full cursor-pointer items-end rounded-sm transition-opacity duration-150 focus-visible:outline focus-visible:outline-2 focus-visible:outline-ring",
              hovered && !selected && "opacity-40",
            )}
          >
            <m.span
              initial={motionAllowed ? { scaleY: 0, opacity: 0.4 } : false}
              animate={motionAllowed ? { scaleY: 1, opacity: 1 } : undefined}
              transition={{ ...MOTION_SPRINGS.gentle, delay: Math.min(index * 0.012, 0.25) }}
              data-hovered={selected || undefined}
              className="token-weekly-bar block w-full origin-bottom rounded-t-[4px] transition-[filter] duration-150"
              style={{ height: `${height}%` }}
            />
          </span>
        </TooltipTrigger>
        <ActivityTooltip period={bucket} format={format}>
          {deltaRatio !== null && (
            <div className="flex justify-between gap-6">
              <dt className="text-muted-foreground">{t("settings.usage.weekOverWeek", { defaultValue: "vs prior week" })}</dt>
              <dd className="tabular-nums">{deltaRatio >= 0 ? `+${percent(deltaRatio)}` : percent(deltaRatio)}</dd>
            </div>
          )}
          <div className="flex justify-between gap-6">
            <dt className="text-muted-foreground">{t("settings.usage.activeDaysLabel", { defaultValue: "Active days" })}</dt>
            <dd className="tabular-nums">{bucket.activeDays}/7</dd>
          </div>
        </ActivityTooltip>
      </Tooltip>
    );
  }

  return (
    <div className="select-none" onPointerLeave={() => onHover(null)}>
      <div className="relative h-[126px] pt-5">
        {peak > 0 && (
          <span aria-hidden className="pointer-events-none absolute left-0 top-0 text-[10px] tabular-nums text-muted-foreground/80">
            {t("settings.usage.tokensCount", { defaultValue: "{{tokens}} tokens", tokens: compact(peak) })}
          </span>
        )}
        {peak > 0 && average > 0 && (
          <>
            <span aria-hidden className="pointer-events-none absolute right-0 top-0 text-[10px] tabular-nums text-muted-foreground/80">
              {t("settings.usage.avgShort", { defaultValue: "Avg {{value}}", value: compact(average) })}
            </span>
            <div
              aria-hidden
              className="pointer-events-none absolute inset-x-0 border-t border-dashed border-foreground/20"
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
            {buckets.map(renderWeek)}
          </TooltipProvider>
        </div>
      </div>
      <MonthAxis months={months} weeks={buckets.length} />
    </div>
  );
}

export function TokenUsageCard(props: {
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
  const { usage, timeZone, loading, onOpenUsagePage } = props;
  const { t, exact, compact, percent, date } = useUsageFormat();
  const cardRef = useRef<HTMLDivElement>(null);
  useLiquidGlass(cardRef, { rim: "diagonal" });
  const [mode, setMode] = useState<"daily" | "weekly">("daily");
  const [cell, setCell] = useState<HeatmapCell | null>(null);
  const [week, setWeek] = useState<WeeklyBucket | null>(null);
  const { today, days, metrics } = useUsageWindow(usage, timeZone);
  const grid = useMemo(() => buildHeatmapGrid(usage, today, 32), [usage, today]);
  const buckets = useMemo(() => buildWeeklySeries(usage, today, 20), [usage, today]);
  const studio = props.variant === "studio";
  const hasActivity = grid.windowTotal > 0 || metrics.total30d > 0;
  const title = t("settings.usage.shortTitle", { defaultValue: "Token usage" });
  const daily = mode === "daily";
  const chartRangeLabel = t("settings.usage.lastWeeks", {
    defaultValue: "Last {{count}} weeks",
    count: daily ? grid.weeks : buckets.length,
  });
  const latestWeek = buckets.at(-1);
  const activeStageTokens = daily ? (cell?.tokens ?? grid.windowTotal) : (week ?? latestWeek)?.totalTokens ?? 0;
  const activeStageLabel = daily
    ? (cell ? date(cell.date) : null)
    : (week ? `${date(week.startDate)} – ${date(week.endDate)}` : t("settings.usage.thisWeek", { defaultValue: "This week" }));
  const stageReadoutKey = daily ? (cell ? `day-${cell.date}` : "window-daily") : (week ? `week-${week.startDate}` : "window-weekly");
  const peak = Math.max(metrics.peakDay, grid.peakTokens);
  const stats = [
    { label: t("settings.usage.dailyAverageLabel", { defaultValue: "Daily avg" }), value: compact(metrics.dailyAverage30d), title: exact(Math.round(metrics.dailyAverage30d)) },
    { label: t("settings.usage.cacheHitRate", { defaultValue: "Cache hit rate" }), value: metrics.cacheHitRate === null ? "-" : percent(metrics.cacheHitRate) },
    { label: t("settings.usage.peakDayLabel", { defaultValue: "Peak day" }), value: compact(peak), title: exact(peak) },
  ];
  const skeleton = !usage && (loading || props.unavailablePlaceholder);
  return (
    <div
      ref={cardRef}
      data-testid="token-usage-card"
      className={cn("token-glass-surface min-w-0 select-none", studio ? "p-5 sm:p-6" : "p-6")}
    >
      {skeleton ? <TokenUsageCardSkeleton title={title} animated={Boolean(loading)} studio={studio} /> : (
        <div className="space-y-5">
          <div className={cn("flex justify-between gap-3", studio ? "items-center" : "items-start", hasActivity && "flex-wrap")}>
            <div className="min-w-0">
              <h3 className="flex flex-wrap items-baseline gap-2 text-sm font-medium leading-5 text-foreground">
                {title}
                {usage && (
                  <span className="inline-flex items-baseline gap-2 text-[11px] font-normal leading-none tabular-nums text-muted-foreground">
                    <span>{studio ? chartRangeLabel : t("settings.usage.last30Days", { defaultValue: "Last 30 days" })}</span>
                    {studio && hasActivity && (
                      <BlurMorph contentKey={stageReadoutKey} inline>
                        <span className="inline-flex items-baseline gap-1.5">
                          {activeStageLabel && <span>{activeStageLabel}</span>}
                          <span className="font-medium text-foreground/85" title={exact(activeStageTokens)}>
                            {t("settings.usage.tokensCount", { defaultValue: "{{tokens}} tokens", tokens: compact(activeStageTokens) })}
                          </span>
                        </span>
                      </BlurMorph>
                    )}
                  </span>
                )}
              </h3>
              {!studio && (
                <p
                  className="mt-2 text-3xl font-semibold tracking-tight tabular-nums text-foreground"
                  aria-label={usage ? t("settings.usage.total30dAria", {
                    defaultValue: "{{tokens}} tokens in the last 30 days",
                    tokens: exact(metrics.total30d),
                  }) : undefined}
                >
                  <RollingNumber value={usage ? compact(metrics.total30d) : "-"} numericValue={usage ? metrics.total30d : undefined} />
                </p>
              )}
            </div>
            <div className="flex flex-wrap items-center gap-2">
              {usage && hasActivity && (
                <UsageTabs
                  value={mode}
                  ariaLabel={t("settings.usage.modeSwitcher", { defaultValue: "Token activity view" })}
                  options={[
                    { value: "daily", label: t("settings.usage.modes.daily", { defaultValue: "Daily" }) },
                    { value: "weekly", label: t("settings.usage.modes.weekly", { defaultValue: "Weekly" }) },
                  ]}
                  onChange={(next) => {
                    setMode(next);
                    setCell(null);
                    setWeek(null);
                  }}
                />
              )}
              {usage && !studio && (onOpenUsagePage ? detailsButton(t, onOpenUsagePage) : (
                <TokenUsageDetails
                  usage={usage}
                  timeZone={timeZone}
                  days={days}
                  onOpenChange={props.onDetailsOpenChange}
                  loading={props.detailsLoading}
                  error={props.detailsError}
                  onRetry={props.onRetryDetails}
                />
              ))}
            </div>
          </div>
          {!usage || !hasActivity ? (
            <p className="pb-2 text-sm text-muted-foreground" role="status">
              {!usage
                ? t("settings.usage.unavailable", { defaultValue: "Usage data is unavailable." })
                : t("settings.usage.noActivity", { defaultValue: "No token usage in the last 30 days." })}
            </p>
          ) : (
            <>
              <div className="space-y-2.5">
                {!studio && (
                  <div className="flex min-h-4 flex-wrap items-baseline justify-between gap-2 text-[11px] tabular-nums text-muted-foreground">
                    <span>{chartRangeLabel}</span>
                    <BlurMorph contentKey={stageReadoutKey} inline>
                      <span className="inline-flex items-baseline gap-1.5" data-testid="token-usage-stage-readout">
                        {activeStageLabel && <span>{activeStageLabel}</span>}
                        <span className="font-medium text-foreground/85" title={exact(activeStageTokens)}>
                          {t("settings.usage.tokensCount", { defaultValue: "{{tokens}} tokens", tokens: compact(activeStageTokens) })}
                        </span>
                      </span>
                    </BlurMorph>
                  </div>
                )}
                <BlurMorph contentKey={mode} variant="block">
                  {daily
                    ? <DailyHeatmapStage grid={grid} hovered={cell} onHover={setCell} />
                    : <WeeklyPulseStage buckets={buckets} hovered={week} onHover={setWeek} />}
                </BlurMorph>
              </div>
              {!studio && (
                <div className="space-y-3 border-t token-glass-divider pt-3.5">
                  <div className="flex flex-wrap items-center gap-x-6 gap-y-2 text-xs">
                    {stats.map((stat) => (
                      <div key={stat.label} className="flex items-baseline gap-1.5" title={stat.title}>
                        <span className="text-muted-foreground">{stat.label}</span>
                        <span className="font-medium tabular-nums text-foreground">{stat.value}</span>
                      </div>
                    ))}
                  </div>
                  <UsageSources days={days} compact />
                </div>
              )}
            </>
          )}
        </div>
      )}
    </div>
  );
}
