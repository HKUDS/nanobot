import type { TFunction } from "i18next";
import type { ToolProgressEvent } from "@/lib/types";
import type { GenericToolStatus } from "./generic-tool-model";
import { toolEventArguments } from "./tool-event-utils";

export interface ClockIconProps {
  mode: "read" | "wait";
  active?: boolean;
  error?: boolean;
  interrupted?: boolean;
  progress?: number;
  handAngles?: { hour: number; minute: number };
}

export interface ClockPresentation {
  active: boolean;
  error: boolean;
  action: string;
  target?: string;
  remaining?: { seconds: number; label: string };
  tooltip: string;
  icon: ClockIconProps;
}

const CLOCK_UTC_RE = /(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2}):(\d{2}) UTC$/;
const dates = new Map<string, Intl.DateTimeFormat>();
const units = new Map<string, Intl.NumberFormat>();
const hms = { hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23" } as const;
const formats = {
  hms,
  mdhms: { month: "short", day: "numeric", ...hms },
  full: { dateStyle: "medium", timeStyle: "long" },
} as const;

function local(date: Date, locale: string, style: keyof typeof formats) {
  const key = `${locale}:${style}`;
  if (!dates.has(key)) dates.set(key, new Intl.DateTimeFormat(locale, formats[style]));
  return dates.get(key)!.format(date);
}

function unitText(locale: string, unit: string, value: number, maximumFractionDigits = 0) {
  const key = `${locale}:${unit}:${maximumFractionDigits}`;
  if (!units.has(key)) units.set(key, new Intl.NumberFormat(locale, {
    style: "unit", unit, unitDisplay: "narrow", maximumFractionDigits, minimumFractionDigits: 0,
  }));
  return units.get(key)!.format(value);
}

const num = (value: unknown) => typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;

export function clockSleepSeconds(event: ToolProgressEvent | undefined): number {
  return event ? Math.round(num(toolEventArguments(event).sleep_seconds) ?? 0) : 0;
}

function resultText(event?: ToolProgressEvent) {
  return typeof event?.result === "string" ? event.result.trim() : "";
}

export const isClockInterrupted = (event: ToolProgressEvent | undefined) =>
  resultText(event).startsWith("Interrupted by pending input at ");

export function formatClockLocalTime(timestampMs: number, locale = "en", now = new Date()): string {
  const date = new Date(timestampMs);
  if (Number.isNaN(date.getTime())) return "";
  return local(date, locale, date.toDateString() === now.toDateString() ? "hms" : "mdhms");
}

export function formatClockDuration(totalSeconds: number, locale = "en"): string {
  const seconds = Math.max(0, Math.round(totalSeconds));
  if (seconds < 60) return unitText(locale, "second", seconds);
  const minutes = seconds < 3600;
  const large = unitText(locale, minutes ? "minute" : "hour", Math.floor(seconds / (minutes ? 60 : 3600)));
  const rest = minutes ? seconds % 60 : Math.floor((seconds % 3600) / 60);
  return rest ? `${large} ${unitText(locale, minutes ? "second" : "minute", rest)}` : large;
}

export function describeClockActivity({ event, status, error, turnActive, nowMs, fallbackStartedAtMs, locale, t }: {
  event?: ToolProgressEvent;
  status: GenericToolStatus;
  error?: string;
  turnActive: boolean;
  nowMs: number;
  fallbackStartedAtMs?: number;
  locale: string;
  t: TFunction;
}): ClockPresentation {
  const sleep = clockSleepSeconds(event);
  const mode = sleep > 0 ? "wait" : "read";
  const active = status === "running" && turnActive;
  const state = { active, error: status === "error" };
  const text = (key: string, defaultValue: string) => t(`message.agentActivity.${key}`, { defaultValue });
  if (state.error) {
    const action = sleep ? text("waitTimeFailed", "Wait failed") : text("checkCurrentTimeFailed", "Check time failed");
    const tooltip = [action, typeof error === "string" && error.trim()].filter(Boolean).join("\n");
    return { ...state, action, tooltip, icon: { mode, error: true } };
  }

  const target = sleep ? formatClockDuration(sleep, locale) : undefined;
  const total = sleep * 1000;
  if (sleep && active) {
    const action = text("waitingTime", "Waiting");
    const start = num(event?.started_at_ms) ?? fallbackStartedAtMs ?? nowMs;
    const elapsed = Math.max(0, Math.min(total, nowMs - start));
    const seconds = Math.ceil((total - elapsed) / 1000);
    const remaining = seconds > 0 ? {
      seconds,
      label: t("message.agentActivity.waitRemaining", { duration: formatClockDuration(seconds, locale), defaultValue: "{{duration}} left" }),
    } : undefined;
    const hint = text("waitInterruptibleHint", "Send a message to continue early");
    return { ...state, action, target, remaining, tooltip: `${action} ${target}\n${hint}`, icon: { mode, active, progress: elapsed / total } };
  }

  const utc = CLOCK_UTC_RE.exec(resultText(event));
  const date = utc && new Date(Date.UTC(+utc[1], +utc[2] - 1, +utc[3], +utc[4], +utc[5], +utc[6]));
  const full = date && local(date, locale, "full");
  const icon: ClockIconProps = {
    mode,
    handAngles: date ? {
      hour: ((date.getHours() % 12) + date.getMinutes() / 60) * 30,
      minute: (date.getMinutes() + date.getSeconds() / 60) * 6,
    } : undefined,
  };
  if (!sleep) {
    const action = active ? text("checkingCurrentTime", "Checking time") : text("checkedCurrentTime", "Checked time");
    const target = date ? formatClockLocalTime(date.getTime(), locale, new Date(nowMs)) : undefined;
    const tooltip = [full ?? action, utc?.[0]].filter(Boolean).join("\n");
    return { ...state, action, target, tooltip, icon: { ...icon, active } };
  }
  const interrupted = isClockInterrupted(event);
  const action = interrupted ? text("waitInterrupted", "Wait interrupted") : text("waitedTime", "Waited");
  const waited = interrupted ? num(event?.elapsed_ms) : undefined;
  const actual = waited === undefined ? target : waited > 0 && waited < 1000
    ? unitText(locale, "second", Math.max(0.1, Math.round(waited / 100) / 10), 1) : formatClockDuration(waited / 1000, locale);
  const detail = !interrupted ? `${action} ${target}` : waited === undefined ? action
    : t("message.agentActivity.waitInterruptedDetail", { actual, target, defaultValue: "Waited {{actual}} of {{target}}, interrupted by a new message" });
  const tooltip = [detail, full, utc?.[0]].filter(Boolean).join("\n");
  icon.progress = !interrupted ? 1 : waited === undefined ? 0.25 : Math.max(0.08, Math.min(0.95, waited / total));
  if (interrupted) icon.interrupted = true;
  return { ...state, action, target: actual, tooltip, icon };
}
