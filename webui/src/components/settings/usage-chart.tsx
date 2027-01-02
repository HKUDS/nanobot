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
import {
  USAGE_SOURCE_COLORS, buildDailyWindow, formatSharePercent, summarizeSources, summarizeWindowMetrics,
  todayInTimeZone, type DailySlot, type KnownSourceKey, type Usage,
} from "@/components/settings/usage-activity";
import { SegmentedControl } from "@/components/ui/segmented-control";

export function useUsageFormat() {
  const { t, i18n } = useTranslation();
  const formats = usageFormats(i18n.language);
  const tokenCount = (value: number) => t("settings.usage.tokensCount", { defaultValue: "{{tokens}} tokens", tokens: formats.exact(value) });
  return { t, ...formats, tokenCount };
}

export const usageLayout = {
  card: "token-glass-surface select-none p-5 sm:p-6",
  plot: "relative h-[clamp(144px,22vh,200px)]",
  columns: "relative grid h-full grid-cols-[repeat(30,minmax(0,1fr))] gap-[3px]",
  legend: "mt-3.5 flex flex-wrap gap-1.5",
  compactSources: "flex flex-wrap gap-x-5 gap-y-1.5",
};

export function UsageTabs<T extends string>(props: {
  value: T;
  options: Array<{ value: T; label: string }>;
  ariaLabel: string;
  onChange: (next: T) => void;
}) {
  return (
    <SegmentedControl
      {...props}
      mode="tabs"
      className="min-h-0 gap-0.5 p-0.5 text-[11.5px]"
      itemClassName="px-2.5 font-medium"
    />
  );
}

function UsageSourceLabel({ source }: { source: KnownSourceKey }) {
  const { t } = useTranslation();
  const labels: Record<KnownSourceKey, string> = {
    user: t("settings.usage.sources.user", { defaultValue: "Chat" }),
    api: t("settings.usage.sources.api", { defaultValue: "API" }),
    cron: t("settings.usage.sources.cron", { defaultValue: "Automations" }),
    dream: t("settings.usage.sources.dream", { defaultValue: "Memory" }),
    system: t("settings.usage.sources.system", { defaultValue: "Auxiliary calls" }),
    other: t("settings.usage.unclassified", { defaultValue: "Unclassified" }),
  };
  if (source !== "system") return <>{labels[source]}</>;
  return (
    <SettingsHint
      description={t("settings.usage.systemHelp", {
        defaultValue: "Auxiliary calls include chat title generation, other internal tasks, and calls without a recorded source.",
      })}
    >
      {labels.system}
    </SettingsHint>
  );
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
  return (
    <section ref={ref} className={cn(usageLayout.card, className)}>
      {children}
    </section>
  );
}

export function UsageSources({ days, compact = false }: { days: DailySlot[]; compact?: boolean }) {
  const { t, display, tokenCount, percent } = useUsageFormat();
  const sources = useMemo(() => summarizeSources(days), [days]);
  if (!sources.length) return null;
  const title = t("settings.usage.bySource", { defaultValue: "Usage by source" });
  const chart = (
    <>
      <div className={cn("flex w-full gap-[1px] overflow-hidden rounded-full bg-foreground/[0.08]", compact ? "h-[3px]" : "h-1.5")} aria-hidden>
        {sources.map(({ source, share }) => (
          <span
            key={source}
            className={cn("h-full", USAGE_SOURCE_COLORS[source])}
            style={{ width: `${Math.max(share * 100, compact ? 0.8 : 1)}%` }}
          />
        ))}
      </div>
      <dl
        className={compact ? `${usageLayout.compactSources} text-[11.5px]` : "divide-y token-glass-divider"}
        aria-label={compact ? title : undefined}
      >
        {sources.map(({ source, tokens, share }) => {
          const label = <UsageSourceLabel source={source} />;
          const count = tokenCount(tokens);
          const fraction = formatSharePercent(share, percent);
          return compact ? (
            <div key={source} className="flex min-w-0 items-center gap-1.5">
              <span aria-hidden className={cn("size-1.5 shrink-0 rounded-full", USAGE_SOURCE_COLORS[source])} />
              <dt className="min-w-0 break-words text-muted-foreground">{label}</dt>
              <dd className="shrink-0 tabular-nums text-foreground/85" title={count}>{fraction}</dd>
            </div>
          ) : (
            <div key={source} className="-mx-2 flex items-center justify-between gap-4 rounded-control px-2 py-2.5 text-[12.5px] transition-colors hover:bg-foreground/[0.03]">
              <dt className="flex min-w-0 items-center gap-2.5 text-foreground/90">
                <span aria-hidden className={cn("size-2 shrink-0 rounded-full", USAGE_SOURCE_COLORS[source])} />
                <span>{label}</span>
              </dt>
              <dd className="flex shrink-0 items-baseline gap-3 tabular-nums" title={count}>
                <span className="font-medium text-foreground">{display(tokens)}</span>
                <span className="w-12 text-right text-[11.5px] text-muted-foreground">{fraction}</span>
              </dd>
            </div>
          );
        })}
      </dl>
    </>
  );
  return compact ? <div className="space-y-2">{chart}</div> : (
    <GlassCard className="space-y-4">
      <h4 className="text-sm font-medium text-foreground">{title}</h4>
      {chart}
    </GlassCard>
  );
}

