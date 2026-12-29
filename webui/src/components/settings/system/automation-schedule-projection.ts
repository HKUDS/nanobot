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

const CRON_MONTHS = ["JAN", "FEB", "MAR", "APR", "MAY", "JUN", "JUL", "AUG", "SEP", "OCT", "NOV", "DEC"];
const CRON_WEEKDAYS = ["SUN", "MON", "TUE", "WED", "THU", "FRI", "SAT"];

export interface ParsedCron {
  minutes: number[];
  hours: number[];
  daysOfMonth: Set<number>;
  months: Set<number>;
  daysOfWeek: Set<number>;
  domWildcard: boolean;
  dowWildcard: boolean;
}

function parseCronField(
  raw: string,
  min: number,
  max: number,
  names?: readonly string[],
  normalize?: (value: number) => number,
): Set<number> | null {
  const out = new Set<number>();
  const parseToken = (token: string): number | null => {
    if (/^\d+$/.test(token)) {
      const value = Number(token);
      return value >= min && value <= max ? value : null;
    }
    if (!names) return null;
    const index = names.indexOf(token.toUpperCase());
    return index >= 0 ? min + index : null;
  };
  for (const segment of raw.split(",")) {
    const [base, stepRaw, extra] = segment.split("/");
    if (extra !== undefined || !base) return null;
    const step = stepRaw === undefined ? 1 : (/^\d+$/.test(stepRaw) ? Number(stepRaw) : 0);
    if (step <= 0) return null;
    if (base === "*") {
      for (let v = min; v <= max; v += step) out.add(normalize ? normalize(v) : v);
      continue;
    }
    const bounds = base.split("-");
    if (bounds.length > 2) return null;
    const start = parseToken(bounds[0]);
    if (start === null) return null;
    if (bounds.length === 1) {
      if (stepRaw !== undefined) {
        for (let v = start; v <= max; v += step) out.add(normalize ? normalize(v) : v);
      } else {
        out.add(normalize ? normalize(start) : start);
      }
      continue;
    }
    const end = parseToken(bounds[1]);
    if (end === null) return null;
    const numericBounds = /^\d+$/.test(bounds[0]) && /^\d+$/.test(bounds[1]);
    if (start <= end) {
      for (let v = start; v <= end; v += step) out.add(normalize ? normalize(v) : v);
    } else if (!numericBounds && names) {
      // Wrapped named range such as FRI-MON or NOV-FEB.
      const span = max - min + 1;
      for (let offset = 0; offset < span; offset += step) {
        const value = min + ((start - min + offset) % span);
        out.add(normalize ? normalize(value) : value);
        if (value === end) break;
      }
    } else {
      return null;
    }
  }
  return out.size ? out : null;
}

export function parseCronExpression(expr: string): ParsedCron | null {
  const fields = expr.trim().split(/\s+/);
  if (fields.length !== 5) return null;
  const [minRaw, hourRaw, domRaw, monthRaw, dowRaw] = fields;
  const minutes = parseCronField(minRaw, 0, 59);
  const hours = parseCronField(hourRaw, 0, 23);
  const daysOfMonth = parseCronField(domRaw, 1, 31);
  const months = parseCronField(monthRaw, 1, 12, CRON_MONTHS);
  const daysOfWeek = parseCronField(dowRaw, 0, 7, CRON_WEEKDAYS, (v) => v % 7);
  if (!minutes || !hours || !daysOfMonth || !months || !daysOfWeek) return null;
  return {
    minutes: [...minutes].sort((a, b) => a - b),
    hours: [...hours].sort((a, b) => a - b),
    daysOfMonth,
    months,
    daysOfWeek,
    domWildcard: domRaw === "*",
    dowWildcard: dowRaw === "*",
  };
}

const DAY_MS = 86_400_000;
const MAX_PROJECTED_PER_DAY_BEFORE_COLLAPSE = 3;

export interface CalendarGridWindow {
  windowStartMs: number;
  windowEndMs: number;
  displayTimeZone: string;
  nowMs?: number;
}

