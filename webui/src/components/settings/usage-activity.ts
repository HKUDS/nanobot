import type { SettingsPayload } from "@/lib/types";
import { normalizeUsageModel } from "@/lib/usage-model";
import { usageSpeed } from "@/lib/usage-number";

export type UsagePayload = NonNullable<SettingsPayload["usage"]>;
export type UsageDay = UsagePayload["days"][number];

export const SOURCE_KEYS = ["user", "api", "cron", "dream", "system"] as const;
export type KnownSourceKey = (typeof SOURCE_KEYS)[number] | "other";

export const USAGE_MODEL_COLORS = [
  "bg-[var(--usage-series-first)]",
  "bg-[var(--usage-series-second)]",
  "bg-[var(--content-link)]",
  "bg-[#f4a949] dark:bg-[#fbcb89]",
  "bg-[#50598e] dark:bg-[#c6c9e4]",
  "bg-[var(--code-comment)]",
] as const;

export const USAGE_SOURCE_COLORS: Record<KnownSourceKey, string> = {
  user: "bg-[var(--usage-series-first)] dark:bg-[var(--inline-reference-highlight)]",
  dream: "bg-[var(--content-link)]",
  cron: "bg-[var(--usage-series-second)] dark:bg-[var(--mcp-badge-fg)]",
  api: "bg-[#c6681b] dark:bg-[#fbcb89]",
  system: "bg-[var(--code-comment)]",
  other: "bg-foreground/25",
};

export interface DailySlot {
  date: string;
  usage?: UsageDay;
}

export interface HeatmapCell {
  date: string;
  usage?: UsageDay;
  tokens: number;
  level: 0 | 1 | 2 | 3 | 4 | 5;
  future: boolean;
  isToday: boolean;
}

export interface HeatmapGrid {
  weeks: number;
  columns: HeatmapCell[][];
  months: Array<{ col: number; date: string }>;
  windowTotal: number;
  peakTokens: number;
}

export interface WeeklyBucket {
  startDate: string;
  endDate: string;
  totalTokens: number;
  cacheReadTokens: number;
  cacheObservedInputTokens: number;
  requests: number;
  activeDays: number;
  deltaRatio: number | null;
}

export interface SourceShare {
  source: KnownSourceKey;
  tokens: number;
  share: number;
}

export interface ModelLeaderboardRow {
  key: string;
  provider: string;
  label: string;
  totalTokens: number;
  share: number;
  cacheHitRate: number | null;
  tokPerSec: number | null;
  ttftMs: number | null;
  requests: number;
  failedRequests: number;
}

export function todayInTimeZone(timeZone?: string): string {
  const now = new Date();
  if (timeZone) {
    try {
      const parts = new Intl.DateTimeFormat("en", {
        calendar: "gregory",
        numberingSystem: "latn",
        timeZone,
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
      }).formatToParts(now);
      const values = Object.fromEntries(parts.map(({ type, value }) => [type, value]));
      return `${values.year}-${values.month}-${values.day}`;
    } catch {
      // Unrecognized configured timezones fall back to UTC.
    }
  }
  return now.toISOString().slice(0, 10);
}

function addUtcDays(isoDate: string, delta: number): string {
  const date = new Date(`${isoDate}T00:00:00Z`);
  date.setUTCDate(date.getUTCDate() + delta);
  return date.toISOString().slice(0, 10);
}

function isoWeekday(isoDate: string): number {
  return (new Date(`${isoDate}T00:00:00Z`).getUTCDay() + 6) % 7;
}

export function tokenSegments(day?: UsageDay): number[] {
  if (!day) return [0, 0, 0, 0, 0, 0];
  const observed = day.cache_read_observed_input_tokens;
  const input = day.cache_miss_tokens !== undefined && day.cache_unknown_tokens !== undefined
    ? [day.cache_read_tokens, day.cache_write_tokens, day.cache_miss_tokens, day.cache_unknown_tokens]
    : [day.cache_read_tokens, 0, observed - day.cache_read_tokens, day.input_tokens - observed];
  return [...input, day.output_tokens, Math.max(0, day.total_tokens - day.input_tokens - day.output_tokens)];
}

export function buildDailyWindow(usage: UsagePayload | undefined, today: string, count: number): DailySlot[] {
  const byDate = new Map(usage?.days.map((day) => [day.date, day]));
  return Array.from({ length: count }, (_, index) => {
    const key = addUtcDays(today, -(count - 1) + index);
    return { date: key, usage: byDate.get(key) };
  });
}

