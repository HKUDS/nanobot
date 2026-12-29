import { useMemo, useRef, useState, type KeyboardEvent } from "react";
import { m } from "motion/react";
import { useTranslation } from "react-i18next";
import { MOTION_SPRINGS } from "@/components/ui/motion-presets";
import { BlurMorph, RollingNumber, useMotionAllowed } from "@/components/ui/motion-primitives";
import { Tooltip, TooltipProvider, TooltipTrigger } from "@/components/ui/tooltip";
import { useLiquidGlass } from "@/lib/liquid-glass";
import { cn } from "@/lib/utils";
import { ActivityTooltip, useTokenDays } from "@/components/settings/TokenUsageDailyComposition";
import { TokenUsageCardSkeleton } from "@/components/settings/TokenUsageSkeleton";
import { UsageSources, UsageTabs, useUsageFormat, useUsageWindow } from "@/components/settings/usage-chart";
import { buildHeatmapGrid, buildWeeklySeries, formatMonthShort, type HeatmapCell, type Usage, type WeeklyBucket, type DailySlot } from "@/components/settings/usage-activity";
import { ChevronRight } from "@/icons";
import type { TFunction } from "i18next";
import { Dialog, DialogCloseButton, DialogContent, DialogLayoutContext, DialogTitle, DialogTrigger } from "@/components/ui/dialog";
import { TokenUsageStudio } from "@/components/settings/TokenUsageStudio";
const ut = (t: TFunction) => (key: string, defaultValue: string, values?: Record<string, unknown>) =>
  t(`settings.usage.${key}`, { defaultValue, ...values });
