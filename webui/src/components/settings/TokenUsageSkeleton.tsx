import type { ReactNode } from "react";
import { useTranslation } from "react-i18next";

import { bar, block, SkeletonStatus } from "@/components/settings/shared/SkeletonStatus";
import { usageLayout } from "@/components/settings/usage-chart";
import { cn } from "@/lib/utils";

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

function placeholderRow(layout: string, height: string, widths: string[], fill = `${block} opacity-60`) {
  return (
    <div className={layout}>
      {widths.map((width, index) => <span key={index} className={cn(fill, height, width)} />)}
    </div>
  );
}

function heatmapCell(col: number, row: number) {
  const hash = (col * 17 + row * 31 + (col % 5) * 7) % 11;
  const shade = hash < 2 ? "bg-foreground/[0.11]" : hash < 5 ? "bg-foreground/[0.075]" : "bg-foreground/[0.045]";
  return <span key={row} className={`aspect-square w-full rounded-[3px] ${shade}`} />;
}

function Heatmap() {
  const weeks = 32;
  const label = <span className={cn(block, "opacity-60 h-2.5 w-6")} />;
  return (
    <div className="select-none">
      <div className="token-heatmap-viewport overflow-x-auto pb-1 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
        <div className="grid min-w-[440px] gap-[3px] sm:gap-[4px]"
          style={{ gridTemplateColumns: `repeat(${weeks}, minmax(0, 1fr))` }}>
          {Array.from({ length: weeks }, (_, col) => (
            <div key={col} className="grid grid-rows-7 gap-[3px] sm:gap-[4px]">
              {Array.from({ length: 7 }, (_, row) => heatmapCell(col, row))}
            </div>
          ))}
        </div>
        {placeholderRow("mt-2.5 flex h-4 min-w-[440px] items-center justify-between pr-8", "h-2.5", Array(6).fill("w-7"))}
      </div>
      <div className="mt-2 flex items-center justify-end gap-1.5">
        {label}
        {Array.from({ length: 6 }, (_, level) => (
          <span key={level} className="inline-block size-2.5 rounded-[2.5px] bg-foreground/[0.06]" />
        ))}
        {label}
      </div>
    </div>
  );
}

