import { useId, useMemo, useRef, useState, type KeyboardEvent } from "react";
import { LayoutGroup, motion } from "motion/react";
import { useTranslation } from "react-i18next";
import { ChevronRight } from "@/icons";

import { MOTION_SPRINGS } from "@/components/ui/motion-presets";
import { BlurMorph, RollingNumber, SegmentedHighlight, useMotionAllowed } from "@/components/ui/motion-primitives";
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@/components/ui/tooltip";
import { useLiquidGlass } from "@/lib/liquid-glass";
import type { SettingsPayload } from "@/lib/types";
import { usageFormats } from "@/lib/usage-number";
import { cn } from "@/lib/utils";
import { TokenUsageDetails } from "@/components/settings/TokenUsageDetails";
import { SettingsHint } from "@/components/settings/shared/SettingsHint";
import {
  buildCumulativeSeries,
  buildDailyWindow,
  buildHeatmapGrid,
  buildWeeklySeries,
  formatMonthShort,
  summarizeSources,
  todayInTimeZone,
  tokenSegments,
  type CumulativePoint,
  type HeatmapCell,
  type KnownSourceKey,
  type WeeklyBucket,
} from "@/components/settings/usage-activity";

type Usage = NonNullable<SettingsPayload["usage"]>;
export type UsageActivityMode = "daily" | "weekly" | "cumulative";

const SOURCE_DOT_CLASSES: Record<KnownSourceKey, string> = {
  user: "bg-foreground/45",
  dream: "bg-orange-400/85 dark:bg-orange-300/85",
  cron: "bg-[var(--usage-series-second)]/85",
  api: "bg-foreground/30",
  system: "bg-foreground/22",
  other: "bg-foreground/15",
};

