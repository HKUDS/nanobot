import i18n from "i18next";
import { defaultLocale } from "@/i18n/config";
type Timestamp = number | null | undefined;
function parseDate(value: string | Timestamp): Date | null {
  if (!value) return null;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
}
const RELATIVE_THRESHOLDS: [number, Intl.RelativeTimeFormatUnit][] = [
  [60, "second"], [60, "minute"], [24, "hour"], [7, "day"], [4.345, "week"], [12, "month"],
];
function byLocale<T>(create: (locale: string) => T) {
  const cache = new Map<string, T>();
  return (locale?: string) => {
    const key = locale || i18n.resolvedLanguage || i18n.language || defaultLocale;
    let formatter = cache.get(key);
    if (!formatter) { formatter = create(key); cache.set(key, formatter); }
    return formatter;
  };
}
const relative = byLocale(l => new Intl.RelativeTimeFormat(l, { numeric: "auto" }));
const dateFormat = (options: Intl.DateTimeFormatOptions) => byLocale(l => new Intl.DateTimeFormat(l, options));
const dateTime = dateFormat({ dateStyle: "medium", timeStyle: "short" });
const clock = dateFormat({ hour: "2-digit", minute: "2-digit" });
const hoverClock = dateFormat({ hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
const hoverDate = dateFormat({ month: "numeric", day: "numeric" });
const sameDay = (a: Date, b: Date) =>
  a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate();
function formatDayOrTime(
  value: Timestamp, today: (locale?: string) => Intl.DateTimeFormat, other: (locale?: string) => Intl.DateTimeFormat,
  locale?: string, now = new Date(),
): string {
  const date = parseDate(value);
  return date ? (sameDay(date, now) ? today : other)(locale).format(date) : "";
}
export function relativeTime(value: string | Timestamp): string {
  const date = parseDate(value);
  return date ? relativeDuration(date.getTime() - Date.now()) : "";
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
export const fmtDateTime = (value: string | Timestamp, locale?: string): string => {
  const date = parseDate(value);
  return date ? dateTime(locale).format(date) : "";
};
export const formatMessageEndTime = (value: Timestamp): string => formatDayOrTime(value, clock, dateTime);
export const formatMessageHoverTime = (value: Timestamp, locale?: string, now = new Date()): string =>
  formatDayOrTime(value, hoverClock, hoverDate, locale, now);
const latencyFormat = (unit: "second" | "minute", maximumFractionDigits = 0) =>
  byLocale(l => new Intl.NumberFormat(l, { style: "unit", unit, unitDisplay: "narrow", maximumFractionDigits }));
const tenths = latencyFormat("second", 1), seconds = latencyFormat("second"), minutes = latencyFormat("minute");
export function formatTurnLatency(ms: number, locale?: string): string {
  const total = Math.max(0, ms) / 1000;
  if (total < 10) return tenths(locale).format(total);
  if (total < 60) return seconds(locale).format(total);
  const whole = Math.floor(total / 60);
  return `${minutes(locale).format(whole)}\u00a0${seconds(locale).format(Math.max(0, Math.round(total - whole * 60)))}`;
}