interface ChartColumn {
  date: string;
  total: number;
  values: number[];
  label: string;
  tooltip: ReactNode;
}

interface ChartSeries {
  label: string;
  color: string;
  cacheHitRate?: number | null;
}

function useHighlight() {
  const [hovered, setHovered] = useState<number | null>(null);
  const [locked, setLocked] = useState<number | null>(null);
  const active = hovered ?? locked;
  const clear = () => setHovered(null);
  const toggle = (index: number) => setLocked((current) => current === index ? null : index);
  const dimmed = (index: number) => active !== null && active !== index;
  function events(index: number) {
    const enter = () => setHovered(index);
    const leave = () => setHovered((current) => current === index ? null : current);
    return { onPointerEnter: enter, onFocus: enter, onBlur: leave };
  }
  return { active, locked, clear, toggle, dimmed, events };
}

export function UsageStackedChart({ title, columns, series, models = false }: {
  title: string;
  columns: ChartColumn[];
  series: ChartSeries[];
  models?: boolean;
}) {
  const { t, display, percent, date, compact } = useUsageFormat();
  const motionAllowed = useMotionAllowed();
  const day = useHighlight();
  const highlight = useHighlight();
  const total = columns.reduce((sum, column) => sum + column.total, 0);
  const peak = Math.max(0, ...columns.map((column) => column.total));
  if (models ? !peak : !total) return null;
  const average = total / columns.length;
  const meanTop = Math.min(100, (1 - average / peak) * 100);
  const peakIndex = columns.findIndex((column) => column.total === peak);
  const peakCenter = ((peakIndex + 0.5) / columns.length) * 100;
  const peakStyle = peakCenter < 17 ? { left: 0 }
    : peakCenter > 83 ? { left: "100%", transform: "translateX(-100%)" }
    : { left: `${peakCenter}%`, transform: "translateX(-50%)" };
  const intermediateTicks = columns.length >= 20
    ? [Math.floor(columns.length / 3), Math.floor((columns.length * 2) / 3)].filter((idx) => {
      const center = ((idx + 0.5) / columns.length) * 100;
      return Math.abs(center - peakCenter) >= 14;
    })
    : [];
  const gridlineAttribute = models ? "data-model-usage-gridline" : "data-usage-gridline";
  function tick(index: number, top: number, value: number, border: string, tag?: string) {
    return (
      <div key={index} className="absolute inset-x-0 flex items-center" style={{ top: `${top}%` }}>
        {value > 0 && (
          <span className="absolute top-0 w-8 -translate-y-1/2 whitespace-nowrap text-right text-[10.5px] tabular-nums text-muted-foreground">
            {compact(value)}
            {tag && <span className="absolute right-0 top-full text-[10px] leading-none text-muted-foreground">{tag}</span>}
          </span>
        )}
        <span className={`ml-10 flex-1 border-t ${border}`} {...{ [gridlineAttribute]: index }} />
      </div>
    );
  }
  const Root = models ? "section" : "div";
  const legend = (
    <div className={`${usageLayout.legend} text-[11px] text-muted-foreground`} onPointerLeave={highlight.clear}>
      {series.map(({ label, color, cacheHitRate }, index) => {
        const tokens = columns.reduce((sum, column) => sum + column.values[index], 0);
        if (tokens <= 0) return null;
        const share = formatSharePercent(tokens / total, percent);
        const events = highlight.events(index);
        const pressed = highlight.locked === index;
        const props = {
          ...events,
          onPointerLeave: events.onBlur,
          onClick: () => highlight.toggle(index),
          tabIndex: 0,
          "aria-pressed": pressed,
          className: cn(
            "inline-flex max-w-full cursor-pointer items-center gap-1.5 rounded-full bg-foreground/[0.04] px-2.5 py-0.5 transition-[opacity,background-color,box-shadow] duration-150 hover:bg-foreground/[0.08] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
            pressed && "bg-foreground/[0.10] text-foreground ring-1 ring-foreground/15",
            highlight.dimmed(index) && "opacity-40",
          ),
        };
        const dot = <span aria-hidden className={cn("size-2 shrink-0 rounded-full", color)} />;
        if (!models) return (
          <button key={label} type="button" {...props}>
            {dot}
            <span>{label}</span>
            <span className="shrink-0 tabular-nums text-foreground/75">{share}</span>
          </button>
        );
        const parts = [
          [t("settings.usage.totalTokens"), `${display(tokens)} (${percent(tokens / total)})`],
          [t("settings.usage.cacheHitRate"), cacheHitRate == null ? "-" : percent(cacheHitRate)],
        ];
        return (
          <Tooltip key={index}>
            <TooltipTrigger asChild>
              <button type="button" aria-label={`${label}: ${parts.map(([name, value]) => `${name}: ${value}`).join(", ")}`} {...props}>
                {dot}
                <span className="truncate">{label}</span>
                <span className="shrink-0 tabular-nums text-foreground/75">{share}</span>
              </button>
            </TooltipTrigger>
            <TooltipContent className="max-w-[85vw] select-none p-3">
              <p className="mb-2 break-all text-xs font-medium">{label}</p>
              <dl className="space-y-2">
                {parts.map(([name, value]) => (
                  <div key={name} className="flex justify-between gap-6 text-xs">
                    <dt className="text-muted-foreground">{name}</dt>
                    <dd className="tabular-nums">{value}</dd>
                  </div>
                ))}
              </dl>
            </TooltipContent>
          </Tooltip>
        );
      })}
    </div>
  );
  return (
    <Root className={models ? "mt-2 select-none" : "mt-2 min-w-0 select-none"}>
      <div className="mb-3 flex items-center text-[10.5px] leading-none text-muted-foreground" aria-hidden>
        <span className="w-8 text-right">{t("settings.usage.tokensUnit", { defaultValue: "tokens" })}</span>
      </div>
      <div className="relative pl-10">
        <div className={usageLayout.plot} data-model-usage-plot={models || undefined}>
          <div className="pointer-events-none absolute inset-y-0 -left-10 right-0" aria-hidden>
            {peak > 0 && <>
              {tick(0, 0, peak, "border-dashed border-foreground/[0.07]")}
              {meanTop >= 12 && tick(1, meanTop, average, "border-dashed border-foreground/20", t("settings.usage.avgLineLabel", { defaultValue: "Avg" }))}
              {tick(2, 100, 0, "border-foreground/10")}
            </>}
          </div>
          <div
            className={usageLayout.columns}
            role="group"
            aria-label={title}
            onPointerLeave={day.clear}
          >
            <TooltipProvider delayDuration={0} disableHoverableContent>
              {columns.map((column, index) => {
                if (column.total === 0) return (
                  <span
                    key={column.date}
                    role="img"
                    aria-label={column.label}
                    className="flex h-full items-end after:block after:h-[2px] after:w-full after:rounded-full after:bg-foreground/[0.06]"
                  />
                );
                const delay = Math.min(index * 0.01, 0.28);
                // At the plot's 144px minimum, leave room for the data as well as the separators.
                const fraction = column.total / peak;
                const segments = column.values.filter(value => value > 0).length;
                return (
                  <Tooltip key={column.date}>
                    <TooltipTrigger asChild>
                      <span
                        role="img"
                        tabIndex={0}
                        aria-label={column.label}
                        {...day.events(index)}
                        className={cn(
                          "flex min-w-0 cursor-pointer items-end rounded-sm transition-opacity duration-150 focus-visible:outline focus-visible:outline-2 focus-visible:outline-ring",
                          !models && "h-full",
                          day.dimmed(index) && "opacity-40",
                        )}
                      >
                        <m.span
                          initial={motionAllowed ? { scaleY: 0, opacity: 0.4 } : false}
                          animate={motionAllowed ? { scaleY: 1, opacity: 1 } : undefined}
                          transition={{ scaleY: { ...MOTION_SPRINGS.gentle, delay }, opacity: { duration: 0.22, delay } }}
                          className={cn(
                            "flex w-full min-h-[2px] origin-bottom flex-col-reverse overflow-hidden rounded-t-[4px] transition-[filter] duration-150",
                            fraction * 144 >= segments * 2 - 1 && "gap-[1px]",
                            day.active === index && "brightness-95 dark:brightness-110",
                          )}
                          style={{ height: `${fraction * 100}%` }}
                        >
                          {column.values.map((value, i) => value > 0 && (
                            <span
                              key={i}
                              className={cn("w-full transition-opacity duration-150", series[i].color, highlight.dimmed(i) && "opacity-25")}
                              style={{ height: `${value / column.total * 100}%` }}
                            />
                          ))}
                        </m.span>
                      </span>
                    </TooltipTrigger>
                    {column.tooltip}
                  </Tooltip>
                );
              })}
            </TooltipProvider>
          </div>
        </div>
        <div className="relative mt-2.5 h-4 text-[11px] tabular-nums text-muted-foreground" aria-hidden>
          {peakCenter > 20 && <span className="absolute left-0 top-0">{date(columns[0].date)}</span>}
          {intermediateTicks.map((idx) => (
            <span
              key={columns[idx].date}
              className="absolute top-0 -translate-x-1/2 whitespace-nowrap"
              style={{ left: `${((idx + 0.5) / columns.length) * 100}%` }}
            >
              {date(columns[idx].date)}
            </span>
          ))}
          {peakCenter < 80 && <span className="absolute right-0 top-0">{date(columns[columns.length - 1].date)}</span>}
          <span className="absolute top-0 whitespace-nowrap font-medium text-[color:var(--inline-reference-highlight)]" style={peakStyle}>
            {date(columns[peakIndex].date)}
          </span>
        </div>
      </div>
      {models ? <TooltipProvider delayDuration={0} disableHoverableContent>{legend}</TooltipProvider> : legend}
    </Root>
  );
}
