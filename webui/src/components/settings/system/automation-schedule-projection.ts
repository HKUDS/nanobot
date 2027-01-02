import type { SessionAutomationJob } from "@/lib/types";

type LocaleWithWeekInfo = Intl.Locale & {
  getWeekInfo?: () => { firstDay?: number };
  weekInfo?: { firstDay?: number };
};

const SUNDAY_FIRST_REGIONS = new Set([
  "US", "CA", "JP", "KR", "TW", "HK", "MO", "IL", "BR", "ID", "MX", "PH", "SA", "TH", "ZA",
]);
const SUNDAY_FIRST_LANGUAGES = new Set(["ja", "ko", "he", "iw", "id"]);

export function firstDayOfWeek(locale: string): number {
  try {
    const info = new Intl.Locale(locale) as LocaleWithWeekInfo;
    const lang = info.language.toLowerCase();
    const region = info.region?.toUpperCase();
    if (lang === "zh" && (region === "CN" || region === "SG")) return 1;
    if (lang === "zh" && (region === "TW" || region === "HK" || region === "MO")) return 0;
    const weekInfo = typeof info.getWeekInfo === "function" ? info.getWeekInfo() : info.weekInfo;
    if (weekInfo?.firstDay && weekInfo.firstDay >= 1 && weekInfo.firstDay <= 7) {
      return weekInfo.firstDay % 7;
    }
    if (region) return SUNDAY_FIRST_REGIONS.has(region) ? 0 : 1;
    if (lang === "en" || SUNDAY_FIRST_LANGUAGES.has(lang)) return 0;
  } catch {
    const lower = locale.toLowerCase();
    if (lower.startsWith("zh-cn") || lower.startsWith("zh-sg") || lower.startsWith("zh-hans")) return 1;
    if (
      lower === "en"
      || lower.startsWith("en-us")
      || lower.startsWith("zh-tw")
      || lower.startsWith("zh-hk")
      || lower.startsWith("pt-br")
      || /^(?:ja|ko|he|iw|id)(?:-|$)/.test(lower)
    ) {
      return 0;
    }
  }
  return 1;
}

const VALID_TZ_CACHE = new Map<string, boolean>();
const WALL_FORMATTER_CACHE = new Map<string, Intl.DateTimeFormat>();

export function getLocalTimeZone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
  } catch {
    return "UTC";
  }
}

export function resolveValidTimeZone(tz?: string | null): string | undefined {
  const trimmed = tz?.trim();
  if (!trimmed) return undefined;
  const cached = VALID_TZ_CACHE.get(trimmed);
  if (cached !== undefined) return cached ? trimmed : undefined;
  try {
    new Intl.DateTimeFormat("en", { timeZone: trimmed });
    if (VALID_TZ_CACHE.size > 128) VALID_TZ_CACHE.clear();
    VALID_TZ_CACHE.set(trimmed, true);
    return trimmed;
  } catch {
    if (VALID_TZ_CACHE.size > 128) VALID_TZ_CACHE.clear();
    VALID_TZ_CACHE.set(trimmed, false);
    return undefined;
  }
}

function getWallFormatter(timeZone: string): Intl.DateTimeFormat {
  const cached = WALL_FORMATTER_CACHE.get(timeZone);
  if (cached) return cached;
  const formatter = new Intl.DateTimeFormat("en-US", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
  });
  if (WALL_FORMATTER_CACHE.size > 64) WALL_FORMATTER_CACHE.clear();
  WALL_FORMATTER_CACHE.set(timeZone, formatter);
  return formatter;
}

export interface WallClockParts {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
}

export function wallClockParts(ms: number, timeZone: string): WallClockParts {
  const parts = getWallFormatter(timeZone).formatToParts(ms);
  let year = 0;
  let month = 0;
  let day = 0;
  let hour = 0;
  let minute = 0;
  let second = 0;
  for (const part of parts) {
    if (part.type === "year") year = Number(part.value);
    else if (part.type === "month") month = Number(part.value);
    else if (part.type === "day") day = Number(part.value);
    else if (part.type === "hour") hour = Number(part.value);
    else if (part.type === "minute") minute = Number(part.value);
    else if (part.type === "second") second = Number(part.value);
  }
  if (hour === 24) hour = 0;
  return { year, month, day, hour, minute, second };
}

export function formatDateKey(year: number, month: number, day: number): string {
  return `${String(year).padStart(4, "0")}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
}

export function dateKeyInTimeZone(ms: number, timeZone: string): string {
  const { year, month, day } = wallClockParts(ms, timeZone);
  return formatDateKey(year, month, day);
}

export function formatDateTimeInputInTimeZone(ms: number, timeZone?: string): string {
  if (!Number.isFinite(ms)) return "";
  const tz = resolveValidTimeZone(timeZone);
  if (!tz) {
    const date = new Date(ms);
    if (!Number.isFinite(date.getTime())) return "";
    const local = new Date(ms - date.getTimezoneOffset() * 60_000);
    return local.toISOString().slice(0, 16);
  }
  const { year, month, day, hour, minute } = wallClockParts(ms, tz);
  return `${formatDateKey(year, month, day)}T${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")}`;
}

export function zonedWallTimeToUtcMs(
  year: number,
  month: number,
  day: number,
  hour: number,
  minute: number,
  timeZone: string,
): number | null {
  const targetAsUtc = Date.UTC(year, month - 1, day, hour, minute, 0, 0);
  let guess = targetAsUtc;
  for (let pass = 0; pass < 3; pass += 1) {
    const actual = wallClockParts(guess, timeZone);
    const actualAsUtc = Date.UTC(actual.year, actual.month - 1, actual.day, actual.hour, actual.minute, actual.second, 0);
    const diff = targetAsUtc - actualAsUtc;
    if (diff === 0) break;
    guess += diff;
  }
  const check = wallClockParts(guess, timeZone);
  if (check.year !== year || check.month !== month || check.day !== day || check.hour !== hour || check.minute !== minute) {
    return null;
  }
  return guess;
}

export function resolveCalendarTimeZone(
  jobs: readonly SessionAutomationJob[],
  agentTimeZone?: string | null,
): string {
  const configured = resolveValidTimeZone(agentTimeZone);
  if (configured) return configured;
  const jobZones = new Set<string>();
  for (const job of jobs) {
    const tz = job.schedule.kind === "cron" ? resolveValidTimeZone(job.schedule.tz) : undefined;
    if (tz) jobZones.add(tz);
  }
  if (jobZones.size === 1) return [...jobZones][0];
  return getLocalTimeZone();
}
