import type { SettingsPayload } from "@/lib/types";
import { normalizeUsageModel } from "@/lib/usage-model";
import { usageSpeed } from "@/lib/usage-number";

export type UsagePayload = NonNullable<SettingsPayload["usage"]>;
export type UsageDay = UsagePayload["days"][number];
export type HourlyUsageBucket = NonNullable<UsagePayload["hourly_30d"]>[number];

export const SOURCE_KEYS = ["user", "api", "cron", "dream", "system"] as const;
export type KnownSourceKey = (typeof SOURCE_KEYS)[number] | "other";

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
  col: number;
  row: number;
}

export interface MonthAnchor {
  col: number;
  date: string;
}

export interface HeatmapGrid {
  weeks: number;
  columns: HeatmapCell[][];
  months: MonthAnchor[];
  windowTotal: number;
  activeDays: number;
  peakTokens: number;
  startDate: string;
  endDate: string;
}

export interface WeeklyBucket {
  startDate: string;
  endDate: string;
  totalTokens: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheObservedInputTokens: number;
  requests: number;
  failedRequests: number;
  activeDays: number;
  deltaRatio: number | null;
}

export interface CumulativePoint {
  date: string;
  dailyTokens: number;
  cumulativeTokens: number;
  requests: number;
}

export interface SourceShare {
  source: KnownSourceKey;
  tokens: number;
  requests: number;
  share: number;
}

export interface ModelLeaderboardRow {
  key: string;
  provider: string;
  label: string;
  totalTokens: number;
  share: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheObservedInputTokens: number;
  cacheHitRate: number | null;
  tokPerSec: number | null;
  ttftMs: number | null;
  requests: number;
  failedRequests: number;
}

export interface HourlyRhythmPoint {
  hour: number;
  totalTokens: number;
  interactiveTokens: number;
  backgroundTokens: number;
  requests: number;
  sources: Record<string, number>;
}