function Models() {
  return (
    <div className="space-y-6">
      <div className="mt-2 select-none">
        <div className="relative pl-10">
          {placeholderRow("pointer-events-none absolute inset-y-0 left-0 flex w-8 flex-col justify-between py-0.5",
            "h-2.5", ["w-6", "w-5", "w-4"])}
          <div className={usageLayout.plot}>
            <div className="pointer-events-none absolute inset-x-0 top-0 border-t border-dashed border-foreground/10" />
            <div className="pointer-events-none absolute inset-x-0 top-1/2 border-t border-dashed border-foreground/10" />
            <div className="pointer-events-none absolute inset-x-0 bottom-0 border-t border-foreground/15" />
            <div className={`${usageLayout.columns} items-end`}>
              {CHART_BAR_HEIGHTS.map((height, index) => (
                <span key={index} style={{ height: `${height}%` }} className="block w-full rounded-t-[4px] bg-muted-foreground/15" />
              ))}
            </div>
          </div>
          {placeholderRow("mt-2 flex h-4 items-center justify-between", "h-2.5", Array(3).fill("w-10"))}
        </div>
        {placeholderRow(usageLayout.legend, "h-5", ["w-20", "w-24", "w-16"], "rounded-full bg-foreground/[0.05]")}
      </div>
      <div className="border-t token-glass-divider pt-5">
        {bar("h-3.5 w-24", "pb-2")}
        <div className="divide-y token-glass-divider">
          {MODEL_ROWS.map((row, index) => (
            <div key={index} className="py-2.5">
              <div className="flex items-center justify-between gap-3">
                <div className="flex min-w-0 items-center gap-2">
                  <span className="size-2 shrink-0 rounded-full bg-muted-foreground/25" />
                  <span className={cn(block, "h-3.5", row.nameWidth)} />
                </div>
                {placeholderRow("flex shrink-0 items-center gap-2.5", "h-3", ["w-14", "w-9 opacity-60"], block)}
              </div>
              <div className="mt-2 pl-4">
                <div className="h-1 w-full overflow-hidden rounded-full bg-foreground/[0.06]">
                  <div className="h-full rounded-full bg-muted-foreground/20" style={{ width: row.barWidth }} />
                </div>
              </div>
              {placeholderRow("mt-2 flex flex-wrap items-center gap-x-3 gap-y-1 pl-4", "h-2.5", row.metaWidths)}
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}

function kpi(label: string, value: string, meta: string, accent = false) {
  return (
    <div className="token-glass-surface flex min-w-0 select-none flex-col justify-between gap-2.5 p-4 sm:p-5">
      {bar(`h-3 ${label}`)}
      <div className="space-y-1.5">
        {bar(`h-[22px] ${value}`)}
        {accent && bar("h-full w-2/5 rounded-full", "h-1 w-full overflow-hidden rounded-full bg-foreground/[0.08]")}
        {bar(`h-3 opacity-60 ${meta}`)}
      </div>
    </div>
  );
}

function chart(id: "models" | "activity", title: string, control: string, body: ReactNode) {
  return (
    <section key={id} className={`${usageLayout.card} space-y-5`}>
      <div className={cn("flex items-center justify-between gap-3", id === "models" && "flex-wrap")}>
        {bar(`h-4 ${title}`)}
        {bar(`h-7 rounded-full opacity-60 ${control}`)}
      </div>
      {body}
    </section>
  );
}

type StudioProps = { includeActivityCard?: boolean; animated?: boolean };

export function TokenUsageStudioSkeletonContent({ includeActivityCard = true, animated = true }: StudioProps) {
  return (
    <div data-usage-studio-skeleton={animated ? "loading" : "static"} className="token-studio-root select-none space-y-4">
      <div className="token-kpi-grid">
        {kpi("w-16", "w-20", "w-28")}
        {kpi("w-20", "w-16", "w-24", true)}
        {kpi("w-14", "w-16", "w-28")}
      </div>
      {chart("models", "w-28", "w-36", <Models />)}
      {includeActivityCard && chart("activity", "w-24", "w-28", <Heatmap />)}
    </div>
  );
}

function UsageSkeleton({ animated = true, children, card }: { animated?: boolean; children: ReactNode; card?: boolean }) {
  const { t } = useTranslation();
  if (!animated) return <div aria-hidden="true" className={cn(card && "select-none", "opacity-75")}>{children}</div>;
  return (
    <SkeletonStatus label={t("settings.usage.loading", { defaultValue: "Loading token usage" })} className="select-none">
      {children}
    </SkeletonStatus>
  );
}

export function TokenUsageModelsBodySkeleton({ animated = true }: { animated?: boolean }) {
  const body = (
    <div data-usage-models-skeleton={animated ? "loading" : "static"} aria-hidden={!animated || undefined} className={animated ? undefined : "opacity-75"}>
      <Models />
    </div>
  );
  return animated ? <UsageSkeleton>{body}</UsageSkeleton> : body;
}

export function TokenUsageStudioSkeleton(props: StudioProps) {
  return <UsageSkeleton animated={props.animated}><TokenUsageStudioSkeletonContent {...props} /></UsageSkeleton>;
}

export function TokenUsageCardSkeleton({ title, animated = true, studio = false }: {
  title: string;
  animated?: boolean;
  studio?: boolean;
}) {
  const pulse = animated ? "animate-pulse motion-reduce:animate-none" : "opacity-75";
  return (
    <div className="space-y-5">
      <div className={cn("flex justify-between gap-3", studio ? "items-center" : "items-start")}>
        <div className="min-w-0">
          <h3 className="flex flex-wrap items-baseline gap-2 text-sm font-medium leading-5 text-foreground">{title}</h3>
          {!studio && (
            <div aria-hidden="true" className={cn("mt-2 flex h-9 items-center", pulse)}>
              {bar("h-7 w-24")}
            </div>
          )}
        </div>
        <div aria-hidden="true" className={cn("flex items-center gap-2", pulse)}>
          {bar("h-7 w-24 rounded-full opacity-60")}
        </div>
      </div>
      <UsageSkeleton animated={animated} card>
        <div data-usage-card-skeleton={animated ? "loading" : "static"} className="space-y-5">
          <Heatmap />
          {!studio && (
            <div className="space-y-3 border-t token-glass-divider pt-3.5">
              {placeholderRow("flex flex-wrap items-center gap-x-6 gap-y-2", "h-3.5", ["w-24", "w-28", "w-20"])}
              <div className="space-y-2">
                <div className="h-[3px] w-full rounded-full bg-foreground/[0.08]" />
                {placeholderRow(usageLayout.compactSources, "h-3", ["w-16", "w-20", "w-14"])}
              </div>
            </div>
          )}
        </div>
      </UsageSkeleton>
    </div>
  );
}
