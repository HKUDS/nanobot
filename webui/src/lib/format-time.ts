import i18n from "i18next";

import { defaultLocale } from "@/i18n/config";

type Timestamp = number | null | undefined;

function parseDate(value: string | Timestamp): Date | null {
  if (!value) return null;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
}

const RELATIVE_THRESHOLDS: [number, Intl.RelativeTimeFormatUnit][] = [
  [60, "second"],
  [60, "minute"],
  [24, "hour"],
  [7, "day"],
  [4.345, "week"],
  [12, "month"],
];

function byLocale<T>(create: (locale: string) => T) {
  const cache = new Map<string, T>();
  return (locale?: string) => {
    const key = locale || i18n.resolvedLanguage || i18n.language || defaultLocale;
    const cached = cache.get(key);
    if (cached) return cached;
    const formatter = create(key);
    cache.set(key, formatter);
    return formatter;
  };
}

const relative = byLocale(locale => new Intl.RelativeTimeFormat(locale, { numeric: "auto" }));
const dateFormat = (options: Intl.DateTimeFormatOptions) => byLocale(locale => new Intl.DateTimeFormat(locale, options));
const dateTime = dateFormat({ dateStyle: "medium", timeStyle: "short" });
const clock = dateFormat({ hour: "2-digit", minute: "2-digit" });
const hoverClock = dateFormat({ hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
const hoverDate = dateFormat({ month: "numeric", day: "numeric" });

function isSameLocalCalendarDay(left: Date, right: Date): boolean {
  return (
    left.getFullYear() === right.getFullYear()
    && left.getMonth() === right.getMonth()
    && left.getDate() === right.getDate()
  );
}

export function relativeTime(value: string | Timestamp, locale?: string): string {
  const date = parseDate(value);
  return date ? relativeDuration(date.getTime() - Date.now(), locale) : "";
}

export function relativeDuration(milliseconds: number, locale?: string): string {
  let delta = milliseconds / 1000;
  const formatter = relative(locale);
  for (const [step, unit] of RELATIVE_THRESHOLDS) {
    if (Math.abs(delta) < step) return formatter.format(Math.round(delta), unit);
    delta /= step;
  }
  return formatter.format(Math.round(delta), "year");
}

export function fmtDateTime(value: string | Timestamp, locale?: string): string {
  const date = parseDate(value);
  return date ? dateTime(locale).format(date) : "";
}

export function formatMessageEndTime(value: Timestamp, locale?: string): string {
  const date = parseDate(value);
  if (!date) return "";
  const format = isSameLocalCalendarDay(date, new Date()) ? clock : dateTime;
  return format(locale).format(date);
}

export function formatMessageHoverTime(value: Timestamp, locale?: string, now = new Date()): string {
  const date = parseDate(value);
  if (!date) return "";
  const format = isSameLocalCalendarDay(date, now) ? hoverClock : hoverDate;
  return format(locale).format(date);
}

function latencyFormat(unit: "second" | "minute", maximumFractionDigits = 0) {
  return byLocale(locale => new Intl.NumberFormat(locale, {
    style: "unit",
    unit,
    unitDisplay: "narrow",
    maximumFractionDigits,
  }));
}

const tenths = latencyFormat("second", 1);
const seconds = latencyFormat("second");
const minutes = latencyFormat("minute");

export function formatTurnLatency(ms: number, locale?: string): string {
  const total = Math.max(0, ms) / 1000;
  if (total < 10) return tenths(locale).format(total);
  if (total < 60) return seconds(locale).format(total);
  const whole = Math.floor(total / 60);
  const remaining = Math.max(0, Math.round(total - whole * 60));
  return `${minutes(locale).format(whole)}\u00a0${seconds(locale).format(remaining)}`;
}
