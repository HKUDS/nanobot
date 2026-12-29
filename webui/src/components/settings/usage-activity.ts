import type { SettingsPayload } from "@/lib/types";
import { normalizeUsageModel } from "@/lib/usage-model";
import { usageSpeed } from "@/lib/usage-number";
export type Usage = NonNullable<SettingsPayload["usage"]>;
type UsageDay = Usage["days"][number];
type Counters = Partial<Omit<UsageDay, "date" | "sources">>;
const SOURCE_KEYS = ["user", "api", "cron", "dream", "system"] as const;
export type KnownSourceKey = (typeof SOURCE_KEYS)[number] | "other";
export const USAGE_MODEL_COLORS = [
  "bg-[var(--usage-series-first)]", "bg-[var(--usage-series-second)]", "bg-[var(--content-link)]",
  "bg-[#f4a949] dark:bg-[#fbcb89]", "bg-[#50598e] dark:bg-[#c6c9e4]", "bg-[var(--code-comment)]",
] as const;
export const USAGE_SOURCE_COLORS: Record<KnownSourceKey, string> = {
  user: "bg-[var(--usage-series-first)] dark:bg-[var(--inline-reference-highlight)]",
  dream: "bg-[var(--content-link)]", cron: "bg-[var(--usage-series-second)] dark:bg-[var(--mcp-badge-fg)]",
  api: "bg-[#c6681b] dark:bg-[#fbcb89]", system: "bg-[var(--code-comment)]", other: "bg-foreground/25",
};
export interface DailySlot { date: string; usage?: UsageDay }
export interface HeatmapCell extends DailySlot {
  tokens: number; level: 0 | 1 | 2 | 3 | 4 | 5; future: boolean; isToday: boolean;
}
const addUtcDays = (isoDate: string, delta: number) => {
  const d = new Date(`${isoDate}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + delta);
  return d.toISOString().slice(0, 10);
};
const sum = (rows: (Counters | undefined)[], field: keyof Counters) => rows.reduce((t, r) => t + (r?.[field] ?? 0), 0);
export function todayInTimeZone(timeZone?: string): string {
  const now = new Date();
  if (timeZone) {
    try {
      const parts = new Intl.DateTimeFormat("en", {
        calendar: "gregory", numberingSystem: "latn", timeZone, year: "numeric", month: "2-digit", day: "2-digit",
      }).formatToParts(now);
      const v = Object.fromEntries(parts.map(({ type, value }) => [type, value]));
      return `${v.year}-${v.month}-${v.day}`;
    } catch { /* Unrecognized configured timezones fall back to UTC. */ }
  }
  return now.toISOString().slice(0, 10);
}
export function tokenSegments(day?: UsageDay): number[] {
  if (!day) return [0, 0, 0, 0, 0, 0];
  const obs = day.cache_read_observed_input_tokens;
  const input = day.cache_miss_tokens !== undefined && day.cache_unknown_tokens !== undefined
    ? [day.cache_read_tokens, day.cache_write_tokens, day.cache_miss_tokens, day.cache_unknown_tokens]
    : [day.cache_read_tokens, 0, obs - day.cache_read_tokens, day.input_tokens - obs];
  return [...input, day.output_tokens, Math.max(0, day.total_tokens - day.input_tokens - day.output_tokens)];
}
export function buildDailyWindow(usage: Usage | undefined, today: string, count: number): DailySlot[] {
  const byDate = new Map(usage?.days.map(d => [d.date, d]));
  return Array.from({ length: count }, (_, i) => {
    const date = addUtcDays(today, i - (count - 1));
    return { date, usage: byDate.get(date) };
  });
}
export function summarizeWindowMetrics(usage: Usage | undefined, days: DailySlot[]) {
  const rows = days.map(d => d.usage);
  const total30d = sum(rows, "total_tokens");
  const cacheRead30d = usage?.cache_read_tokens_30d ?? sum(rows, "cache_read_tokens");
  const observed = usage?.cache_read_observed_input_tokens_30d ?? sum(rows, "cache_read_observed_input_tokens");
  const requests30d = usage?.requests_30d ?? sum(rows, "requests");
  const failed = usage?.failed_requests_30d ?? sum(rows, "failed_requests");
  return {
    total30d, dailyAverage30d: total30d / Math.max(1, days.length),
    total365d: usage?.total_tokens_365d ?? sum(usage?.days ?? [], "total_tokens"), cacheRead30d,
    cacheHitRate: usage?.cache_read_rate_30d ?? (observed > 0 ? cacheRead30d / observed : null), requests30d,
    successRate: requests30d > 0 ? Math.max(0, (requests30d - failed) / requests30d) : null,
    peakDay: Math.max(usage?.peak_day_tokens ?? 0, ...rows.map(r => r?.total_tokens ?? 0)),
  };
}
function intensityLevel(tokens: number, scaleMax: number): HeatmapCell["level"] {
  if (tokens <= 0 || scaleMax <= 0) return 0;
  const p = Math.pow(Math.min(1, tokens / scaleMax), 0.56);
  return p >= 0.88 ? 5 : p >= 0.68 ? 4 : p >= 0.46 ? 3 : p >= 0.24 ? 2 : 1;
}
function calendarWeeks(usage: Usage | undefined, today: string, weeks: number) {
  const weekday = (new Date(`${today}T00:00:00Z`).getUTCDay() + 6) % 7;
  const days = buildDailyWindow(usage, today, weeks * 7 - (6 - weekday));
  for (let o = 1; o <= 6 - weekday; o++) days.push({ date: addUtcDays(today, o) });
  return Array.from({ length: weeks }, (_, i) => days.slice(i * 7, (i + 1) * 7));
}
export function buildHeatmapGrid(usage: Usage | undefined, today: string, weeks: number) {
  const calendar = calendarWeeks(usage, today, weeks);
  const active = calendar.flat().map(d => d.usage?.total_tokens ?? 0).filter(v => v > 0);
  const windowTotal = active.reduce((t, v) => t + v, 0);
  const peakTokens = Math.max(0, ...active);
  let scaleMax = peakTokens;
  if (active.length >= 12) {
    active.sort((a, b) => a - b);
    scaleMax = Math.max(1, Math.min(peakTokens, active[Math.floor(active.length * 0.94)] * 1.15));
  }
  const months: Array<{ col: number; date: string }> = [];
  const columns = calendar.map((week, col) => {
    const first = week.find(d => d.date <= today && d.date.endsWith("-01"));
    if (first || col === 0) months.push({ col, date: (first ?? week[0]).date });
    return week.map(({ date, usage: day }) => {
      const tokens = day?.total_tokens ?? 0;
      return { date, usage: day, tokens, future: date > today, isToday: date === today, level: intensityLevel(tokens, scaleMax) };
    });
  });
  if (months.length >= 2 && months[1].col < 3) months.shift();
  return { weeks, columns, months, windowTotal, peakTokens };
}
export function buildWeeklySeries(usage: Usage | undefined, today: string, weeks: number) {
  let previous = 0;
  return calendarWeeks(usage, today, weeks).map(week => {
    const rows = week.map(d => d.usage);
    const totalTokens = sum(rows, "total_tokens");
    const deltaRatio = previous > 0 ? (totalTokens - previous) / previous : null;
    previous = totalTokens;
    return {
      startDate: week[0].date, endDate: week[6].date > today ? today : week[6].date, totalTokens,
      cacheReadTokens: sum(rows, "cache_read_tokens"),
      cacheObservedInputTokens: sum(rows, "cache_read_observed_input_tokens"), requests: sum(rows, "requests"),
      activeDays: rows.filter(r => (r?.total_tokens ?? 0) > 0).length, deltaRatio,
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
      const key = SOURCE_KEYS.find(k => k === source) ?? "other";
      bySource.set(key, (bySource.get(key) ?? 0) + value.total_tokens);
      classified += value.total_tokens;
    }
    const rem = Math.max(0, dayTotal - classified);
    if (rem > 0) bySource.set("other", (bySource.get("other") ?? 0) + rem);
  }
  return total <= 0 ? [] : [...bySource.entries()].filter(([, v]) => v > 0).sort((a, b) => b[1] - a[1])
    .map(([source, tokens]) => ({ source, tokens, share: tokens / total }));
}
type ModelRecord = Counters & { provider: string; model: string };
function groupModels(rows: ModelRecord[]) {
  const groups = new Map<string, { provider: string; label: string; rows: ModelRecord[] }>();
  for (const row of rows) {
    const label = normalizeUsageModel(row.provider, row.model);
    const key = JSON.stringify([row.provider, label]);
    const g = groups.get(key);
    if (g) g.rows.push(row); else groups.set(key, { provider: row.provider, label, rows: [row] });
  }
  return [...groups].map(([key, { provider, label, rows: list }]) => {
    const obs = sum(list, "cache_read_observed_input_tokens");
    const timed = sum(list, "timed_requests");
    return {
      key, provider, label, totalTokens: sum(list, "total_tokens"),
      cacheHitRate: obs > 0 ? sum(list, "cache_read_tokens") / obs : null,
      tokPerSec: usageSpeed(sum(list, "measured_output_tokens"), sum(list, "generation_ms")),
      ttftMs: timed > 0 ? sum(list, "ttft_ms") / timed : null,
      requests: sum(list, "requests"), failedRequests: sum(list, "failed_requests"),
    };
  });
}
export function summarizeModelLeaderboard(models?: Usage["providers_30d"], modelDays?: Usage["model_days_30d"]) {
  const rows = groupModels(models?.length ? models : modelDays ?? [])
    .filter(r => r.totalTokens > 0 || r.requests > 0).sort((a, b) => b.totalTokens - a.totalTokens);
  const total = rows.reduce((s, r) => s + r.totalTokens, 0);
  return rows.map(r => ({ ...r, share: total > 0 ? r.totalTokens / total : 0 }));
}
export function modelTrend(days: DailySlot[], modelDays: NonNullable<Usage["model_days_30d"]>, models?: Usage["providers_30d"]) {
  const daily = new Map(days.map(({ date }) => [date, new Array<ModelRecord>()]));
  const active = modelDays.filter(r => r.total_tokens > 0 && daily.has(r.date));
  for (const row of active) daily.get(row.date)?.push(row);
  const providers = new Map(groupModels(models ?? []).map(r => [r.key, r.cacheHitRate]));
  const series = summarizeModelLeaderboard(undefined, active).slice(0, 5);
  const columns = !series.length ? [] : days.map(day => {
    const byModel = new Map(groupModels(daily.get(day.date) ?? []).map(r => [r.key, r]));
    const stats = series.map(({ key }) => byModel.get(key));
    const values = stats.map(r => r?.totalTokens ?? 0);
    values.push(Math.max(0, (day.usage?.total_tokens ?? 0) - values.reduce((s, v) => s + v, 0)));
    return { ...day, values, stats };
  });
  return { series, columns, providers };
}
export function formatMonthShort(isoDate: string, locale: string): string {
  try { return new Intl.DateTimeFormat(locale, { month: "short", timeZone: "UTC" }).format(new Date(`${isoDate}T00:00:00Z`)); }
  catch { return isoDate.slice(5, 7); }
}
export function formatSharePercent(share: number, percent: (value: number) => string): string {
  return share > 0 && share < 0.001 ? `<${percent(0.001)}` : percent(share);
}
