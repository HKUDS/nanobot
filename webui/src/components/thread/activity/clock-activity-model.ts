import type { TFunction } from "i18next";

import type { ToolProgressEvent } from "@/lib/types";
import type { GenericToolStatus } from "./generic-tool-model";
import { parseToolEventArgs } from "./tool-event-utils";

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

const INTERRUPTED_PREFIX = "Interrupted by pending input at ";
const CLOCK_UTC_RE = /(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2}):(\d{2}) UTC$/;
const intlCache = new Map<string, Intl.DateTimeFormat | Intl.NumberFormat>();

function dateFmt(locale: string, key: string, opts: Intl.DateTimeFormatOptions): Intl.DateTimeFormat {
  const id = `d:${locale}:${key}`;
  let fmt = intlCache.get(id) as Intl.DateTimeFormat | undefined;
  if (!fmt) intlCache.set(id, (fmt = new Intl.DateTimeFormat(locale, opts)));
  return fmt;
}

function unitFmt(locale: string, unit: "second" | "minute" | "hour", maxFrac = 0): Intl.NumberFormat {
  const id = `u:${locale}:${unit}:${maxFrac}`;
  let fmt = intlCache.get(id) as Intl.NumberFormat | undefined;
  if (!fmt) {
    fmt = new Intl.NumberFormat(locale, {
      style: "unit", unit, unitDisplay: "narrow", maximumFractionDigits: maxFrac, minimumFractionDigits: 0,
    });
    intlCache.set(id, fmt);
  }
  return fmt;
}

const num = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;

function parseClockResult(result: unknown): { timestampMs?: number; utc?: string; interrupted: boolean } {
  if (typeof result !== "string") return { interrupted: false };
  const text = result.trim();
  const interrupted = text.startsWith(INTERRUPTED_PREFIX);
  const match = CLOCK_UTC_RE.exec(text);
  if (!match) return { interrupted };
  const ms = Date.UTC(+match[1], +match[2] - 1, +match[3], +match[4], +match[5], +match[6]);
  return Number.isFinite(ms) ? { timestampMs: ms, utc: match[0], interrupted } : { interrupted };
}

export function clockSleepSeconds(event: ToolProgressEvent | undefined): number {
  const args = event ? parseToolEventArgs(event) : null;
  const raw = args && typeof args === "object" && !Array.isArray(args)
    ? num((args as Record<string, unknown>).sleep_seconds)
    : undefined;
  return raw !== undefined ? Math.round(raw) : 0;
}

export const isClockInterrupted = (event: ToolProgressEvent | undefined): boolean =>
  typeof event?.result === "string" && event.result.trim().startsWith(INTERRUPTED_PREFIX);

