import type { SettingsPayload } from "@/lib/types";
import { normalizeUsageModel } from "@/lib/usage-model";
import { usageSpeed } from "@/lib/usage-number";

export type Usage = NonNullable<SettingsPayload["usage"]>;
type UsageDay = Usage["days"][number];
type Counters = Partial<Omit<UsageDay, "date" | "sources">>;

const SOURCE_KEYS = ["user", "api", "cron", "dream", "system"] as const;
export type KnownSourceKey = (typeof SOURCE_KEYS)[number] | "other";

export const USAGE_PALETTE = {
  orange: "bg-[var(--token-bar-primary)]",
  indigo: "bg-[var(--usage-series-second)] dark:bg-[var(--mcp-badge-fg)]",
  teal: "bg-[var(--content-link)]",
  umber: "bg-[var(--code-property)]",
  gray: "bg-[var(--token-bar-muted)]",
  ink: "bg-foreground",
} as const;

export const USAGE_MODEL_COLORS = [
  USAGE_PALETTE.orange, USAGE_PALETTE.indigo, USAGE_PALETTE.teal,
  USAGE_PALETTE.umber, USAGE_PALETTE.gray, USAGE_PALETTE.ink,
] as const;

export const USAGE_SOURCE_COLORS: Record<KnownSourceKey, string> = {
  user: USAGE_PALETTE.orange,
  api: USAGE_PALETTE.teal,
  cron: USAGE_PALETTE.indigo,
  dream: USAGE_PALETTE.umber,
  system: USAGE_PALETTE.gray,
  other: USAGE_PALETTE.ink,
};

export interface DailySlot {
  date: string;
  usage?: UsageDay;
}