export function projectRecurringOccurrences(
  job: SessionAutomationJob,
  window: CalendarGridWindow,
): number[] {
  if (!job.enabled || job.delete_after_run) return [];
  const { schedule, state } = job;
  const { windowStartMs, windowEndMs, displayTimeZone, nowMs = Date.now() } = window;
  if (!(windowEndMs > windowStartMs)) return [];
  const nextRunMs = state.next_run_at_ms ?? null;
  const nextRunDayKey = nextRunMs != null ? dateKeyInTimeZone(nextRunMs, displayTimeZone) : null;

  if (schedule.kind === "every") {
    const everyMs = schedule.every_ms;
    if (!everyMs || !Number.isFinite(everyMs) || everyMs < 1_000) return [];
    // Only project interval schedules anchored to an active next_run_at_ms.
    if (nextRunMs == null || !Number.isFinite(nextRunMs)) return [];
    const results: number[] = [];
    if (everyMs >= DAY_MS) {
      let current = nextRunMs + everyMs;
      if (current < windowStartMs) {
        const skips = Math.ceil((windowStartMs - current) / everyMs);
        current += skips * everyMs;
      }
      while (current < windowEndMs && results.length < 64) {
        results.push(current);
        current += everyMs;
      }
      return results;
    }

    // Sub-daily interval: step calendar day by calendar day in displayTimeZone (at most 1 projected run per day).
    const startParts = wallClockParts(windowStartMs, displayTimeZone);
    const seenDays = new Set<string>(nextRunDayKey ? [nextRunDayKey] : []);
    for (let dayOffset = -1; dayOffset <= 45; dayOffset += 1) {
      const probe = new Date(Date.UTC(startParts.year, startParts.month - 1, startParts.day + dayOffset));
      const y = probe.getUTCFullYear();
      const m = probe.getUTCMonth() + 1;
      const d = probe.getUTCDate();
      const dayKey = formatDateKey(y, m, d);
      if (seenDays.has(dayKey)) continue;
      const dayStart = zonedWallTimeToUtcMs(y, m, d, 0, 0, displayTimeZone)
        ?? Date.UTC(y, m - 1, d, 0, 0, 0, 0);
      if (dayStart >= windowEndMs) break;
      const nextProbe = new Date(Date.UTC(y, m - 1, d + 1));
      const dayEnd = zonedWallTimeToUtcMs(
        nextProbe.getUTCFullYear(), nextProbe.getUTCMonth() + 1, nextProbe.getUTCDate(), 0, 0, displayTimeZone,
      ) ?? dayStart + DAY_MS;
      const earliest = Math.max(dayStart, windowStartMs, nextRunMs + 1);
      if (earliest >= dayEnd || earliest >= windowEndMs) continue;
      const steps = Math.max(1, Math.ceil((earliest - nextRunMs) / everyMs));
      const candidate = nextRunMs + steps * everyMs;
      if (candidate >= dayStart && candidate < dayEnd && candidate < windowEndMs) {
        const candidateKey = dateKeyInTimeZone(candidate, displayTimeZone);
        if (!seenDays.has(candidateKey)) {
          seenDays.add(candidateKey);
          results.push(candidate);
        }
      }
    }
    return results;
  }

  if (schedule.kind === "cron" && schedule.expr) {
    const parsed = parseCronExpression(schedule.expr);
    if (!parsed) return [];
    const jobTz = resolveValidTimeZone(schedule.tz) ?? displayTimeZone;
    const latestRecordedMs = state.run_history?.reduce(
      (max, record) => Math.max(max, record.run_at_ms), -Infinity,
    ) ?? -Infinity;
    const floorMs = nextRunMs != null ? nextRunMs : Math.max(nowMs, latestRecordedMs);
    if (windowEndMs <= floorMs) return [];

    const startParts = wallClockParts(windowStartMs - DAY_MS, jobTz);
    const endParts = wallClockParts(windowEndMs + DAY_MS, jobTz);
    const startUtcDay = Date.UTC(startParts.year, startParts.month - 1, startParts.day);
    const endUtcDay = Date.UTC(endParts.year, endParts.month - 1, endParts.day);
    const totalDays = Math.min(50, Math.max(0, Math.round((endUtcDay - startUtcDay) / DAY_MS) + 1));
    const runsPerDay = parsed.hours.length * parsed.minutes.length;
    const collapseDaily = runsPerDay > MAX_PROJECTED_PER_DAY_BEFORE_COLLAPSE;
    const results: number[] = [];
    const seenDisplayDays = new Set<string>(collapseDaily && nextRunDayKey ? [nextRunDayKey] : []);

    for (let offset = 0; offset < totalDays; offset += 1) {
      const date = new Date(startUtcDay + offset * DAY_MS);
      const year = date.getUTCFullYear();
      const month = date.getUTCMonth() + 1;
      const day = date.getUTCDate();
      if (!parsed.months.has(month)) continue;
      const dow = date.getUTCDay();
      const domMatch = parsed.daysOfMonth.has(day);
      const dowMatch = parsed.daysOfWeek.has(dow);
      const dayMatches = !parsed.domWildcard && !parsed.dowWildcard
        ? domMatch || dowMatch
        : domMatch && dowMatch;
      if (!dayMatches) continue;

      let emittedForJobDay = 0;
      for (const hour of parsed.hours) {
        let stopDay = false;
        for (const minute of parsed.minutes) {
          const ms = zonedWallTimeToUtcMs(year, month, day, hour, minute, jobTz);
          if (ms === null || ms <= floorMs || ms < windowStartMs || ms >= windowEndMs) continue;
          if (nextRunMs !== null && ms === nextRunMs) continue;
          if (collapseDaily) {
            const displayDay = dateKeyInTimeZone(ms, displayTimeZone);
            if (seenDisplayDays.has(displayDay)) {
              stopDay = true;
              break;
            }
            seenDisplayDays.add(displayDay);
          }
          results.push(ms);
          emittedForJobDay += 1;
          if (collapseDaily && emittedForJobDay >= 1) {
            stopDay = true;
            break;
          }
        }
        if (stopDay) break;
      }
    }
    return results;
  }

  return [];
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