function detailsButton(t: TFunction, onClick?: () => void) {
  return <button type="button" onClick={onClick}
    className="group/details settings-hover flex shrink-0 items-center gap-0.5 rounded-full py-1 pe-2 ps-2.5 text-xs text-muted-foreground transition-colors hover:text-foreground focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring">
    {ut(t)("viewDetails", "View details")}
    <ChevronRight className="size-3.5 transition-transform duration-150 group-hover/details:translate-x-0.5 motion-reduce:transition-none" aria-hidden />
  </button>;
}
function TokenUsageDetails({ onOpenChange, ...studio }: {
  usage: Usage; timeZone?: string; days: DailySlot[]; onOpenChange?: (open: boolean) => void;
  loading?: boolean; error?: boolean; onRetry?: () => void;
}) {
  const { t } = useTranslation();
  const tx = ut(t);
  return <DialogLayoutContext.Provider value={null}>
    <Dialog onOpenChange={onOpenChange}>
      <DialogTrigger asChild>{detailsButton(t)}</DialogTrigger>
      <DialogContent showCloseButton={false} aria-describedby={undefined}
        className="max-h-[min(86vh,900px)] w-[min(1060px,calc(100vw-32px))] max-w-none select-none gap-5 overflow-y-auto p-5 sm:p-7">
        <div className="flex items-center justify-between gap-4">
          <div className="flex min-w-0 flex-wrap items-baseline gap-x-3 gap-y-1">
            <DialogTitle className="text-sm font-medium">{tx("shortTitle", "Token usage")}</DialogTitle>
            <span className="text-[11px] text-muted-foreground">{tx("last30Days", "Last 30 days")}</span>
          </div>
          <DialogCloseButton className="-my-1.5 -me-2" />
        </div>
        <TokenUsageStudio {...studio} />
      </DialogContent>
    </Dialog>
  </DialogLayoutContext.Provider>;
}
function showLatestWeek(viewport: HTMLDivElement | null) {
  if (!viewport) return;
  viewport.scrollLeft = getComputedStyle(viewport).direction === "rtl" ? -viewport.scrollWidth : viewport.scrollWidth;
}
function MonthAxis({ months, weeks, heatmap = false }: {
  months: Array<{ col: number; date: string }>; weeks: number; heatmap?: boolean;
}) {
  const { i18n } = useTranslation();
  return <div className={cn("relative mt-2.5 h-4 text-[11px] tabular-nums text-muted-foreground/80", heatmap && "min-w-[440px]")} aria-hidden>
    {months.map(({ col, date }) => <span key={date} className="absolute top-0 whitespace-nowrap"
        style={col >= weeks - 2 ? { insetInlineEnd: 0 } : { insetInlineStart: `${col / weeks * 100}%` }}>
        {formatMonthShort(date, i18n.language)}
      </span>)}
  </div>;
}
type StageHover<T> = { hovered: T | null; onHover: (item: T | null) => void };
function DailyHeatmapStage({ grid, hovered, onHover }: StageHover<HeatmapCell> & { grid: ReturnType<typeof buildHeatmapGrid> }) {
  const { t, title, column } = useTokenDays();
  const tx = ut(t);
  const [focusedDate, setFocusedDate] = useState<string | null>(null);
  const refs = useRef(new Map<string, HTMLSpanElement>());
  const active = useMemo(() => grid.columns.flatMap((week, col) =>
    week.map((cell, row) => ({ cell, col, row })).filter(({ cell }) => cell.tokens > 0 || (cell.usage?.requests ?? 0) > 0),
  ), [grid]);
  const activeDate = active.some(({ cell }) => cell.date === focusedDate) ? focusedDate : active.at(-1)?.cell.date;
  const focus = (cell: HeatmapCell) => { setFocusedDate(cell.date); onHover(cell); };
  function navigate(event: KeyboardEvent<HTMLSpanElement>, cell: HeatmapCell) {
    const index = active.findIndex(item => item.cell === cell);
    if (index < 0) return;
    const { key } = event;
    const cur = active[index];
    const step = key === "ArrowLeft" || key === "ArrowUp" ? -1 : 1;
    let target = active[index + step] ?? cur;
    if (key === "Home") target = active[0];
    else if (key === "End") target = active[active.length - 1];
    else if (key === "ArrowLeft" || key === "ArrowRight") {
      // Prefer the same weekday, then the nearest active day in another week.
      const ahead = step > 0 ? active.slice(index + 1) : active.slice(0, index).reverse();
      target = ahead.find(i => i.row === cur.row) ?? ahead.find(i => i.col !== cur.col) ?? target;
    } else if (key !== "ArrowUp" && key !== "ArrowDown") return;
    event.preventDefault();
    focus(target.cell);
    const node = refs.current.get(target.cell.date);
    node?.focus(); node?.scrollIntoView?.({ block: "nearest", inline: "nearest" });
  }
  const renderCell = (cell: HeatmapCell) => {
    const { date, future, level, isToday } = cell;
    const props = { "data-level": level, "data-today": isToday ? "true" : undefined };
    const day = future ? null : column(cell, false);
    if (!day?.tooltip) return <span key={date} {...props} aria-hidden={future || undefined} data-future={future || undefined}
      role={future ? undefined : "img"} aria-label={day?.label} className="token-heatmap-cell aspect-square w-full rounded-[3px]" />;
    return <Tooltip key={date}>
      <TooltipTrigger asChild>
        <span {...props} ref={node => { if (node) refs.current.set(date, node); else refs.current.delete(date); }}
          tabIndex={date === activeDate ? 0 : -1} role="img" aria-label={day.label} data-interactive="true"
          onPointerEnter={() => onHover(cell)} onFocus={() => focus(cell)} onBlur={() => onHover(null)}
          onKeyDown={e => navigate(e, cell)}
          className={cn("token-heatmap-cell relative block aspect-square w-full cursor-pointer rounded-[3px]",
            hovered && hovered.date !== date && "opacity-75")} />
      </TooltipTrigger>
      {day.tooltip}
    </Tooltip>;
  };
  return <div className="select-none" onPointerLeave={() => onHover(null)}>
    <div ref={showLatestWeek} className="token-heatmap-viewport overflow-x-auto pb-1 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
      <div className="grid min-w-[440px] gap-[3px] sm:gap-[4px]" role="group" aria-label={title}
        style={{ gridTemplateColumns: `repeat(${grid.weeks}, minmax(0, 1fr))` }}>
        <TooltipProvider delayDuration={0} disableHoverableContent>
          {grid.columns.map((week, col) => <div key={col} className="grid grid-rows-7 gap-[3px] sm:gap-[4px]">{week.map(renderCell)}</div>)}
        </TooltipProvider>
      </div>
      <MonthAxis months={grid.months} weeks={grid.weeks} heatmap />
    </div>
    <div className="mt-2 flex items-center justify-end gap-1.5 text-[10.5px] text-muted-foreground/75" aria-hidden>
      <span>{tx("intensityLess", "Less")}</span>
      {[0, 1, 2, 3, 4, 5].map(level => <span key={level} data-level={level} className="token-heatmap-cell inline-block size-2.5 rounded-[2.5px]" />)}
      <span>{tx("intensityMore", "More")}</span>
    </div>
  </div>;
}
function WeeklyPulseStage({ buckets, hovered, onHover }: StageHover<WeeklyBucket> & { buckets: WeeklyBucket[] }) {
  const format = useUsageFormat();
  const { t, exact, compact, percent } = format;
  const tx = ut(t);
  const motionAllowed = useMotionAllowed();
  const active = buckets.map(b => b.totalTokens).filter(v => v > 0);
  const peak = Math.max(0, ...active);
  const average = active.reduce((s, v) => s + v, 0) / Math.max(1, active.length);
  const averageTop = peak > 0 ? Math.min(96, Math.max(4, (1 - average / peak) * 100)) : 100;
  const months: Array<{ col: number; date: string }> = [];
  buckets.forEach(({ startDate }, col) => {
    const last = months.at(-1);
    if (!last || (col - last.col >= 3 && last.date.slice(0, 7) !== startDate.slice(0, 7))) months.push({ col, date: startDate });
  });
  const renderWeek = (bucket: WeeklyBucket, index: number) => {
    const { startDate, endDate, totalTokens, deltaRatio } = bucket;
    const label = tx("weeklyBarLabel", "{{start}} – {{end}}: {{tokens}} tokens", { start: startDate, end: endDate, tokens: exact(totalTokens) });
    if (totalTokens === 0) return <span key={startDate} role="img" aria-label={label} className="flex h-full items-end">
      <span className="h-[3px] w-full rounded-full bg-foreground/[0.06]" />
    </span>;
    const selected = hovered?.startDate === startDate;
    const height = Math.max(6, totalTokens / peak * 100);
    return <Tooltip key={startDate}>
      <TooltipTrigger asChild>
        <span tabIndex={0} role="img" aria-label={label} onPointerEnter={() => onHover(bucket)}
          onFocus={() => onHover(bucket)} onBlur={() => onHover(null)}
          className={cn("flex h-full cursor-pointer items-end rounded-sm transition-opacity duration-150 focus-visible:outline focus-visible:outline-2 focus-visible:outline-ring",
            hovered && !selected && "opacity-40")}>
          <m.span initial={motionAllowed ? { scaleY: 0, opacity: 0.4 } : false}
            animate={motionAllowed ? { scaleY: 1, opacity: 1 } : undefined}
            transition={{ ...MOTION_SPRINGS.gentle, delay: Math.min(index * 0.012, 0.25) }}
            data-hovered={selected || undefined} style={{ height: `${height}%` }}
            className="token-weekly-bar block w-full origin-bottom rounded-t-[4px] transition-[filter] duration-150" />
        </span>
      </TooltipTrigger>
      <ActivityTooltip period={bucket} format={format}>
        {deltaRatio !== null && <div className="flex justify-between gap-6">
          <dt className="text-muted-foreground">{tx("weekOverWeek", "vs prior week")}</dt>
          <dd className="tabular-nums">{deltaRatio >= 0 ? `+${percent(deltaRatio)}` : percent(deltaRatio)}</dd>
        </div>}
        <div className="flex justify-between gap-6">
          <dt className="text-muted-foreground">{tx("activeDaysLabel", "Active days")}</dt>
          <dd className="tabular-nums">{bucket.activeDays}/7</dd>
        </div>
      </ActivityTooltip>
    </Tooltip>;
  };
  return <div className="select-none" onPointerLeave={() => onHover(null)}>
    <div className="relative h-[126px] pt-5">
      {peak > 0 && average > 0 && <>
        <span aria-hidden className="pointer-events-none absolute right-0 top-0 text-[10px] tabular-nums text-muted-foreground/80">
          {tx("avgShort", "Avg {{value}}", { value: compact(average) })}
        </span>
        <div aria-hidden className="pointer-events-none absolute inset-x-0 border-t border-dashed border-foreground/15"
          style={{ top: `calc(1.25rem + ${averageTop}% * 0.84)` }} />
      </>}
      <div className="relative grid h-full items-end gap-1.5" role="group" aria-label={tx("weeklyTrend", "Weekly token activity")}
        style={{ gridTemplateColumns: `repeat(${buckets.length}, minmax(0, 1fr))` }}>
        <TooltipProvider delayDuration={0} disableHoverableContent>{buckets.map(renderWeek)}</TooltipProvider>
      </div>
    </div>
    <MonthAxis months={months} weeks={buckets.length} />
  </div>;
}
export function TokenUsageCard(props: {
  usage?: Usage; timeZone?: string; loading?: boolean; unavailablePlaceholder?: boolean; detailsLoading?: boolean;
  detailsError?: boolean; onRetryDetails?: () => void; onDetailsOpenChange?: (open: boolean) => void;
  onOpenUsagePage?: () => void; variant?: "overview" | "studio";
}) {
  const { usage, timeZone, loading, onOpenUsagePage } = props;
  const { t, exact, compact, percent, date } = useUsageFormat();
  const tx = ut(t);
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
  const title = tx("shortTitle", "Token usage");
  const daily = mode === "daily";
  const selected = daily ? cell?.tokens : (week ?? buckets.at(-1))?.totalTokens;
  const value = selected ?? (daily ? metrics.total30d : 0);
  const caption = daily ? (cell ? date(cell.date) : tx("last30Days", "Last 30 days"))
    : week ? `${date(week.startDate)} – ${date(week.endDate)}` : tx("thisWeek", "This week");
  const captionKey = daily ? (cell ? `day-${cell.date}` : "mode-daily") : week ? `week-${week.startDate}` : "this-week";
  const peak = Math.max(metrics.peakDay, grid.peakTokens);
  const stats = [
    { label: tx("dailyAverageLabel", "Daily avg"), value: compact(metrics.dailyAverage30d), title: exact(Math.round(metrics.dailyAverage30d)) },
    { label: tx("cacheHitRate", "Cache hit rate"), value: metrics.cacheHitRate === null ? "-" : percent(metrics.cacheHitRate) },
    { label: tx("peakDayLabel", "Peak day"), value: compact(peak), title: exact(peak) },
  ];
  const skeleton = !usage && (loading || props.unavailablePlaceholder);
  return <div ref={cardRef} data-testid="token-usage-card"
    className={cn("token-glass-surface min-w-0 select-none", studio ? "p-5 sm:p-6" : "p-6")}>
    {skeleton ? <TokenUsageCardSkeleton title={title} animated={Boolean(loading)} studio={studio} /> : <div className="space-y-5">
      <div className={cn("flex justify-between gap-3", studio ? "items-center" : "items-start", hasActivity && "flex-wrap")}>
        <div className="min-w-0">
          <h3 className="flex flex-wrap items-baseline gap-2 text-sm font-medium leading-5 text-foreground">
            {title}
            {usage && <BlurMorph contentKey={captionKey} inline>
              <span className="inline-flex items-baseline gap-2 text-[11px] font-normal leading-none tabular-nums text-muted-foreground">
                <span>{caption}</span>
                {studio && selected !== undefined && <span className="font-medium text-foreground/85">{compact(selected)}</span>}
              </span>
            </BlurMorph>}
          </h3>
          {!studio && <p className="mt-2 text-3xl font-semibold tracking-tight tabular-nums text-foreground"
              aria-label={usage ? tx("total30dAria", "{{tokens}} tokens in the last 30 days", { tokens: exact(metrics.total30d) }) : undefined}>
              <RollingNumber value={usage ? compact(value) : "-"} numericValue={usage ? value : undefined} />
            </p>}
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {usage && hasActivity && <UsageTabs value={mode} ariaLabel={tx("modeSwitcher", "Token activity view")}
            options={[
              { value: "daily", label: tx("modes.daily", "Daily") },
              { value: "weekly", label: tx("modes.weekly", "Weekly") },
            ]} onChange={next => { setMode(next); setCell(null); setWeek(null); }} />}
          {usage && !studio && (onOpenUsagePage ? detailsButton(t, onOpenUsagePage) : <TokenUsageDetails usage={usage} timeZone={timeZone} days={days} onOpenChange={props.onDetailsOpenChange}
              loading={props.detailsLoading} error={props.detailsError} onRetry={props.onRetryDetails} />)}
        </div>
      </div>
      {!usage || !hasActivity ? <p className="pb-2 text-sm text-muted-foreground" role="status">
          {!usage ? tx("unavailable", "Usage data is unavailable.") : tx("noActivity", "No token usage in the last 30 days.")}
        </p> : <>
        <BlurMorph contentKey={mode} variant="block">
          {daily ? <DailyHeatmapStage grid={grid} hovered={cell} onHover={setCell} />
            : <WeeklyPulseStage buckets={buckets} hovered={week} onHover={setWeek} />}
        </BlurMorph>
        {!studio && <div className="space-y-3 border-t token-glass-divider pt-3.5">
          <div className="flex flex-wrap items-center gap-x-6 gap-y-2 text-xs">
            {stats.map(stat => <div key={stat.label} className="flex items-baseline gap-1.5" title={stat.title}>
                <span className="text-muted-foreground">{stat.label}</span>
                <span className="font-medium tabular-nums text-foreground">{stat.value}</span>
              </div>)}
          </div>
          <UsageSources days={days} compact />
        </div>}
      </>}
    </div>}
  </div>;
}