export interface HeatmapCell extends DailySlot {
  tokens: number;
  level: 0 | 1 | 2 | 3 | 4 | 5;
  future: boolean;
  isToday: boolean;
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

export function tokenSegments(day?: UsageDay): number[] {
  if (!day) return [0, 0, 0, 0, 0, 0];
  const observed = day.cache_read_observed_input_tokens;
  const input = day.cache_miss_tokens !== undefined && day.cache_unknown_tokens !== undefined
    ? [day.cache_read_tokens, day.cache_write_tokens, day.cache_miss_tokens, day.cache_unknown_tokens]
    : [day.cache_read_tokens, 0, observed - day.cache_read_tokens, day.input_tokens - observed];
  return [...input, day.output_tokens, Math.max(0, day.total_tokens - day.input_tokens - day.output_tokens)];
}

export function buildDailyWindow(usage: Usage | undefined, today: string, count: number): DailySlot[] {
  const byDate = new Map(usage?.days.map((day) => [day.date, day]));
  return Array.from({ length: count }, (_, index) => {
    const date = addUtcDays(today, index - (count - 1));
    return { date, usage: byDate.get(date) };
  });
}

function sum(rows: (Counters | undefined)[], field: keyof Counters) {
  return rows.reduce((total, row) => total + (row?.[field] ?? 0), 0);
}

export function summarizeWindowMetrics(usage: Usage | undefined, days: DailySlot[]) {
  const rows = days.map((day) => day.usage);
  const total30d = sum(rows, "total_tokens");
  const cacheRead30d = usage?.cache_read_tokens_30d ?? sum(rows, "cache_read_tokens");
  const observed = usage?.cache_read_observed_input_tokens_30d ?? sum(rows, "cache_read_observed_input_tokens");
  const requests30d = usage?.requests_30d ?? sum(rows, "requests");
  const failed = usage?.failed_requests_30d ?? sum(rows, "failed_requests");
  return {
    total30d,
    dailyAverage30d: total30d / Math.max(1, days.length),
    total365d: usage?.total_tokens_365d ?? sum(usage?.days ?? [], "total_tokens"),
    cacheRead30d,
    cacheHitRate: usage?.cache_read_rate_30d ?? (observed > 0 ? cacheRead30d / observed : null),
    requests30d,
    successRate: requests30d > 0 ? Math.max(0, (requests30d - failed) / requests30d) : null,
    peakDay: Math.max(usage?.peak_day_tokens ?? 0, ...rows.map((row) => row?.total_tokens ?? 0)),
  };
}

function intensityLevel(tokens: number, scaleMax: number): HeatmapCell["level"] {
  if (tokens <= 0 || scaleMax <= 0) return 0;
  const perceptual = Math.pow(Math.min(1, tokens / scaleMax), 0.56);
  if (perceptual >= 0.88) return 5;
  if (perceptual >= 0.68) return 4;
  if (perceptual >= 0.46) return 3;
  if (perceptual >= 0.24) return 2;
  return 1;
}

function calendarWeeks(usage: Usage | undefined, today: string, weeks: number) {
  const weekday = (new Date(`${today}T00:00:00Z`).getUTCDay() + 6) % 7;
  const days = buildDailyWindow(usage, today, weeks * 7 - (6 - weekday));
  for (let offset = 1; offset <= 6 - weekday; offset++) {
    days.push({ date: addUtcDays(today, offset) });
  }
  return Array.from({ length: weeks }, (_, index) => days.slice(index * 7, (index + 1) * 7));
}

export function buildHeatmapGrid(usage: Usage | undefined, today: string, weeks: number) {
  const calendar = calendarWeeks(usage, today, weeks);
  const active = calendar.flat().map((day) => day.usage?.total_tokens ?? 0).filter((value) => value > 0);
  const windowTotal = active.reduce((total, value) => total + value, 0);
  const peakTokens = Math.max(0, ...active);
  let scaleMax = peakTokens;
  if (active.length >= 12) {
    active.sort((a, b) => a - b);
    const p94 = active[Math.floor(active.length * 0.94)];
    scaleMax = Math.max(1, Math.min(peakTokens, p94 * 1.15));
  }

  const months: Array<{ col: number; date: string }> = [];
  const columns = calendar.map((week, col) => {
    const first = week.find((day) => day.date <= today && day.date.endsWith("-01"));
    if (first || col === 0) months.push({ col, date: (first ?? week[0]).date });
    return week.map(({ date, usage }) => {
      const tokens = usage?.total_tokens ?? 0;
      return { date, usage, tokens, future: date > today, isToday: date === today, level: intensityLevel(tokens, scaleMax) };
    });
  });
  if (months.length >= 2 && months[1].col < 3) months.shift();
  return { weeks, columns, months, windowTotal, peakTokens };
}

export function buildWeeklySeries(usage: Usage | undefined, today: string, weeks: number) {
  let previous = 0;
  return calendarWeeks(usage, today, weeks).map((week) => {
    const rows = week.map((day) => day.usage);
    const totalTokens = sum(rows, "total_tokens");
    const deltaRatio = previous > 0 ? (totalTokens - previous) / previous : null;
    previous = totalTokens;
    return {
      startDate: week[0].date,
      endDate: week[6].date > today ? today : week[6].date,
      totalTokens,
      cacheReadTokens: sum(rows, "cache_read_tokens"),
      cacheObservedInputTokens: sum(rows, "cache_read_observed_input_tokens"),
      requests: sum(rows, "requests"),
      activeDays: rows.filter((row) => (row?.total_tokens ?? 0) > 0).length,
      deltaRatio,
    };
  });
}

export type WeeklyBucket = ReturnType<typeof buildWeeklySeries>[number];

export function summarizeSources(days: DailySlot[]) {
  const bySource = new Map<KnownSourceKey, number>();
  let total = 0;
  for (const day of days) {
    const dayTotal = day.usage?.total_tokens ?? 0;
    total += dayTotal;
    let classified = 0;
    for (const [source, value] of Object.entries(day.usage?.sources ?? {})) {
      const key = SOURCE_KEYS.find((known) => known === source) ?? "other";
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

type ModelRecord = Counters & { provider: string; model: string };

function groupModels(rows: ModelRecord[]) {
  const groups = new Map<string, { provider: string; label: string; rows: ModelRecord[] }>();
  for (const row of rows) {
    const label = normalizeUsageModel(row.provider, row.model);
    const key = JSON.stringify([row.provider, label]);
    const group = groups.get(key);
    if (group) group.rows.push(row);
    else groups.set(key, { provider: row.provider, label, rows: [row] });
  }
  return [...groups].map(([key, { provider, label, rows }]) => {
    const observed = sum(rows, "cache_read_observed_input_tokens");
    const timed = sum(rows, "timed_requests");
    return {
      key, provider, label,
      totalTokens: sum(rows, "total_tokens"),
      cacheHitRate: observed > 0 ? sum(rows, "cache_read_tokens") / observed : null,
      tokPerSec: usageSpeed(sum(rows, "measured_output_tokens"), sum(rows, "generation_ms")),
      ttftMs: timed > 0 ? sum(rows, "ttft_ms") / timed : null,
      requests: sum(rows, "requests"),
      failedRequests: sum(rows, "failed_requests"),
    };
  });
}

export function summarizeModelLeaderboard(models?: Usage["providers_30d"], modelDays?: Usage["model_days_30d"]) {
  const rows = groupModels(models?.length ? models : modelDays ?? [])
    .filter((row) => row.totalTokens > 0 || row.requests > 0)
    .sort((a, b) => b.totalTokens - a.totalTokens);
  const total = rows.reduce((sum, row) => sum + row.totalTokens, 0);
  return rows.map((row) => ({ ...row, share: total > 0 ? row.totalTokens / total : 0 }));
}

export function modelTrend(days: DailySlot[], modelDays: NonNullable<Usage["model_days_30d"]>, models?: Usage["providers_30d"]) {
  const daily = new Map(days.map(({ date }) => [date, new Array<ModelRecord>()]));
  const active = modelDays.filter((row) => row.total_tokens > 0 && daily.has(row.date));
  for (const row of active) daily.get(row.date)?.push(row);
  const providers = new Map(groupModels(models ?? []).map((row) => [row.key, row.cacheHitRate]));
  const series = summarizeModelLeaderboard(undefined, active).slice(0, 5);
  const columns = !series.length ? [] : days.map((day) => {
    const byModel = new Map(groupModels(daily.get(day.date) ?? []).map((row) => [row.key, row]));
    const stats = series.map(({ key }) => byModel.get(key));
    const values = stats.map((row) => row?.totalTokens ?? 0);
    const total = day.usage?.total_tokens ?? 0;
    values.push(Math.max(0, total - values.reduce((sum, value) => sum + value, 0)));
    return { ...day, values, stats };
  });
  return { series, columns, providers };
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

const REFERENCE_MONDAY_UTC = Date.UTC(2026, 0, 5);
const DAY_MS = 86_400_000;
const FALLBACK_WEEKDAYS = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"] as const;

export function formatWeekdayShort(mondayOffset: number, locale: string): string {
  try {
    return new Intl.DateTimeFormat(locale, { weekday: "short", timeZone: "UTC" }).format(
      new Date(REFERENCE_MONDAY_UTC + mondayOffset * DAY_MS),
    );
  } catch {
    return FALLBACK_WEEKDAYS[mondayOffset] ?? "";
  }
}

export function formatSharePercent(share: number, percent: (value: number) => string): string {
  return share > 0 && share < 0.001 ? `<${percent(0.001)}` : percent(share);
}
