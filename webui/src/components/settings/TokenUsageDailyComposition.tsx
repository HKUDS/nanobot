import { useRef, useState } from "react";
import { motion } from "motion/react";
import { useTranslation } from "react-i18next";

import { MOTION_SPRINGS } from "@/components/ui/motion-presets";
import { BlurMorph, RollingNumber, useMotionAllowed } from "@/components/ui/motion-primitives";
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@/components/ui/tooltip";
import { useLiquidGlass } from "@/lib/liquid-glass";
import { usageFormats } from "@/lib/usage-number";
import { cn } from "@/lib/utils";
import { UsageAxis, UsageDateAxis, usageAxisTicks, usagePeakCenter } from "@/components/settings/usage-chart";
import { tokenSegments, type DailySlot } from "@/components/settings/usage-activity";

/* Solid, flat brand-palette fills (zero stripes/gradients):
 * Cached input = soft warm amber (reused), Cache write = mid amber,
 * Cache miss = vivid amber (fresh input), Unknown = quiet neutral,
 * Output = brand teal, Other = brand indigo.
 */
const SEGMENT_CLASSES = [
  "bg-[#f4a949]/45 dark:bg-[#f4a949]/42",
  "bg-[#f4a949] dark:bg-[#ef8e30]/80",
  "bg-[var(--usage-series-first)] dark:bg-[#fbcb89]",
  "bg-foreground/15",
  "bg-[var(--content-link)]",
  "bg-[var(--usage-series-second)]",
];

