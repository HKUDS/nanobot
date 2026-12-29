import { useMemo, useRef, useState, type ReactNode } from "react";
import { m } from "motion/react";
import { useTranslation } from "react-i18next";
import { MOTION_SPRINGS } from "@/components/ui/motion-presets";
import { useMotionAllowed } from "@/components/ui/motion-primitives";
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@/components/ui/tooltip";
import { useLiquidGlass } from "@/lib/liquid-glass";
import { usageFormats } from "@/lib/usage-number";
import { cn } from "@/lib/utils";
import { SettingsHint } from "@/components/settings/shared/SettingsHint";
import { USAGE_SOURCE_COLORS, buildDailyWindow, formatSharePercent, summarizeSources, summarizeWindowMetrics,
  todayInTimeZone, type DailySlot, type KnownSourceKey, type Usage } from "@/components/settings/usage-activity";
import { SegmentedControl } from "@/components/ui/segmented-control";
export function useUsageFormat() {
  const { t, i18n } = useTranslation();
  const formats = usageFormats(i18n.language);
  const tokenCount = (v: number) => t("settings.usage.tokensCount", { defaultValue: "{{tokens}} tokens", tokens: formats.exact(v) });
  return { t, ...formats, tokenCount };
}
export const usageLayout = {
  card: "token-glass-surface select-none p-5 sm:p-6", plot: "relative h-[clamp(144px,22vh,200px)]",
  columns: "relative grid h-full grid-cols-[repeat(30,minmax(0,1fr))] gap-[3px]",
  legend: "mt-3.5 flex flex-wrap gap-1.5", compactSources: "flex flex-wrap gap-x-5 gap-y-1.5",
};
export function UsageTabs<T extends string>(props: {
  value: T; options: Array<{ value: T; label: string }>; ariaLabel: string; onChange: (next: T) => void;
}) {
  return <SegmentedControl {...props} mode="tabs" className="min-h-0 gap-0.5 p-0.5 text-[11.5px]" itemClassName="px-2.5 font-medium" />;
}
const SOURCE_LABELS: Record<KnownSourceKey, [string, string]> = {
  user: ["sources.user", "Chat"], api: ["sources.api", "API"], cron: ["sources.cron", "Automations"],
  dream: ["sources.dream", "Memory"], system: ["sources.system", "Auxiliary calls"], other: ["unclassified", "Unclassified"],
};
function UsageSourceLabel({ source }: { source: KnownSourceKey }) {
  const { t } = useTranslation();
  const [key, defaultValue] = SOURCE_LABELS[source];
  const label = t(`settings.usage.${key}`, { defaultValue });
  if (source !== "system") return <>{label}</>;
  return <SettingsHint description={t("settings.usage.systemHelp", {
    defaultValue: "Auxiliary calls include chat title generation, other internal tasks, and calls without a recorded source.",
  })}>{label}</SettingsHint>;
}
export function useUsageWindow(usage?: Usage, timeZone?: string, providedDays?: DailySlot[]) {
  const today = todayInTimeZone(timeZone);
  const days = useMemo(() => providedDays ?? buildDailyWindow(usage, today, 30), [providedDays, today, usage]);
  const metrics = useMemo(() => summarizeWindowMetrics(usage, days), [usage, days]);
  return { today, days, metrics };
}
export function GlassCard({ children, className }: { children: ReactNode; className?: string }) {
  const ref = useRef<HTMLElement>(null);
  useLiquidGlass(ref, { rim: "diagonal" });
  return <section ref={ref} className={cn(usageLayout.card, className)}>{children}</section>;
}
export function UsageSources({ days, compact = false }: { days: DailySlot[]; compact?: boolean }) {
  const { t, display, tokenCount, percent } = useUsageFormat();
  const sources = useMemo(() => summarizeSources(days), [days]);
  if (!sources.length) return null;
  const title = t("settings.usage.bySource", { defaultValue: "Usage by source" });
  const chart = <>
    <div className={cn("flex w-full overflow-hidden rounded-full bg-foreground/[0.08]", compact ? "h-[3px]" : "h-1.5")} aria-hidden>
      {sources.map(({ source, share }) => <span key={source} className={cn("h-full", USAGE_SOURCE_COLORS[source])} style={{ width: `${Math.max(share * 100, compact ? 0.8 : 1)}%` }} />)}
    </div>
    <dl className={compact ? `${usageLayout.compactSources} text-[11.5px]` : "divide-y token-glass-divider"} aria-label={compact ? title : undefined}>
      {sources.map(({ source, tokens, share }) => {
        const label = <UsageSourceLabel source={source} />;
        const count = tokenCount(tokens);
        const fraction = formatSharePercent(share, percent);
        return compact ? <div key={source} className="flex min-w-0 items-center gap-1.5">
            <span aria-hidden className={cn("size-1.5 shrink-0 rounded-full", USAGE_SOURCE_COLORS[source])} />
            <dt className="min-w-0 break-words text-muted-foreground">{label}</dt>
            <dd className="shrink-0 tabular-nums text-foreground/85" title={count}>{fraction}</dd>
          </div> : <div key={source} className="-mx-2 flex items-center justify-between gap-4 rounded-control px-2 py-2.5 text-[12.5px] transition-colors hover:bg-foreground/[0.03]">
            <dt className="flex min-w-0 items-center gap-2.5 text-foreground/90">
              <span aria-hidden className={cn("size-2 shrink-0 rounded-full", USAGE_SOURCE_COLORS[source])} /><span>{label}</span>
            </dt>
            <dd className="flex shrink-0 items-baseline gap-3 tabular-nums" title={count}>
              <span className="font-medium text-foreground">{display(tokens)}</span>
              <span className="w-12 text-right text-[11.5px] text-muted-foreground">{fraction}</span>
            </dd>
          </div>;
      })}
    </dl>
  </>;
  return compact ? <div className="space-y-2">{chart}</div> : <GlassCard className="space-y-4"><h4 className="text-sm font-medium text-foreground">{title}</h4>{chart}</GlassCard>;
}
function useHighlight() {
  const [active, set] = useState<number | null>(null);
  return {
    active, clear: () => set(null), toggle: (i: number) => set(cur => cur === i ? null : i),
    dimmed: (i: number) => active !== null && active !== i,
    events: (i: number) => {
      const enter = () => set(i);
      const leave = () => set(cur => cur === i ? null : cur);
      return { onPointerEnter: enter, onFocus: enter, onBlur: leave };
    },
  };
}
export function UsageStackedChart({ title, columns, series, models = false }: {
  title: string; columns: { date: string; total: number; values: number[]; label: string; tooltip: ReactNode }[];
  series: { label: string; color: string; cacheHitRate?: number | null }[]; models?: boolean;
}) {
  const { t, display, percent, date, compact } = useUsageFormat();
  const motionAllowed = useMotionAllowed();
  const day = useHighlight();
  const highlight = useHighlight();
  const total = columns.reduce((s, c) => s + c.total, 0);
  const peak = Math.max(0, ...columns.map(c => c.total));
  if (models ? !peak : !total) return null;
  const average = total / columns.length;
  const meanTop = Math.min(100, (1 - average / peak) * 100);
  const peakIndex = columns.findIndex(c => c.total === peak);
  const peakCenter = ((peakIndex + 0.5) / columns.length) * 100;
  const peakStyle = peakCenter < 17 ? { left: 0 }
    : peakCenter > 83 ? { left: "100%", transform: "translateX(-100%)" }
    : { left: `${peakCenter}%`, transform: "translateX(-50%)" };
  const gridlineAttr = models ? "data-model-usage-gridline" : "data-usage-gridline";
  const tick = (i: number, top: number, v: number, border: string) => <div key={i} className="absolute inset-x-0 flex items-center" style={{ top: `${top}%` }}>
      {v > 0 && <span className="absolute top-0 w-8 -translate-y-1/2 whitespace-nowrap text-right text-[10.5px] tabular-nums text-muted-foreground/75">{compact(v)}</span>}
      <span className={`ml-10 flex-1 border-t ${border}`} {...{ [gridlineAttr]: i }} />
    </div>;
  const Root = models ? "section" : "div";
  const legend = <div className={`${usageLayout.legend} text-[11px] text-muted-foreground`} onPointerLeave={highlight.clear}>
    {series.map(({ label, color, cacheHitRate }, i) => {
      const tokens = columns.reduce((s, c) => s + c.values[i], 0);
      if (tokens <= 0) return null;
      const ev = highlight.events(i);
      const props = {
        ...ev, onPointerLeave: ev.onBlur,
        className: cn(
          "inline-flex items-center gap-1.5 rounded-full bg-foreground/[0.04] px-2.5 py-0.5 transition-[opacity,background-color] duration-150 hover:bg-foreground/[0.07]",
          models ? "max-w-full cursor-default focus-visible:outline focus-visible:outline-2 focus-visible:outline-ring"
            : "cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
          highlight.dimmed(i) && "opacity-40",
        ),
      };
      const dot = <span aria-hidden className={cn("size-2 shrink-0 rounded-full", color)} />;
      if (!models) return <button key={label} type="button" aria-pressed={highlight.active === i} onClick={() => highlight.toggle(i)} {...props}>
          {dot}<span>{label}</span><span className="tabular-nums text-foreground/75">{formatSharePercent(tokens / total, percent)}</span>
        </button>;
      const parts = [
        [t("settings.usage.totalTokens"), `${display(tokens)} (${percent(tokens / total)})`],
        [t("settings.usage.cacheHitRate"), cacheHitRate == null ? "-" : percent(cacheHitRate)],
      ];
      return <Tooltip key={i}>
        <TooltipTrigger asChild>
          <span tabIndex={0} aria-label={`${label}: ${parts.map(([n, v]) => `${n}: ${v}`).join(", ")}`} {...props}>{dot}<span className="truncate">{label}</span></span>
        </TooltipTrigger>
        <TooltipContent className="max-w-[85vw] select-none p-3">
          <p className="mb-2 break-all text-xs font-medium">{label}</p>
          <dl className="space-y-2">{parts.map(([n, v]) => <div key={n} className="flex justify-between gap-6 text-xs"><dt className="text-muted-foreground">{n}</dt><dd className="tabular-nums">{v}</dd></div>)}</dl>
        </TooltipContent>
      </Tooltip>;
    })}
  </div>;
  return <Root className={models ? "mt-2 select-none" : "mt-2 min-w-0 select-none"}>
    <div className="relative pl-10">
      <div className={usageLayout.plot} data-model-usage-plot={models || undefined}>
        <div className="pointer-events-none absolute inset-y-0 -left-10 right-0" aria-hidden>
          {peak > 0 && <>
            {tick(0, 0, peak, "border-dashed border-foreground/[0.07]")}
            {meanTop >= 12 && tick(1, meanTop, average, "border-dashed border-foreground/15")}
            {tick(2, 100, 0, "border-foreground/10")}
          </>}
        </div>
        <div className={usageLayout.columns} role="group" aria-label={title} onPointerLeave={day.clear}>
          <TooltipProvider delayDuration={0} disableHoverableContent>
            {columns.map((col, idx) => {
              if (col.total === 0) return <span key={col.date} role="img" aria-label={col.label}
                  className="flex h-full items-end after:block after:h-[2px] after:w-full after:rounded-full after:bg-foreground/[0.06]" />;
              const delay = Math.min(idx * 0.01, 0.28);
              return <Tooltip key={col.date}>
                <TooltipTrigger asChild>
                  <span role="img" tabIndex={0} aria-label={col.label} {...day.events(idx)} className={cn(
                    "flex min-w-0 cursor-pointer items-end rounded-sm transition-opacity duration-150 focus-visible:outline focus-visible:outline-2 focus-visible:outline-ring",
                    !models && "h-full", day.dimmed(idx) && "opacity-40",
                  )}>
                    <m.span initial={motionAllowed ? { scaleY: 0, opacity: 0.4 } : false}
                      animate={motionAllowed ? { scaleY: 1, opacity: 1 } : undefined}
                      transition={{ scaleY: { ...MOTION_SPRINGS.gentle, delay }, opacity: { duration: 0.22, delay } }}
                      className={cn("flex w-full min-h-[2px] origin-bottom flex-col-reverse overflow-hidden rounded-t-[4px] transition-[filter] duration-150",
                        day.active === idx && "brightness-95 dark:brightness-110")}
                      style={{ height: `${col.total / peak * 100}%` }}>
                      {col.values.map((v, i) => v > 0 && <span key={i} className={cn("w-full shrink-0 transition-opacity duration-150", series[i].color, highlight.dimmed(i) && "opacity-25")}
                          style={{ height: `${v / col.total * 100}%` }} />)}
                    </m.span>
                  </span>
                </TooltipTrigger>
                {col.tooltip}
              </Tooltip>;
            })}
          </TooltipProvider>
        </div>
      </div>
      <div className="relative mt-2.5 h-4 text-[11px] tabular-nums text-muted-foreground/80" aria-hidden>
        {peakCenter > 20 && <span className="absolute left-0 top-0">{date(columns[0].date)}</span>}
        {peakCenter < 80 && <span className="absolute right-0 top-0">{date(columns[columns.length - 1].date)}</span>}
        <span className="absolute top-0 whitespace-nowrap font-medium text-[#c6681b] dark:text-[#f4a949]" style={peakStyle}>{date(columns[peakIndex].date)}</span>
      </div>
    </div>
    {models ? <TooltipProvider delayDuration={0} disableHoverableContent>{legend}</TooltipProvider> : legend}
  </Root>;
}