export function formatClockLocalTime(timestampMs: number, locale = "en", now = new Date()): string {
  const date = new Date(timestampMs);
  if (Number.isNaN(date.getTime())) return "";
  const sameDay = date.getFullYear() === now.getFullYear()
    && date.getMonth() === now.getMonth()
    && date.getDate() === now.getDate();
  return dateFmt(
    locale,
    sameDay ? "hms" : "mdhms",
    sameDay
      ? { hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23" }
      : { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23" },
  ).format(date);
}

export function formatClockDuration(totalSeconds: number, locale = "en"): string {
  const clamped = Math.max(0, Math.round(totalSeconds));
  if (clamped < 60) return unitFmt(locale, "second").format(clamped);
  if (clamped < 3600) {
    const min = unitFmt(locale, "minute").format(Math.floor(clamped / 60));
    return clamped % 60 ? `${min} ${unitFmt(locale, "second").format(clamped % 60)}` : min;
  }
  const hr = unitFmt(locale, "hour").format(Math.floor(clamped / 3600));
  const rem = Math.floor((clamped % 3600) / 60);
  return rem ? `${hr} ${unitFmt(locale, "minute").format(rem)}` : hr;
}

function formatWaitedMs(ms: number, locale: string): string {
  const clamped = Math.max(0, ms);
  return clamped > 0 && clamped < 1000
    ? unitFmt(locale, "second", 1).format(Math.max(0.1, Math.round(clamped / 100) / 10))
    : formatClockDuration(Math.round(clamped / 1000), locale);
}

export function describeClockActivity({
  event, status, error, turnActive, nowMs, fallbackStartedAtMs, locale, t,
}: {
  event?: ToolProgressEvent;
  status: GenericToolStatus;
  error?: string;
  turnActive: boolean;
  nowMs: number;
  fallbackStartedAtMs?: number;
  locale: string;
  t: TFunction;
}): ClockPresentation {
  const sleepSeconds = clockSleepSeconds(event);
  const mode: "read" | "wait" = sleepSeconds > 0 ? "wait" : "read";
  const active = status === "running" && turnActive;
  const { timestampMs, utc, interrupted } = parseClockResult(event?.result);
  const waitedMs = num(event?.elapsed_ms);
  const localCompact = timestampMs !== undefined ? formatClockLocalTime(timestampMs, locale, new Date(nowMs)) : undefined;
  const localFull = timestampMs !== undefined
    ? dateFmt(locale, "full", { dateStyle: "medium", timeStyle: "long" }).format(new Date(timestampMs))
    : undefined;
  const date = timestampMs !== undefined ? new Date(timestampMs) : undefined;
  const angles = date && !Number.isNaN(date.getTime())
    ? { hour: ((date.getHours() % 12) + date.getMinutes() / 60) * 30, minute: (date.getMinutes() + date.getSeconds() / 60) * 6 }
    : undefined;

  if (status === "error") {
    const action = mode === "wait"
      ? t("message.agentActivity.waitTimeFailed", { defaultValue: "Wait failed" })
      : t("message.agentActivity.checkCurrentTimeFailed", { defaultValue: "Check time failed" });
    return {
      active: false, error: true, action,
      tooltip: [action, typeof error === "string" ? error.trim() : ""].filter(Boolean).join("\n"),
      icon: { mode, error: true },
    };
  }

  if (mode === "read") {
    const action = active
      ? t("message.agentActivity.checkingCurrentTime", { defaultValue: "Checking time" })
      : t("message.agentActivity.checkedCurrentTime", { defaultValue: "Checked time" });
    return {
      active, error: false, action, target: localCompact || undefined,
      tooltip: [localFull ?? action, utc].filter(Boolean).join("\n"),
      icon: { mode: "read", active, handAngles: angles },
    };
  }

  const target = formatClockDuration(sleepSeconds, locale);
  const totalMs = sleepSeconds * 1000;

  if (active) {
    const action = t("message.agentActivity.waitingTime", { defaultValue: "Waiting" });
    const startAnchor = num(event?.started_at_ms) ?? fallbackStartedAtMs;
    const elapsedMs = startAnchor !== undefined ? Math.max(0, Math.min(totalMs, nowMs - startAnchor)) : 0;
    const remSec = Math.max(0, Math.ceil((totalMs - elapsedMs) / 1000));
    const remaining = remSec > 0
      ? { seconds: remSec, label: t("message.agentActivity.waitRemaining", { duration: formatClockDuration(remSec, locale), defaultValue: "{{duration}} left" }) }
      : undefined;
    return {
      active: true, error: false, action, target, remaining,
      tooltip: [`${action} ${target}`, t("message.agentActivity.waitInterruptibleHint", { defaultValue: "Send a message to continue early" })].join("\n"),
      icon: { mode: "wait", active: true, progress: Math.max(0, Math.min(1, elapsedMs / totalMs)) },
    };
  }

  if (interrupted) {
    const action = t("message.agentActivity.waitInterrupted", { defaultValue: "Wait interrupted" });
    const actual = waitedMs !== undefined ? formatWaitedMs(waitedMs, locale) : target;
    const detail = waitedMs !== undefined
      ? t("message.agentActivity.waitInterruptedDetail", { actual, target, defaultValue: "Waited {{actual}} of {{target}}, interrupted by a new message" })
      : action;
    const progress = waitedMs !== undefined ? Math.max(0.08, Math.min(0.95, waitedMs / totalMs)) : 0.25;
    return {
      active: false, error: false, action, target: actual,
      tooltip: [detail, localFull, utc].filter(Boolean).join("\n"),
      icon: { mode: "wait", interrupted: true, progress, handAngles: angles },
    };
  }

  const action = t("message.agentActivity.waitedTime", { defaultValue: "Waited" });
  return {
    active: false, error: false, action, target,
    tooltip: [`${action} ${target}`, localFull, utc].filter(Boolean).join("\n"),
    icon: { mode: "wait", progress: 1, handAngles: angles },
  };
}