export function TokenUsageDailyComposition({
  days,
  embedded = false,
}: {
  days: DailySlot[];
  embedded?: boolean;
}) {
  const { t, i18n } = useTranslation();
  const cardRef = useRef<HTMLElement>(null);
  useLiquidGlass(cardRef, { rim: "diagonal", enabled: !embedded });
  const motionAllowed = useMotionAllowed();
  const [hoveredDayIndex, setHoveredDayIndex] = useState<number | null>(null);
  const [hoveredSegment, setHoveredSegment] = useState<number | null>(null);

  const total = days.reduce((sum, day) => sum + (day.usage?.total_tokens ?? 0), 0);
  const values = days.map((day) => day.usage?.total_tokens ?? 0);
  const average = values.length ? total / values.length : 0;
  const peak = Math.max(0, ...values);
  const peakDay = days.reduce<DailySlot | undefined>(
    (best, day) => ((day.usage?.total_tokens ?? 0) > (best?.usage?.total_tokens ?? 0) ? day : best),
    undefined,
  );
  const peakIndex = peak > 0 ? values.indexOf(peak) : -1;
  const peakCenter = usagePeakCenter(values.length, peakIndex);
  const ticks = usageAxisTicks(peak, average);
  const { display, exact, compact, percent, date: formatDate } = usageFormats(i18n.language);

  const segmentLabels = [
    t("settings.usage.cachedInput", { defaultValue: "Cached input" }),
    t("settings.usage.cacheWrite", { defaultValue: "Cache write" }),
    t("settings.usage.cacheMiss", { defaultValue: "Cache miss" }),
    t("settings.usage.cacheUnknown", { defaultValue: "Cache status unknown" }),
    t("settings.usage.outputTokens", { defaultValue: "Output" }),
    t("settings.usage.otherTokens", { defaultValue: "Other tokens" }),
  ];
  const segmentTotals = days.reduce<number[]>(
    (sums, day) => tokenSegments(day.usage).map((value, index) => sums[index] + value),
    [0, 0, 0, 0, 0, 0],
  );
  const activeDay = hoveredDayIndex !== null ? days[hoveredDayIndex] : null;
  const activeTotal = activeDay ? (activeDay.usage?.total_tokens ?? 0) : total;

  if (total === 0 || !days.length) return null;

  const body = (
    <div className="min-w-0 select-none space-y-4">
      {!embedded && (
        <div className="flex flex-wrap items-baseline justify-between gap-3">
          <div className="flex items-baseline gap-2">
            <h4 className="text-sm font-medium text-foreground">
              {t("settings.usage.compositionTitle", { defaultValue: "Cache & token breakdown" })}
            </h4>
            {activeDay ? (
              <BlurMorph contentKey={activeDay.date} inline>
                <span className="text-[11px] font-normal text-muted-foreground">
                  {formatDate(activeDay.date)}
                </span>
              </BlurMorph>
            ) : null}
          </div>
          <span className="text-sm font-medium tabular-nums text-foreground" title={exact(activeTotal)}>
            <RollingNumber value={compact(activeTotal)} numericValue={activeTotal} />
          </span>
        </div>
      )}

      <div className={cn(embedded && "mt-2")}>
        <div className="relative pl-10">
          <div className={cn("relative", embedded ? "h-[clamp(144px,22vh,200px)]" : "h-32")}>
            <UsageAxis ticks={ticks} format={compact} gridlineAttribute="data-usage-gridline" />
            <div
              className="relative grid h-full grid-cols-[repeat(30,minmax(0,1fr))] gap-[3px]"
              role="group"
              aria-label={t("settings.usage.dailyTrend", { defaultValue: "Daily token usage" })}
              onPointerLeave={() => setHoveredDayIndex(null)}
            >
              <TooltipProvider delayDuration={0} disableHoverableContent>
                {days.map((day, dayIndex) => {
                  const tokens = day.usage?.total_tokens ?? 0;
                  const segments = tokenSegments(day.usage);
                  const label = t("settings.usage.cellTitle", {
                    defaultValue: "{{date}}: {{tokens}} tokens, {{requests}} requests",
                    date: day.date,
                    tokens: exact(tokens),
                    requests: day.usage?.requests ?? 0,
                  });
                  if (tokens === 0) {
                    return (
                      <span
                        key={day.date}
                        role="img"
                        aria-label={label}
                        className="flex h-full items-end after:block after:h-[2px] after:w-full after:rounded-full after:bg-foreground/[0.06]"
                      />
                    );
                  }
                  const isHovered = hoveredDayIndex === dayIndex;
                  const isDimmed = hoveredDayIndex !== null && !isHovered;
                  return (
                    <Tooltip key={day.date}>
                      <TooltipTrigger asChild>
                        <span
                          tabIndex={0}
                          role="img"
                          aria-label={`${label}; ${segments.map((value, index) => `${segmentLabels[index]}: ${exact(value)}`).join(", ")}`}
                          onPointerEnter={() => setHoveredDayIndex(dayIndex)}
                          onFocus={() => setHoveredDayIndex(dayIndex)}
                          onBlur={() => setHoveredDayIndex((current) => (current === dayIndex ? null : current))}
                          className={cn(
                            "flex h-full min-w-0 cursor-pointer items-end rounded-sm transition-opacity duration-150 focus-visible:outline focus-visible:outline-2 focus-visible:outline-ring",
                            isDimmed && "opacity-40",
                          )}
                        >
                          <motion.span
                            initial={motionAllowed ? { scaleY: 0, opacity: 0.4 } : false}
                            animate={motionAllowed ? { scaleY: 1, opacity: 1 } : undefined}
                            transition={{
                              scaleY: { ...MOTION_SPRINGS.gentle, delay: Math.min(dayIndex * 0.01, 0.28) },
                              opacity: { duration: 0.22, delay: Math.min(dayIndex * 0.01, 0.28) },
                            }}
                            className={cn(
                              "flex w-full min-h-[2px] origin-bottom flex-col-reverse overflow-hidden rounded-t-[4px] transition-[filter] duration-150",
                              isHovered && "brightness-95 dark:brightness-110",
                            )}
                            style={{ height: `${(tokens / peak) * 100}%` }}
                          >
                            {segments.map((value, index) => value > 0 && (
                              <span
                                key={index}
                                className={cn(
                                  "w-full shrink-0 transition-opacity duration-150",
                                  SEGMENT_CLASSES[index],
                                  hoveredSegment !== null && hoveredSegment !== index && "opacity-25",
                                )}
                                style={{ height: `${(value / tokens) * 100}%` }}
                              />
                            ))}
                          </motion.span>
                        </span>
                      </TooltipTrigger>
                      <TooltipContent className="min-w-56 select-none p-3">
                        <div className="mb-2 flex justify-between gap-6 font-medium tabular-nums">
                          <span>{day.date}</span>
                          <span title={exact(tokens)}>{display(tokens)}</span>
                        </div>
                        <dl className="space-y-1.5">
                          {segments.map((value, index) => (index < 5 || value > 0) && (
                            <div key={index} className="flex items-center justify-between gap-6">
                              <dt className="flex items-center gap-2 text-muted-foreground">
                                <span
                                  aria-hidden
                                  className={cn("size-2 shrink-0 rounded-full", SEGMENT_CLASSES[index])}
                                />
                                <span>{segmentLabels[index]}</span>
                              </dt>
                              <dd className="tabular-nums" title={exact(value)}>{display(value)}</dd>
                            </div>
                          ))}
                          <div className="flex justify-between gap-6 border-t border-border/50 pt-2">
                            <dt className="text-muted-foreground">{t("settings.usage.cacheHitRate", { defaultValue: "Cache hit rate" })}</dt>
                            <dd className="tabular-nums">
                              {day.usage?.cache_read_observed_input_tokens
                                ? percent(day.usage.cache_read_tokens / day.usage.cache_read_observed_input_tokens)
                                : "-"}
                            </dd>
                          </div>
                          <div className="flex justify-between gap-6">
                            <dt className="text-muted-foreground">{t("settings.usage.requests", { defaultValue: "Requests" })}</dt>
                            <dd className="tabular-nums">
                              {display(day.usage?.requests ?? 0)}
                              {(day.usage?.failed_requests ?? 0) > 0 && (
                                <span className="text-muted-foreground">
                                  {" "}({t("settings.usage.failedRequests", { defaultValue: "{{count}} failed", count: display(day.usage?.failed_requests ?? 0) })})
                                </span>
                              )}
                            </dd>
                          </div>
                        </dl>
                      </TooltipContent>
                    </Tooltip>
                  );
                })}
              </TooltipProvider>
            </div>
          </div>
          <UsageDateAxis
            start={days[0].date}
            end={days[days.length - 1].date}
            peak={peakDay?.date ?? days[0].date}
            peakCenter={peakCenter}
            format={formatDate}
          />
        </div>
        <div
          className="mt-3.5 flex flex-wrap gap-1.5 text-[11px] text-muted-foreground"
          onPointerLeave={() => setHoveredSegment(null)}
        >
          {segmentLabels.map((label, index) => {
            const segTotal = segmentTotals[index];
            if (segTotal <= 0) return null;
            const share = segTotal / total;
            const shareLabel = share < 0.001 ? `<${percent(0.001)}` : percent(share);
            return (
              <span
                key={label}
                onPointerEnter={() => setHoveredSegment(index)}
                onPointerLeave={() => setHoveredSegment((current) => (current === index ? null : current))}
                className={cn(
                  "inline-flex cursor-default items-center gap-1.5 rounded-full bg-foreground/[0.04] px-2.5 py-0.5 transition-[opacity,background-color] duration-150 hover:bg-foreground/[0.07]",
                  hoveredSegment !== null && hoveredSegment !== index && "opacity-40",
                )}
              >
                <span aria-hidden className={cn("size-2 shrink-0 rounded-full", SEGMENT_CLASSES[index])} />
                <span>{label}</span>
                <span className="tabular-nums text-foreground/75">{shareLabel}</span>
              </span>
            );
          })}
        </div>
      </div>
    </div>
  );

  if (embedded) return body;
  return (
    <section ref={cardRef} className="token-glass-subcard select-none p-5 sm:p-6">
      {body}
    </section>
  );
}
