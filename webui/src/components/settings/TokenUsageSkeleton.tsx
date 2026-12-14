import { useTranslation } from "react-i18next";

import { SkeletonStatus } from "@/components/settings/shared/SkeletonStatus";
import { cn } from "@/lib/utils";

const BLOCK = "rounded bg-muted-foreground/20";
const SOFT_BLOCK = "rounded bg-muted-foreground/20 opacity-60";

const CHART_BAR_HEIGHTS = [
  26, 38, 32, 48, 42, 60, 36, 22, 34, 52,
  66, 58, 44, 72, 62, 46, 30, 42, 54, 78,
  68, 50, 38, 46, 60, 84, 70, 56, 44, 52,
];

const MODEL_ROWS = [
  { nameWidth: "w-32", barWidth: "84%", metaWidths: ["w-12", "w-14", "w-16"] },
  { nameWidth: "w-28", barWidth: "52%", metaWidths: ["w-14", "w-12", "w-14"] },
  { nameWidth: "w-24", barWidth: "28%", metaWidths: ["w-12", "w-14", "w-12"] },
];

const KPI_SPECS = [
  { labelWidth: "w-16", valueWidth: "w-20", metaWidth: "w-28", accentTrack: false },
  { labelWidth: "w-20", valueWidth: "w-16", metaWidth: "w-24", accentTrack: true },
  { labelWidth: "w-14", valueWidth: "w-16", metaWidth: "w-28", accentTrack: false },
];

const HEATMAP_WEEKS = 32;
const HEATMAP_ROWS = 7;

function heatmapCellClass(col: number, row: number): string {
  const hash = (col * 17 + row * 31 + (col % 5) * 7) % 11;
  if (hash < 2) return "bg-foreground/[0.11]";
  if (hash < 5) return "bg-foreground/[0.075]";
  return "bg-foreground/[0.045]";
}

export function TokenUsageHeatmapSkeletonContent() {
  return (
    <div className="select-none">
      <div className="token-heatmap-viewport overflow-x-auto pb-1 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
        <div
          className="grid min-w-[440px] gap-[3px] sm:gap-[4px]"
          style={{ gridTemplateColumns: `repeat(${HEATMAP_WEEKS}, minmax(0, 1fr))` }}
        >
          {Array.from({ length: HEATMAP_WEEKS }, (_, colIndex) => (
            <div key={colIndex} className="grid grid-rows-7 gap-[3px] sm:gap-[4px]">
              {Array.from({ length: HEATMAP_ROWS }, (_, rowIndex) => (
                <span
                  key={rowIndex}
                  className={cn("aspect-square w-full rounded-[3px]", heatmapCellClass(colIndex, rowIndex))}
                />
              ))}
            </div>
          ))}
        </div>

        <div className="mt-2.5 flex h-4 min-w-[440px] items-center justify-between pr-8">
          {Array.from({ length: 6 }, (_, index) => (
            <span key={index} className={cn(SOFT_BLOCK, "h-2.5 w-7")} />
          ))}
        </div>
      </div>

      <div className="mt-2 flex items-center justify-end gap-1.5">
        <span className={cn(SOFT_BLOCK, "h-2.5 w-6")} />
        {Array.from({ length: 6 }, (_, level) => (
          <span key={level} className="inline-block size-2.5 rounded-[2.5px] bg-foreground/[0.06]" />
        ))}
        <span className={cn(SOFT_BLOCK, "h-2.5 w-6")} />
      </div>
    </div>
  );
}