export interface HourlyRhythmSummary {
  hours: HourlyRhythmPoint[];
  peakHour: number | null;
  peakTokens: number;
  totalTokens: number;
  backgroundShare: number;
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

/** ISO weekday index: Monday = 0, Sunday = 6. */
function isoWeekday(isoDate: string): number {
  const day = new Date(`${isoDate}T00:00:00Z`).getUTCDay();
  return (day + 6) % 7;
}

export function tokenSegments(day?: UsageDay): number[] {
  if (!day) return [0, 0, 0, 0, 0, 0];
  const observed = day.cache_read_observed_input_tokens;
  const input = day.cache_miss_tokens !== undefined && day.cache_unknown_tokens !== undefined
    ? [day.cache_read_tokens, day.cache_write_tokens, day.cache_miss_tokens, day.cache_unknown_tokens]
    : [day.cache_read_tokens, 0, observed - day.cache_read_tokens, day.input_tokens - observed];
  return [
    ...input,
    day.output_tokens,
    Math.max(0, day.total_tokens - day.input_tokens - day.output_tokens),
  ];
}

export function buildDailyWindow(usage: UsagePayload | undefined, today: string, count: number): DailySlot[] {
  const byDate = new Map(usage?.days.map((day) => [day.date, day]));
  return Array.from({ length: count }, (_, index) => {
    const key = addUtcDays(today, -(count - 1) + index);
    return { date: key, usage: byDate.get(key) };
  });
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

export function buildHeatmapGrid(
  usage: UsagePayload | undefined,
  today: string,
  weeks: number,
): HeatmapGrid {
  const byDate = new Map(usage?.days.map((day) => [day.date, day]));
  const todayWeekday = isoWeekday(today);
  const currentWeekMonday = addUtcDays(today, -todayWeekday);
  const startMonday = addUtcDays(currentWeekMonday, -(weeks - 1) * 7);

  let peakTokens = 0;
  let windowTotal = 0;
  let activeDays = 0;
  const activeValues: number[] = [];

  const rawColumns: Array<Array<{ date: string; usage?: UsageDay; tokens: number; future: boolean }>> = [];
  for (let col = 0; col < weeks; col++) {
    const column: Array<{ date: string; usage?: UsageDay; tokens: number; future: boolean }> = [];
    for (let row = 0; row < 7; row++) {
      const date = addUtcDays(startMonday, col * 7 + row);
      const future = date > today;
      const dayUsage = future ? undefined : byDate.get(date);
      const tokens = dayUsage?.total_tokens ?? 0;
      if (!future && tokens > 0) {
        windowTotal += tokens;
        activeDays += 1;
        activeValues.push(tokens);
        if (tokens > peakTokens) peakTokens = tokens;
      }
      column.push({ date, usage: dayUsage, tokens, future });
    }
    rawColumns.push(column);
  }

  // Use a 94th-percentile reference ceiling when enough active days exist so single-day
  // spikes do not flatten everyday tonal gradation across the rest of the matrix.
  let scaleMax = peakTokens;
  if (activeValues.length >= 12) {
    activeValues.sort((a, b) => a - b);
    const p94 = activeValues[Math.min(activeValues.length - 1, Math.floor(activeValues.length * 0.94))] ?? peakTokens;
    scaleMax = Math.max(1, Math.min(peakTokens, p94 * 1.15));
  }

  const columns: HeatmapCell[][] = rawColumns.map((column, col) =>
    column.map((item, row) => ({
      date: item.date,
      usage: item.usage,
      tokens: item.tokens,
      level: item.future ? 0 : intensityLevel(item.tokens, scaleMax),
      future: item.future,
      isToday: item.date === today,
      col,
      row,
    })),
  );

  const months: MonthAnchor[] = [];
  let lastMonth = "";
  for (let col = 0; col < weeks; col++) {
    const column = columns[col];
    const firstOfMonth = column.find((cell) => !cell.future && cell.date.endsWith("-01"));
    if (firstOfMonth) {
      const monthKey = firstOfMonth.date.slice(0, 7);
      if (monthKey !== lastMonth) {
        months.push({ col, date: firstOfMonth.date });
        lastMonth = monthKey;
      }
    } else if (col === 0) {
      const firstDate = column[0].date;
      lastMonth = firstDate.slice(0, 7);
      months.push({ col: 0, date: firstDate });
    }
  }
  // Drop an initial partial-month label when the second month starts within 2 columns to avoid collisions.
  if (months.length >= 2 && months[1].col - months[0].col < 3) {
    months.shift();
  }

  return {
    weeks,
    columns,
    months,
    windowTotal,
    activeDays,
    peakTokens,
    startDate: startMonday,
    endDate: today,
  };
}

export function buildWeeklySeries(
  usage: UsagePayload | undefined,
  today: string,
  weeks: number,
): WeeklyBucket[] {
  const byDate = new Map(usage?.days.map((day) => [day.date, day]));
  const currentWeekMonday = addUtcDays(today, -isoWeekday(today));
  const startMonday = addUtcDays(currentWeekMonday, -(weeks - 1) * 7);
  const raw: Omit<WeeklyBucket, "deltaRatio">[] = [];

  for (let w = 0; w < weeks; w++) {
    const startDate = addUtcDays(startMonday, w * 7);
    const rawEnd = addUtcDays(startDate, 6);
    const endDate = rawEnd > today ? today : rawEnd;
    let totalTokens = 0;
    let inputTokens = 0;
    let outputTokens = 0;
    let cacheReadTokens = 0;
    let cacheObservedInputTokens = 0;
    let requests = 0;
    let failedRequests = 0;
    let activeDays = 0;
    for (let d = 0; d < 7; d++) {
      const date = addUtcDays(startDate, d);
      if (date > today) break;
      const entry = byDate.get(date);
      if (!entry) continue;
      totalTokens += entry.total_tokens;
      inputTokens += entry.input_tokens;
      outputTokens += entry.output_tokens;
      cacheReadTokens += entry.cache_read_tokens;
      cacheObservedInputTokens += entry.cache_read_observed_input_tokens;
      requests += entry.requests;
      failedRequests += entry.failed_requests ?? 0;
      if (entry.total_tokens > 0) activeDays += 1;
    }
    raw.push({
      startDate,
      endDate,
      totalTokens,
      inputTokens,
      outputTokens,
      cacheReadTokens,
      cacheObservedInputTokens,
      requests,
      failedRequests,
      activeDays,
    });
  }

  return raw.map((bucket, index) => {
    const prev = index > 0 ? raw[index - 1].totalTokens : 0;
    const deltaRatio = prev > 0 ? (bucket.totalTokens - prev) / prev : null;
    return { ...bucket, deltaRatio };
  });
}

export function buildCumulativeSeries(
  usage: UsagePayload | undefined,
  today: string,
  windowDays: number,
): CumulativePoint[] {
  const days = buildDailyWindow(usage, today, windowDays);
  let running = 0;
  return days.map((slot) => {
    const dailyTokens = slot.usage?.total_tokens ?? 0;
    running += dailyTokens;
    return {
      date: slot.date,
      dailyTokens,
      cumulativeTokens: running,
      requests: slot.usage?.requests ?? 0,
    };
  });
}

export function summarizeSources(days: DailySlot[]): SourceShare[] {
  const bySource = new Map<KnownSourceKey, { tokens: number; requests: number }>();
  let total = 0;
  for (const day of days) {
    const dayTotal = day.usage?.total_tokens ?? 0;
    total += dayTotal;
    let classified = 0;
    let classifiedRequests = 0;
    for (const [source, value] of Object.entries(day.usage?.sources ?? {})) {
      const key: KnownSourceKey = SOURCE_KEYS.some((known) => known === source)
        ? (source as KnownSourceKey)
        : "other";
      const existing = bySource.get(key) ?? { tokens: 0, requests: 0 };
      existing.tokens += value.total_tokens;
      existing.requests += value.requests;
      bySource.set(key, existing);
      classified += value.total_tokens;
      classifiedRequests += value.requests;
    }
    const remainder = Math.max(0, dayTotal - classified);
    if (remainder > 0) {
      const existing = bySource.get("other") ?? { tokens: 0, requests: 0 };
      existing.tokens += remainder;
      existing.requests += Math.max(0, (day.usage?.requests ?? 0) - classifiedRequests);
      bySource.set("other", existing);
    }
  }
  if (total <= 0) return [];
  return [...bySource.entries()]
    .filter(([, entry]) => entry.tokens > 0)
    .sort((a, b) => b[1].tokens - a[1].tokens)
    .map(([source, entry]) => ({
      source,
      tokens: entry.tokens,
      requests: entry.requests,
      share: entry.tokens / total,
    }));
}

export function summarizeModelLeaderboard(
  models?: UsagePayload["providers_30d"],
  modelDays?: UsagePayload["model_days_30d"],
): ModelLeaderboardRow[] {
  type Acc = {
    provider: string;
    label: string;
    totalTokens: number;
    inputTokens: number;
    outputTokens: number;
    cacheReadTokens: number;
    cacheObservedInputTokens: number;
    measuredOutputTokens: number;
    generationMs: number;
    ttftMs: number;
    timedRequests: number;
    requests: number;
    failedRequests: number;
  };
  const merged = new Map<string, Acc>();

  if (models?.length) {
    for (const row of models) {
      const label = normalizeUsageModel(row.provider, row.model);
      const key = JSON.stringify([row.provider, label]);
      const entry = merged.get(key) ?? {
        provider: row.provider,
        label,
        totalTokens: 0,
        inputTokens: 0,
        outputTokens: 0,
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
      entry.inputTokens += row.input_tokens ?? 0;
      entry.outputTokens += row.output_tokens ?? 0;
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
  } else if (modelDays?.length) {
    for (const row of modelDays) {
      if (row.total_tokens <= 0) continue;
      const label = normalizeUsageModel(row.provider, row.model);
      const key = JSON.stringify([row.provider, label]);
      const entry = merged.get(key) ?? {
        provider: row.provider,
        label,
        totalTokens: 0,
        inputTokens: 0,
        outputTokens: 0,
        cacheReadTokens: 0,
        cacheObservedInputTokens: 0,
        measuredOutputTokens: 0,
        generationMs: 0,
        ttftMs: 0,
        timedRequests: 0,
        requests: 0,
        failedRequests: 0,
      };
      entry.totalTokens += row.total_tokens;
      entry.measuredOutputTokens += row.measured_output_tokens ?? 0;
      entry.generationMs += row.generation_ms ?? 0;
      entry.ttftMs += row.ttft_ms ?? 0;
      entry.timedRequests += row.timed_requests ?? 0;
      entry.cacheReadTokens += row.cache_read_tokens ?? 0;
      entry.cacheObservedInputTokens += row.cache_read_observed_input_tokens ?? 0;
      merged.set(key, entry);
    }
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
    inputTokens: entry.inputTokens,
    outputTokens: entry.outputTokens,
    cacheReadTokens: entry.cacheReadTokens,
    cacheObservedInputTokens: entry.cacheObservedInputTokens,
    cacheHitRate: entry.cacheObservedInputTokens > 0
      ? entry.cacheReadTokens / entry.cacheObservedInputTokens
      : null,
    tokPerSec: usageSpeed(entry.measuredOutputTokens, entry.generationMs),
    ttftMs: entry.timedRequests > 0 ? entry.ttftMs / entry.timedRequests : null,
    requests: entry.requests,
    failedRequests: entry.failedRequests,
  }));
}

export function summarizeHourlyRhythm(hourly?: HourlyUsageBucket[]): HourlyRhythmSummary {
  const byHour = new Map((hourly ?? []).map((item) => [item.hour, item]));
  let totalTokens = 0;
  let totalBackground = 0;
  let peakTokens = 0;
  let peakHour: number | null = null;

  const hours: HourlyRhythmPoint[] = Array.from({ length: 24 }, (_, hour) => {
    const raw = byHour.get(hour);
    const sources = raw?.sources ?? {};
    const tokens = raw?.total_tokens ?? 0;
    const background = (sources.dream ?? 0) + (sources.cron ?? 0) + (sources.system ?? 0);
    const interactive = Math.max(0, tokens - background);
    totalTokens += tokens;
    totalBackground += background;
    if (tokens > peakTokens) {
      peakTokens = tokens;
      peakHour = hour;
    }
    return {
      hour,
      totalTokens: tokens,
      interactiveTokens: interactive,
      backgroundTokens: background,
      requests: raw?.requests ?? 0,
      sources,
    };
  });

  return {
    hours,
    peakHour,
    peakTokens,
    totalTokens,
    backgroundShare: totalTokens > 0 ? totalBackground / totalTokens : 0,
  };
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