export function summarizeWindowMetrics(usage: UsagePayload | undefined, days: DailySlot[]) {
  const total30d = days.reduce((sum, day) => sum + (day.usage?.total_tokens ?? 0), 0);
  const dailyAverage30d = total30d / Math.max(1, days.length);
  const total365d = usage?.total_tokens_365d ?? usage?.days.reduce((sum, day) => sum + day.total_tokens, 0) ?? 0;
  const cacheRead30d = usage?.cache_read_tokens_30d
    ?? days.reduce((sum, day) => sum + (day.usage?.cache_read_tokens ?? 0), 0);
  const cacheObserved30d = usage?.cache_read_observed_input_tokens_30d
    ?? days.reduce((sum, day) => sum + (day.usage?.cache_read_observed_input_tokens ?? 0), 0);
  const cacheHitRate = usage?.cache_read_rate_30d
    ?? (cacheObserved30d > 0 ? cacheRead30d / cacheObserved30d : null);
  const requests30d = usage?.requests_30d
    ?? days.reduce((sum, day) => sum + (day.usage?.requests ?? 0), 0);
  const failed30d = usage?.failed_requests_30d
    ?? days.reduce((sum, day) => sum + (day.usage?.failed_requests ?? 0), 0);
  const successRate = requests30d > 0 ? Math.max(0, (requests30d - failed30d) / requests30d) : null;
  const peakDay = Math.max(usage?.peak_day_tokens ?? 0, ...days.map((day) => day.usage?.total_tokens ?? 0));
  return {
    total30d,
    dailyAverage30d,
    total365d,
    cacheRead30d,
    cacheHitRate,
    requests30d,
    successRate,
    peakDay,
  };
}

function intensityLevel(tokens: number, scaleMax: number): 0 | 1 | 2 | 3 | 4 | 5 {
  if (tokens <= 0 || scaleMax <= 0) return 0;
  const perceptual = Math.pow(Math.min(1, tokens / scaleMax), 0.56);
  if (perceptual >= 0.88) return 5;
  if (perceptual >= 0.68) return 4;
  if (perceptual >= 0.46) return 3;
  if (perceptual >= 0.24) return 2;
  return 1;
}

export function buildHeatmapGrid(usage: UsagePayload | undefined, today: string, weeks: number): HeatmapGrid {
  const byDate = new Map(usage?.days.map((day) => [day.date, day]));
  const startMonday = addUtcDays(addUtcDays(today, -isoWeekday(today)), -(weeks - 1) * 7);

  let peakTokens = 0;
  let windowTotal = 0;
  const activeValues: number[] = [];

  const rawColumns = Array.from({ length: weeks }, (_, col) =>
    Array.from({ length: 7 }, (_, row) => {
      const date = addUtcDays(startMonday, col * 7 + row);
      const future = date > today;
      const dayUsage = future ? undefined : byDate.get(date);
      const tokens = dayUsage?.total_tokens ?? 0;
      if (!future && tokens > 0) {
        windowTotal += tokens;
        activeValues.push(tokens);
        if (tokens > peakTokens) peakTokens = tokens;
      }
      return { date, usage: dayUsage, tokens, future };
    }),
  );

  // Use a 94th-percentile ceiling when enough active days exist so outlier spikes do not flatten gradation.
  let scaleMax = peakTokens;
  if (activeValues.length >= 12) {
    activeValues.sort((a, b) => a - b);
    const p94 = activeValues[Math.min(activeValues.length - 1, Math.floor(activeValues.length * 0.94))] ?? peakTokens;
    scaleMax = Math.max(1, Math.min(peakTokens, p94 * 1.15));
  }

  const columns: HeatmapCell[][] = rawColumns.map((column) =>
    column.map((item) => ({
      ...item,
      level: item.future ? 0 : intensityLevel(item.tokens, scaleMax),
      isToday: item.date === today,
    })),
  );

  const months: Array<{ col: number; date: string }> = [];
  let lastMonth = "";
  for (let col = 0; col < weeks; col++) {
    const column = columns[col];
    const anchor = column.find((cell) => !cell.future && cell.date.endsWith("-01")) ?? (col === 0 ? column[0] : undefined);
    if (!anchor) continue;
    const monthKey = anchor.date.slice(0, 7);
    if (monthKey !== lastMonth) {
      months.push({ col, date: anchor.date });
      lastMonth = monthKey;
    }
  }
  if (months.length >= 2 && months[1].col - months[0].col < 3) months.shift();

  return { weeks, columns, months, windowTotal, peakTokens };
}

export function buildWeeklySeries(usage: UsagePayload | undefined, today: string, weeks: number): WeeklyBucket[] {
  const byDate = new Map(usage?.days.map((day) => [day.date, day]));
  const startMonday = addUtcDays(addUtcDays(today, -isoWeekday(today)), -(weeks - 1) * 7);
  const raw = Array.from({ length: weeks }, (_, weekIndex) => {
    const startDate = addUtcDays(startMonday, weekIndex * 7);
    const rawEnd = addUtcDays(startDate, 6);
    const endDate = rawEnd > today ? today : rawEnd;
    let totalTokens = 0;
    let cacheReadTokens = 0;
    let cacheObservedInputTokens = 0;
    let requests = 0;
    let activeDays = 0;
    for (let dayOffset = 0; dayOffset < 7; dayOffset++) {
      const date = addUtcDays(startDate, dayOffset);
      if (date > today) break;
      const entry = byDate.get(date);
      if (!entry) continue;
      totalTokens += entry.total_tokens;
      cacheReadTokens += entry.cache_read_tokens;
      cacheObservedInputTokens += entry.cache_read_observed_input_tokens;
      requests += entry.requests;
      if (entry.total_tokens > 0) activeDays += 1;
    }
    return { startDate, endDate, totalTokens, cacheReadTokens, cacheObservedInputTokens, requests, activeDays };
  });

  return raw.map((bucket, index) => {
    const prev = index > 0 ? raw[index - 1].totalTokens : 0;
    return { ...bucket, deltaRatio: prev > 0 ? (bucket.totalTokens - prev) / prev : null };
  });
}