export function TokenUsageModelsBodySkeletonContent() {
  return (
    <div className="space-y-6">
      <div className="mt-2 select-none">
        <div className="relative pl-10">
          <div className="pointer-events-none absolute inset-y-0 left-0 flex w-8 flex-col justify-between py-0.5">
            <span className={cn(SOFT_BLOCK, "h-2.5 w-6")} />
            <span className={cn(SOFT_BLOCK, "h-2.5 w-5")} />
            <span className={cn(SOFT_BLOCK, "h-2.5 w-4")} />
          </div>
          <div className="relative h-[clamp(144px,22vh,200px)]">
            <div className="pointer-events-none absolute inset-x-0 top-0 border-t border-dashed border-foreground/10" />
            <div className="pointer-events-none absolute inset-x-0 top-1/2 border-t border-dashed border-foreground/10" />
            <div className="pointer-events-none absolute inset-x-0 bottom-0 border-t border-foreground/15" />
            <div className="relative grid h-full grid-cols-[repeat(30,minmax(0,1fr))] items-end gap-[3px]">
              {CHART_BAR_HEIGHTS.map((height, index) => (
                <span
                  key={index}
                  className="block w-full rounded-t-[4px] bg-muted-foreground/15"
                  style={{ height: `${height}%` }}
                />
              ))}
            </div>
          </div>
          <div className="mt-2 flex h-4 items-center justify-between">
            <span className={cn(SOFT_BLOCK, "h-2.5 w-10")} />
            <span className={cn(SOFT_BLOCK, "h-2.5 w-10")} />
            <span className={cn(SOFT_BLOCK, "h-2.5 w-10")} />
          </div>
        </div>

        <div className="mt-3.5 flex flex-wrap gap-1.5">
          <span className="h-5 w-20 rounded-full bg-foreground/[0.05]" />
          <span className="h-5 w-24 rounded-full bg-foreground/[0.05]" />
          <span className="h-5 w-16 rounded-full bg-foreground/[0.05]" />
        </div>
      </div>

      <div className="border-t token-glass-divider pt-5">
        <div className="pb-2">
          <div className={cn(BLOCK, "h-3.5 w-24")} />
        </div>
        <div className="divide-y token-glass-divider">
          {MODEL_ROWS.map((row, index) => (
            <div key={index} className="py-2.5">
              <div className="flex items-center justify-between gap-3">
                <div className="flex min-w-0 items-center gap-2">
                  <span className="size-2 shrink-0 rounded-full bg-muted-foreground/25" />
                  <span className={cn(BLOCK, "h-3.5", row.nameWidth)} />
                </div>
                <div className="flex shrink-0 items-center gap-2.5">
                  <span className={cn(BLOCK, "h-3 w-14")} />
                  <span className={cn(SOFT_BLOCK, "h-3 w-9")} />
                </div>
              </div>
              <div className="mt-2 pl-4">
                <div className="h-1 w-full overflow-hidden rounded-full bg-foreground/[0.06]">
                  <div className="h-full rounded-full bg-muted-foreground/20" style={{ width: row.barWidth }} />
                </div>
              </div>
              <div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1 pl-4">
                {row.metaWidths.map((width, metaIndex) => (
                  <span key={metaIndex} className={cn(SOFT_BLOCK, "h-2.5", width)} />
                ))}
              </div>
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}

export function TokenUsageModelsBodySkeleton({ animated = true }: { animated?: boolean }) {
  const { t } = useTranslation();
  if (!animated) {
    return (
      <div aria-hidden="true" data-usage-models-skeleton="static" className="opacity-75">
        <TokenUsageModelsBodySkeletonContent />
      </div>
    );
  }
  return (
    <SkeletonStatus
      label={t("settings.usage.loading", { defaultValue: "Loading token usage" })}
      className="select-none"
    >
      <div data-usage-models-skeleton="loading">
        <TokenUsageModelsBodySkeletonContent />
      </div>
    </SkeletonStatus>
  );
}

export function TokenUsageStudioSkeletonContent({
  includeActivityCard = true,
  state,
}: {
  includeActivityCard?: boolean;
  state?: "loading" | "static";
}) {
  return (
    <div
      data-usage-studio-skeleton={state}
      className="token-studio-root select-none space-y-4"
    >
      <div className="token-kpi-grid">
        {KPI_SPECS.map((kpi, index) => (
          <div
            key={index}
            className="token-glass-surface flex min-w-0 select-none flex-col justify-between gap-2.5 p-4 sm:p-5"
          >
            <div className={cn(BLOCK, "h-3", kpi.labelWidth)} />
            <div className="space-y-1.5">
              <div className={cn(BLOCK, "h-[22px]", kpi.valueWidth)} />
              {kpi.accentTrack && (
                <div className="h-1 w-full overflow-hidden rounded-full bg-foreground/[0.08]">
                  <div className="h-full w-2/5 rounded-full bg-muted-foreground/20" />
                </div>
              )}
              <div className={cn(SOFT_BLOCK, "h-3", kpi.metaWidth)} />
            </div>
          </div>
        ))}
      </div>

      <section className="token-glass-surface select-none space-y-5 p-5 sm:p-6">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className={cn(BLOCK, "h-4 w-28")} />
          <div className={cn(SOFT_BLOCK, "h-7 w-36 rounded-full")} />
        </div>
        <TokenUsageModelsBodySkeletonContent />
      </section>

      {includeActivityCard && (
        <section className="token-glass-surface select-none space-y-5 p-5 sm:p-6">
          <div className="flex items-center justify-between gap-3">
            <div className={cn(BLOCK, "h-4 w-24")} />
            <div className={cn(SOFT_BLOCK, "h-7 w-28 rounded-full")} />
          </div>
          <TokenUsageHeatmapSkeletonContent />
        </section>
      )}
    </div>
  );
}

export function TokenUsageStudioSkeleton({
  animated = true,
  includeActivityCard = true,
}: {
  animated?: boolean;
  includeActivityCard?: boolean;
}) {
  const { t } = useTranslation();
  if (!animated) {
    return (
      <div aria-hidden="true" className="opacity-75">
        <TokenUsageStudioSkeletonContent includeActivityCard={includeActivityCard} state="static" />
      </div>
    );
  }
  return (
    <SkeletonStatus
      label={t("settings.usage.loading", { defaultValue: "Loading token usage" })}
      className="select-none"
    >
      <TokenUsageStudioSkeletonContent includeActivityCard={includeActivityCard} state="loading" />
    </SkeletonStatus>
  );
}

export function TokenUsageCardSkeleton({
  title,
  animated = true,
  studio = false,
}: {
  title: string;
  animated?: boolean;
  studio?: boolean;
}) {
  const { t } = useTranslation();
  const pulseClass = animated ? "animate-pulse motion-reduce:animate-none" : "opacity-75";

  const body = (
    <div data-usage-card-skeleton={animated ? "loading" : "static"} className="space-y-5">
      <TokenUsageHeatmapSkeletonContent />
      {!studio && (
        <div className="space-y-3 border-t token-glass-divider pt-3.5">
          <div className="flex flex-wrap items-center gap-x-6 gap-y-2">
            <span className={cn(SOFT_BLOCK, "h-3.5 w-24")} />
            <span className={cn(SOFT_BLOCK, "h-3.5 w-28")} />
            <span className={cn(SOFT_BLOCK, "h-3.5 w-20")} />
          </div>
          <div className="space-y-2">
            <div className="h-[3px] w-full rounded-full bg-foreground/[0.08]" />
            <div className="flex flex-wrap gap-x-5 gap-y-1.5">
              <span className={cn(SOFT_BLOCK, "h-3 w-16")} />
              <span className={cn(SOFT_BLOCK, "h-3 w-20")} />
              <span className={cn(SOFT_BLOCK, "h-3 w-14")} />
            </div>
          </div>
        </div>
      )}
    </div>
  );

  return (
    <div className="space-y-5">
      <div className={cn("flex justify-between gap-3", studio ? "items-center" : "items-start")}>
        <div className="min-w-0">
          <h3 className="flex flex-wrap items-baseline gap-2 text-sm font-medium leading-5 text-foreground">
            {title}
          </h3>
          {!studio && (
            <div aria-hidden="true" className={cn("mt-2 flex h-9 items-center", pulseClass)}>
              <div className={cn(BLOCK, "h-7 w-24")} />
            </div>
          )}
        </div>
        <div aria-hidden="true" className={cn("flex items-center gap-2", pulseClass)}>
          <div className={cn(SOFT_BLOCK, "h-7 w-24 rounded-full")} />
        </div>
      </div>

      {animated ? (
        <SkeletonStatus
          label={t("settings.usage.loading", { defaultValue: "Loading token usage" })}
          className="select-none"
        >
          {body}
        </SkeletonStatus>
      ) : (
        <div aria-hidden="true" className="select-none opacity-75">
          {body}
        </div>
      )}
    </div>
  );
}