function ModeSwitcher({
  mode,
  onChange,
}: {
  mode: UsageActivityMode;
  onChange: (next: UsageActivityMode) => void;
}) {
  const { t } = useTranslation();
  const groupId = useId();
  const capsuleRef = useRef<HTMLDivElement>(null);
  const buttonRefs = useRef<Array<HTMLButtonElement | null>>([]);
  useLiquidGlass(capsuleRef, { rim: "along", refract: true });

  const options: Array<{ value: UsageActivityMode; label: string }> = [
    { value: "daily", label: t("settings.usage.modes.daily", { defaultValue: "Daily" }) },
    { value: "weekly", label: t("settings.usage.modes.weekly", { defaultValue: "Weekly" }) },
    { value: "cumulative", label: t("settings.usage.modes.cumulative", { defaultValue: "Cumulative" }) },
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
        aria-label={t("settings.usage.modeSwitcher", { defaultValue: "Token activity view" })}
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
                  layoutId={`token-mode-pill-${groupId}`}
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

  return (
    <div
      className="select-none"
      onPointerLeave={() => onHoverCell(null)}
    >
      <div className="token-heatmap-viewport overflow-x-auto pb-1 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
        <div
          className="grid min-w-[440px] gap-[3px] sm:gap-[4px]"
          style={{ gridTemplateColumns: `repeat(${grid.weeks}, minmax(0, 1fr))` }}
          role="group"
          aria-label={t("settings.usage.dailyTrend", { defaultValue: "Daily token usage" })}
        >
          <TooltipProvider delayDuration={0} disableHoverableContent>
            {grid.columns.map((column, colIndex) => (
              <div key={colIndex} className="grid grid-rows-7 gap-[3px] sm:gap-[4px]">
                {column.map((cell) => {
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
                  const fullLabel = interactive
                    ? `${baseLabel}; ${segments.map((value, index) => `${segmentLabels[index]}: ${exact(value)}`).join(", ")}`
                    : baseLabel;
                  const isHovered = hoveredCell?.date === cell.date;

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

                  return (
                    <Tooltip key={cell.date}>
                      <TooltipTrigger asChild>
                        <span
                          tabIndex={0}
                          role="img"
                          aria-label={fullLabel}
                          data-level={cell.level}
                          data-today={cell.isToday ? "true" : undefined}
                          data-interactive="true"
                          onPointerEnter={() => onHoverCell(cell)}
                          onFocus={() => onHoverCell(cell)}
                          onBlur={() => onHoverCell(null)}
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

        {/* Month axis aligned directly beneath the heatmap columns */}
        <div className="relative mt-2.5 h-4 min-w-[440px] text-[11px] tabular-nums text-muted-foreground/80" aria-hidden>
          {grid.months.map((anchor) => (
            <span
              key={`${anchor.col}-${anchor.date}`}
              className="absolute top-0 whitespace-nowrap"
              style={{ left: `${(anchor.col / grid.weeks) * 100}%` }}
            >
              {formatMonthShort(anchor.date, locale)}
            </span>
          ))}
        </div>
      </div>

      {/* Subtle luminance legend */}
      <div className="mt-2 flex items-center justify-end gap-1.5 text-[10.5px] text-muted-foreground/75" aria-hidden>
        <span>{t("settings.usage.intensityLess", { defaultValue: "Less" })}</span>
        {([0, 1, 2, 3, 4, 5] as const).map((level) => (
          <span
            key={level}
            data-level={level}
            className="token-heatmap-cell inline-block size-2.5 rounded-[2.5px]"
          />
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
      if (month !== last) {
        if (!anchors.length || index - anchors[anchors.length - 1].index >= 3) {
          anchors.push({ index, date: bucket.startDate });
          last = month;
        }
      }
    });
    return anchors;
  }, [buckets]);

  return (
    <div className="select-none" onPointerLeave={() => onHoverWeek(null)}>
      <div className="relative h-[126px] pt-5">
        {peak > 0 && average > 0 && (
          <>
            <span
              aria-hidden
              className="pointer-events-none absolute right-0 top-0 text-[10px] tabular-nums text-muted-foreground/80"
            >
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
          className="token-heatmap-viewport relative grid h-full items-end gap-1.5"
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
              const label = `${bucket.startDate} – ${bucket.endDate}: ${exact(bucket.totalTokens)} tokens`;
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
                        className={cn(
                          "token-weekly-bar block w-full origin-bottom rounded-t-[4px] transition-shadow duration-150",
                          isHovered && "shadow-[0_0_12px_hsl(var(--foreground)/0.28)] brightness-110",
                        )}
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
        {monthAnchors.map((anchor) => (
          <span
            key={anchor.date}
            className="absolute top-0 whitespace-nowrap"
            style={{ left: `${(anchor.index / Math.max(1, buckets.length)) * 100}%` }}
          >
            {formatMonthShort(anchor.date, locale)}
          </span>
        ))}
      </div>
    </div>
  );
}

function CumulativeCurveStage({
  points,
  locale,
  hoveredIndex,
  onHoverIndex,
}: {
  points: CumulativePoint[];
  locale: string;
  hoveredIndex: number | null;
  onHoverIndex: (index: number | null) => void;
}) {
  const { t } = useTranslation();
  const gradientId = useId();
  const svgRef = useRef<SVGSVGElement>(null);
  const { compact } = usageFormats(locale);

  const width = 600;
  const height = 116;
  const padTop = 10;
  const padBottom = 6;
  const maxVal = points[points.length - 1]?.cumulativeTokens ?? 0;

  const { linePath, areaPath, coords } = useMemo(() => {
    if (!points.length || maxVal <= 0) {
      return { linePath: "", areaPath: "", coords: [] as Array<{ x: number; y: number }> };
    }
    const usableH = height - padTop - padBottom;
    const pts = points.map((point, index) => {
      const x = points.length === 1 ? width : (index / (points.length - 1)) * width;
      const y = padTop + usableH * (1 - point.cumulativeTokens / maxVal);
      return { x, y };
    });
    const line = pts
      .map((pt, index) => `${index === 0 ? "M" : "L"}${pt.x.toFixed(1)},${pt.y.toFixed(1)}`)
      .join(" ");
    const area = `${line} L${width},${height} L0,${height} Z`;
    return { linePath: line, areaPath: area, coords: pts };
  }, [maxVal, points]);

  const monthAnchors = useMemo(() => {
    const anchors: Array<{ index: number; date: string }> = [];
    let last = "";
    points.forEach((pt, index) => {
      if (pt.date.endsWith("-01")) {
        const month = pt.date.slice(0, 7);
        if (month !== last) {
          anchors.push({ index, date: pt.date });
          last = month;
        }
      }
    });
    if (anchors.length > 8) {
      return anchors.filter((_, index) => index % 2 === 0);
    }
    return anchors;
  }, [points]);

  const activeIndex = hoveredIndex ?? (points.length ? points.length - 1 : null);
  const activeCoord = activeIndex !== null ? coords[activeIndex] : null;

  const handlePointerMove = (clientX: number) => {
    const rect = svgRef.current?.getBoundingClientRect();
    if (!rect || rect.width <= 0 || !points.length) return;
    const ratio = Math.min(1, Math.max(0, (clientX - rect.left) / rect.width));
    onHoverIndex(Math.round(ratio * (points.length - 1)));
  };

  return (
    <div
      className="select-none"
      onPointerLeave={() => onHoverIndex(null)}
    >
      <div className="relative h-[126px] pt-2">
        {maxVal > 0 && (
          <div className="pointer-events-none absolute right-0 top-1 flex flex-col items-end gap-9 text-[10px] tabular-nums text-muted-foreground/75" aria-hidden>
            <span>{compact(maxVal)}</span>
            <span>{compact(maxVal / 2)}</span>
          </div>
        )}
        <svg
          ref={svgRef}
          viewBox={`0 0 ${width} ${height}`}
          preserveAspectRatio="none"
          role="img"
          tabIndex={0}
          aria-label={t("settings.usage.cumulativeTrend", { defaultValue: "Cumulative token growth" })}
          onPointerMove={(event) => handlePointerMove(event.clientX)}
          onKeyDown={(event) => {
            if (!points.length) return;
            const current = hoveredIndex ?? points.length - 1;
            const step = Math.max(1, Math.round(points.length / 24));
            if (event.key === "ArrowLeft") {
              event.preventDefault();
              onHoverIndex(Math.max(0, current - step));
            } else if (event.key === "ArrowRight") {
              event.preventDefault();
              onHoverIndex(Math.min(points.length - 1, current + step));
            }
          }}
          onBlur={() => onHoverIndex(null)}
          className="h-full w-full cursor-crosshair overflow-visible focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        >
          <defs>
            <linearGradient id={gradientId} x1="0" y1="0" x2="0" y2="1">
              <stop offset="0%" style={{ stopColor: "var(--token-curve-fill-top)" }} />
              <stop offset="100%" style={{ stopColor: "var(--token-curve-fill-bottom)" }} />
            </linearGradient>
          </defs>
          <line x1="0" y1={padTop} x2={width} y2={padTop} stroke="currentColor" strokeOpacity="0.08" strokeDasharray="3 4" />
          <line x1="0" y1={height / 2} x2={width} y2={height / 2} stroke="currentColor" strokeOpacity="0.08" strokeDasharray="3 4" />
          <line x1="0" y1={height} x2={width} y2={height} stroke="currentColor" strokeOpacity="0.1" />
          {areaPath && <path d={areaPath} fill={`url(#${gradientId})`} />}
          {linePath && (
            <path
              d={linePath}
              fill="none"
              strokeWidth="2"
              strokeLinecap="round"
              strokeLinejoin="round"
              vectorEffect="non-scaling-stroke"
              className="token-curve-path"
            />
          )}
          {hoveredIndex !== null && activeCoord && (
            <>
              <line
                x1={activeCoord.x}
                y1={padTop}
                x2={activeCoord.x}
                y2={height}
                stroke="currentColor"
                strokeOpacity="0.28"
                strokeWidth="1"
                vectorEffect="non-scaling-stroke"
              />
              <circle
                cx={activeCoord.x}
                cy={activeCoord.y}
                r="4"
                fill="currentColor"
                className="text-foreground"
              />
            </>
          )}
        </svg>
      </div>

      <div className="relative mt-2.5 h-4 text-[11px] tabular-nums text-muted-foreground/80" aria-hidden>
        {monthAnchors.map((anchor) => (
          <span
            key={anchor.date}
            className="absolute top-0 whitespace-nowrap"
            style={{ left: `${(anchor.index / Math.max(1, points.length - 1)) * 100}%` }}
          >
            {formatMonthShort(anchor.date, locale)}
          </span>
        ))}
      </div>
    </div>
  );
}

export function TokenUsageCard({
  usage,
  timeZone,
  onDetailsOpenChange,
  onOpenUsagePage,
  detailsLoading,
  variant = "overview",
}: {
  usage?: Usage;
  timeZone?: string;
  detailsLoading?: boolean;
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
  const [hoveredCumulativeIndex, setHoveredCumulativeIndex] = useState<number | null>(null);

  const today = todayInTimeZone(timeZone);
  const isStudio = variant === "studio";
  const heatmapWeeks = isStudio ? 52 : 32;
  const weeklyCount = isStudio ? 32 : 20;
  const cumulativeDays = isStudio ? 365 : 224;

  const days30 = useMemo(() => buildDailyWindow(usage, today, 30), [usage, today]);
  const heatmap = useMemo(() => buildHeatmapGrid(usage, today, heatmapWeeks), [usage, today, heatmapWeeks]);
  const weeklyBuckets = useMemo(() => buildWeeklySeries(usage, today, weeklyCount), [usage, today, weeklyCount]);
  const cumulativePoints = useMemo(() => buildCumulativeSeries(usage, today, cumulativeDays), [usage, today, cumulativeDays]);
  const sources = useMemo(() => summarizeSources(days30), [days30]);

  const total30d = days30.reduce((sum, day) => sum + (day.usage?.total_tokens ?? 0), 0);
  const hasAnyActivity = heatmap.windowTotal > 0 || total30d > 0;

  const { exact, compact, percent, date: formatDate } = usageFormats(i18n.language);

  const segmentLabels = [
    t("settings.usage.cachedInput", { defaultValue: "Cached input" }),
    t("settings.usage.cacheWrite", { defaultValue: "Cache write" }),
    t("settings.usage.cacheMiss", { defaultValue: "Cache miss" }),
    t("settings.usage.cacheUnknown", { defaultValue: "Cache status unknown" }),
    t("settings.usage.outputTokens", { defaultValue: "Output" }),
    t("settings.usage.otherTokens", { defaultValue: "Other tokens" }),
  ];

  const sourceLabels: Record<KnownSourceKey, string> = {
    user: t("settings.usage.sources.user", { defaultValue: "Chat" }),
    api: t("settings.usage.sources.api", { defaultValue: "API" }),
    cron: t("settings.usage.sources.cron", { defaultValue: "Automations" }),
    dream: t("settings.usage.sources.dream", { defaultValue: "Memory" }),
    system: t("settings.usage.sources.system", { defaultValue: "Auxiliary calls" }),
    other: t("settings.usage.unclassified", { defaultValue: "Unclassified" }),
  };

  // Compute cache hit rate over 30d from the daily slots when summary isn't prefilled.
  const cacheObserved30 = days30.reduce((sum, d) => sum + (d.usage?.cache_read_observed_input_tokens ?? 0), 0);
  const cacheRead30 = days30.reduce((sum, d) => sum + (d.usage?.cache_read_tokens ?? 0), 0);
  const cacheHitRate = usage?.cache_read_rate_30d ?? (cacheObserved30 > 0 ? cacheRead30 / cacheObserved30 : null);
  const currentStreak = usage?.current_streak_days ?? 0;
  const longestStreak = usage?.longest_streak_days ?? 0;
  const peakDayTokens = Math.max(usage?.peak_day_tokens ?? 0, heatmap.peakTokens);

  // Resolve dynamic hero readout + caption for active mode & hover state.
  let activeValue = total30d;
  let captionKey = `mode-${mode}`;
  let captionText = t("settings.usage.last30Days", { defaultValue: "Last 30 days" });

  if (mode === "daily") {
    if (hoveredCell) {
      activeValue = hoveredCell.tokens;
      captionKey = `day-${hoveredCell.date}`;
      captionText = formatDate(hoveredCell.date);
    } else if (isStudio) {
      activeValue = heatmap.windowTotal;
      captionKey = "studio-year";
      captionText = t("settings.usage.lastYear", { defaultValue: "Past 12 months" });
    }
  } else if (mode === "weekly") {
    if (hoveredWeek) {
      activeValue = hoveredWeek.totalTokens;
      captionKey = `week-${hoveredWeek.startDate}`;
      captionText = `${formatDate(hoveredWeek.startDate)} – ${formatDate(hoveredWeek.endDate)}`;
    } else {
      const latestWeek = weeklyBuckets[weeklyBuckets.length - 1];
      activeValue = latestWeek?.totalTokens ?? 0;
      captionKey = "this-week";
      captionText = t("settings.usage.thisWeek", { defaultValue: "This week" });
    }
  } else if (mode === "cumulative") {
    const hoveredPt = hoveredCumulativeIndex !== null ? cumulativePoints[hoveredCumulativeIndex] : null;
    if (hoveredPt) {
      activeValue = hoveredPt.cumulativeTokens;
      captionKey = `cum-${hoveredPt.date}`;
      captionText = t("settings.usage.cumulativeThrough", {
        defaultValue: "Through {{date}}",
        date: formatDate(hoveredPt.date),
      });
    } else {
      activeValue = cumulativePoints[cumulativePoints.length - 1]?.cumulativeTokens ?? 0;
      captionKey = `cum-total-${cumulativeDays}`;
      captionText = isStudio
        ? t("settings.usage.cumulativeYear", { defaultValue: "12-month cumulative" })
        : t("settings.usage.cumulativeWindow", { defaultValue: "Cumulative" });
    }
  }

  const handleModeChange = (next: UsageActivityMode) => {
    setMode(next);
    setHoveredCell(null);
    setHoveredWeek(null);
    setHoveredCumulativeIndex(null);
  };

  return (
    <div
      ref={cardRef}
      data-testid="token-usage-card"
      className="token-glass-card min-w-0 select-none p-5 sm:p-6"
    >
      <div className="space-y-5">
        {/* Header: Title + Hero metric on left, Liquid Glass mode capsule & Details trigger on right */}
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="min-w-0">
            <div className="flex flex-wrap items-baseline gap-2">
              <h3 className="text-[14.5px] font-medium tracking-[-0.01em] text-foreground">
                {t("settings.usage.shortTitle", { defaultValue: "Token usage" })}
              </h3>
              {usage && (
                <BlurMorph contentKey={captionKey} inline>
                  <span className="text-[11.5px] font-normal leading-none text-muted-foreground">
                    {captionText}
                  </span>
                </BlurMorph>
              )}
            </div>
            <p
              className="mt-1.5 text-[28px] font-semibold leading-none tracking-tight tabular-nums text-foreground sm:text-[32px]"
              aria-label={usage ? `${exact(total30d)} tokens in the last 30 days` : undefined}
            >
              <RollingNumber value={usage ? compact(activeValue) : "-"} numericValue={usage ? activeValue : undefined} />
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            {usage && hasAnyActivity && <ModeSwitcher mode={mode} onChange={handleModeChange} />}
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
                />
              )
            )}
          </div>
        </div>

        {/* Visualization stage */}
        {!usage || !hasAnyActivity ? (
          <p className="py-4 text-sm text-muted-foreground" role="status">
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
              ) : mode === "weekly" ? (
                <WeeklyPulseStage
                  buckets={weeklyBuckets}
                  locale={i18n.language}
                  hoveredWeek={hoveredWeek}
                  onHoverWeek={setHoveredWeek}
                />
              ) : (
                <CumulativeCurveStage
                  points={cumulativePoints}
                  locale={i18n.language}
                  hoveredIndex={hoveredCumulativeIndex}
                  onHoverIndex={setHoveredCumulativeIndex}
                />
              )}
            </BlurMorph>

            {/* Compact telemetry footer strip */}
            {!isStudio && (
              <div className="space-y-3 border-t token-glass-divider pt-3.5">
                <div className="flex flex-wrap items-center gap-x-6 gap-y-2 text-xs">
                  <div className="flex items-baseline gap-1.5" title={longestStreak > 0 ? t("settings.usage.longestStreakHint", { defaultValue: "Longest streak: {{days}} days", days: longestStreak }) : undefined}>
                    <span className="text-muted-foreground">{t("settings.usage.streakLabel", { defaultValue: "Streak" })}</span>
                    <span className="font-medium tabular-nums text-foreground">
                      {t("settings.usage.daysCount", { defaultValue: "{{count}}d", count: currentStreak })}
                    </span>
                  </div>
                  <div className="flex items-baseline gap-1.5">
                    <span className="text-muted-foreground">{t("settings.usage.cacheHitRate", { defaultValue: "Cache hit rate" })}</span>
                    <span className="font-medium tabular-nums text-foreground">
                      {cacheHitRate !== null ? percent(cacheHitRate) : "-"}
                    </span>
                  </div>
                  <div className="flex items-baseline gap-1.5" title={exact(peakDayTokens)}>
                    <span className="text-muted-foreground">{t("settings.usage.peakDayLabel", { defaultValue: "Peak day" })}</span>
                    <span className="font-medium tabular-nums text-foreground">
                      {compact(peakDayTokens)}
                    </span>
                  </div>
                </div>

                {sources.length > 0 && (
                  <div className="space-y-2">
                    <div className="flex h-[3px] w-full overflow-hidden rounded-full bg-foreground/[0.08]" aria-hidden>
                      {sources.map((item) => (
                        <span
                          key={item.source}
                          className={cn("h-full", SOURCE_DOT_CLASSES[item.source])}
                          style={{ width: `${Math.max(item.share * 100, 0.8)}%` }}
                        />
                      ))}
                    </div>
                    <dl className="flex flex-wrap gap-x-5 gap-y-1.5 text-[11.5px]" aria-label={t("settings.usage.bySource", { defaultValue: "Usage by source" })}>
                      {sources.map((item) => (
                        <div key={item.source} className="flex min-w-0 items-center gap-1.5">
                          <span aria-hidden className={cn("size-1.5 shrink-0 rounded-full", SOURCE_DOT_CLASSES[item.source])} />
                          <dt className="min-w-0 break-words text-muted-foreground">
                            {item.source === "system" ? (
                              <SettingsHint
                                description={t("settings.usage.systemHelp", {
                                  defaultValue: "Auxiliary calls include chat title generation, other internal tasks, and calls without a recorded source.",
                                })}
                              >
                                {sourceLabels[item.source]}
                              </SettingsHint>
                            ) : sourceLabels[item.source]}
                          </dt>
                          <dd className="shrink-0 tabular-nums text-foreground/85" title={`${exact(item.tokens)} tokens`}>
                            {item.share < 0.001 ? `<${percent(0.001)}` : percent(item.share)}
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
    </div>
  );
}