export function summarizeSources(days: DailySlot[]): SourceShare[] {
  const bySource = new Map<KnownSourceKey, number>();
  let total = 0;
  for (const day of days) {
    const dayTotal = day.usage?.total_tokens ?? 0;
    total += dayTotal;
    let classified = 0;
    for (const [source, value] of Object.entries(day.usage?.sources ?? {})) {
      const key: KnownSourceKey = SOURCE_KEYS.some((known) => known === source)
        ? (source as KnownSourceKey)
        : "other";
      bySource.set(key, (bySource.get(key) ?? 0) + value.total_tokens);
      classified += value.total_tokens;
    }
    const remainder = Math.max(0, dayTotal - classified);
    if (remainder > 0) bySource.set("other", (bySource.get("other") ?? 0) + remainder);
  }
  if (total <= 0) return [];
  return [...bySource.entries()]
    .filter(([, tokens]) => tokens > 0)
    .sort((a, b) => b[1] - a[1])
    .map(([source, tokens]) => ({ source, tokens, share: tokens / total }));
}

type ModelTelemetryRow = {
  provider: string;
  model: string;
  total_tokens?: number;
  cache_read_tokens?: number;
  cache_read_observed_input_tokens?: number;
  measured_output_tokens?: number;
  generation_ms?: number;
  ttft_ms?: number;
  timed_requests?: number;
  requests?: number;
  failed_requests?: number;
};

export function summarizeModelLeaderboard(
  models?: UsagePayload["providers_30d"],
  modelDays?: UsagePayload["model_days_30d"],
): ModelLeaderboardRow[] {
  const sourceRows: ModelTelemetryRow[] = models?.length ? models : (modelDays ?? []);
  const merged = new Map<string, {
    provider: string;
    label: string;
    totalTokens: number;
    cacheReadTokens: number;
    cacheObservedInputTokens: number;
    measuredOutputTokens: number;
    generationMs: number;
    ttftMs: number;
    timedRequests: number;
    requests: number;
    failedRequests: number;
  }>();

  for (const row of sourceRows) {
    const label = normalizeUsageModel(row.provider, row.model);
    const key = JSON.stringify([row.provider, label]);
    const entry = merged.get(key) ?? {
      provider: row.provider,
      label,
      totalTokens: 0,
      cacheReadTokens: 0,
      cacheObservedInputTokens: 0,
      measuredOutputTokens: 0,
      generationMs: 0,
      ttftMs: 0,
      timedRequests: 0,
      requests: 0,
      failedRequests: 0,
    };
    entry.totalTokens += row.total_tokens ?? 0;
    entry.cacheReadTokens += row.cache_read_tokens ?? 0;
    entry.cacheObservedInputTokens += row.cache_read_observed_input_tokens ?? 0;
    entry.measuredOutputTokens += row.measured_output_tokens ?? 0;
    entry.generationMs += row.generation_ms ?? 0;
    entry.ttftMs += row.ttft_ms ?? 0;
    entry.timedRequests += row.timed_requests ?? 0;
    entry.requests += row.requests ?? 0;
    entry.failedRequests += row.failed_requests ?? 0;
    merged.set(key, entry);
  }

  const rows = [...merged.entries()]
    .filter(([, entry]) => entry.totalTokens > 0 || entry.requests > 0)
    .sort((a, b) => b[1].totalTokens - a[1].totalTokens);
  const grandTotal = rows.reduce((sum, [, entry]) => sum + entry.totalTokens, 0);

  return rows.map(([key, entry]) => ({
    key,
    provider: entry.provider,
    label: entry.label,
    totalTokens: entry.totalTokens,
    share: grandTotal > 0 ? entry.totalTokens / grandTotal : 0,
    cacheHitRate: entry.cacheObservedInputTokens > 0
      ? entry.cacheReadTokens / entry.cacheObservedInputTokens
      : null,
    tokPerSec: usageSpeed(entry.measuredOutputTokens, entry.generationMs),
    ttftMs: entry.timedRequests > 0 ? entry.ttftMs / entry.timedRequests : null,
    requests: entry.requests,
    failedRequests: entry.failedRequests,
  }));
}

export function formatMonthShort(isoDate: string, locale: string): string {
  try {
    return new Intl.DateTimeFormat(locale, { month: "short", timeZone: "UTC" }).format(
      new Date(`${isoDate}T00:00:00Z`),
    );
  } catch {
    return isoDate.slice(5, 7);
  }
}

export function formatSharePercent(share: number, percent: (value: number) => string): string {
  return share > 0 && share < 0.001 ? `<${percent(0.001)}` : percent(share);
}
