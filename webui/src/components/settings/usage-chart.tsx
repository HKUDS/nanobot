/**
 * Shared chrome and controls for usage visualizations: peak/average axis,
 * date axis, Liquid Glass mode capsule, and source label helper.
 */
import { useId, useRef, type KeyboardEvent } from "react";
import { LayoutGroup } from "motion/react";
import { useTranslation } from "react-i18next";

import { MOTION_SPRINGS } from "@/components/ui/motion-presets";
import { SegmentedHighlight } from "@/components/ui/motion-primitives";
import { SettingsHint } from "@/components/settings/shared/SettingsHint";
import type { KnownSourceKey } from "@/components/settings/usage-activity";
import { useLiquidGlass } from "@/lib/liquid-glass";
import { cn } from "@/lib/utils";

export interface UsageAxisTick {
  value: number;
  top: number;
  /** Stable identity for `data-*-gridline`, independent of which ticks render. */
  gridline: 0 | 1 | 2;
}

/** Peak at the top, daily average as the reference line, zero as the baseline. */
export function usageAxisTicks(peak: number, average: number): UsageAxisTick[] {
  if (peak <= 0) return [];
  const meanTop = Math.min(100, (1 - average / peak) * 100);
  const ticks: UsageAxisTick[] = [{ value: peak, top: 0, gridline: 0 }];
  // A mean hugging the peak would print two labels on top of each other.
  if (meanTop >= 12) ticks.push({ value: average, top: meanTop, gridline: 1 });
  ticks.push({ value: 0, top: 100, gridline: 2 });
  return ticks;
}

/** Horizontal center of the peak column, in percent of the plot width. */
export function usagePeakCenter(columns: number, peakIndex: number): number {
  return columns ? ((peakIndex + 0.5) / columns) * 100 : 0;
}

export function UsageAxis({ ticks, format, gridlineAttribute }: {
  ticks: UsageAxisTick[];
  format: (value: number) => string;
  gridlineAttribute: "data-usage-gridline" | "data-model-usage-gridline";
}) {
  return (
    <div className="pointer-events-none absolute inset-y-0 -left-10 right-0" aria-hidden>
      {ticks.map((tick) => {
        const lineClass = tick.gridline === 2
          ? "border-t border-foreground/10"
          : tick.gridline === 1
            ? "border-t border-dashed border-foreground/15"
            : "border-t border-dashed border-foreground/[0.07]";
        return (
          <div key={tick.gridline} className="absolute inset-x-0 flex items-center" style={{ top: `${tick.top}%` }}>
            {tick.value > 0 && (
              <span className="absolute top-0 w-8 -translate-y-1/2 whitespace-nowrap text-right text-[10.5px] tabular-nums text-muted-foreground/75">
                {format(tick.value)}
              </span>
            )}
            <span className={`ml-10 flex-1 ${lineClass}`} {...{ [gridlineAttribute]: tick.gridline }} />
          </div>
        );
      })}
    </div>
  );
}

export function UsageDateAxis({ start, peak, end, peakCenter, format }: {
  start: string;
  peak: string;
  end: string;
  peakCenter: number;
  format: (date: string) => string;
}) {
  // Keep the peak label inside the plot instead of letting it hang off an edge.
  const peakStyle = peakCenter < 17
    ? { left: 0 }
    : peakCenter > 83
      ? { left: "100%", transform: "translateX(-100%)" }
      : { left: `${peakCenter}%`, transform: "translateX(-50%)" };
  return (
    <div className="relative mt-2.5 h-4 text-[11px] tabular-nums text-muted-foreground/80" aria-hidden>
      {peakCenter > 20 && <span className="absolute left-0 top-0">{format(start)}</span>}
      {peakCenter < 80 && <span className="absolute right-0 top-0">{format(end)}</span>}
      <span className="absolute top-0 whitespace-nowrap font-medium text-[#c6681b] dark:text-[#f4a949]" style={peakStyle}>
        {format(peak)}
      </span>
    </div>
  );
}

export function UsageGlassTabs<T extends string>({
  value,
  options,
  ariaLabel,
  onChange,
}: {
  value: T;
  options: Array<{ value: T; label: string }>;
  ariaLabel: string;
  onChange: (next: T) => void;
}) {
  const groupId = useId();
  const capsuleRef = useRef<HTMLDivElement>(null);
  const buttonRefs = useRef<Array<HTMLButtonElement | null>>([]);
  useLiquidGlass(capsuleRef, { rim: "along", refract: true });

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
        aria-label={ariaLabel}
        className="token-glass-switcher inline-flex items-center gap-0.5 rounded-full p-0.5 text-[11.5px]"
      >
        {options.map((option, index) => {
          const active = option.value === value;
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
                  layoutId={`token-tabs-pill-${groupId}`}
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

export function UsageSourceLabel({ source }: { source: KnownSourceKey }) {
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
