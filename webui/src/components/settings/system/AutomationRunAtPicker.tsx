import { CalendarDays, ChevronLeft, ChevronRight, Clock3 } from "@/icons";
import { useId, useLayoutEffect, useRef, useState, type KeyboardEvent } from "react";
import { LayoutGroup } from "motion/react";
import { useTranslation } from "react-i18next";

import { Button } from "@/components/ui/button";
import { formControlFocusClassName } from "@/components/ui/form-control";
import { Input } from "@/components/ui/input";
import { MOTION_SPRINGS } from "@/components/ui/motion-presets";
import { BlurMorph, SegmentedHighlight, SlideSwap } from "@/components/ui/motion-primitives";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { cn } from "@/lib/utils";
import { useAutomationMonth } from "./AutomationCalendar";
import { dateKeyInTimeZone, getLocalTimeZone, resolveValidTimeZone, zonedWallTimeToUtcMs } from "./automation-schedule-projection";

function dateKey(date: Date): string {
  return `${String(date.getFullYear()).padStart(4, "0")}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
}

function localDay(year: number, month: number, day: number): Date {
  const date = new Date(0);
  date.setHours(12, 0, 0, 0);
  date.setFullYear(year, month, day);
  return date;
}

function outOfRange(date: Date) {
  return date.getFullYear() < 1 || date.getFullYear() > 9999;
}

function parseDay(value: string): Date | null {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return null;
  const [year, month, day] = value.split("-").map(Number);
  const date = localDay(year, month - 1, day);
  return year > 0 && dateKey(date) === value ? date : null;
}

const ISO_DATETIME_RE = /^\s*(\d{4}-\d{2}-\d{2})[T\s]+(.+?)(?:Z|[+-]\d{2}:?\d{2})?\s*$/i;
const FLEX_TIME_RE = /^\s*(\d{1,2}):([0-5]\d)(?::[0-5]\d(?:\.\d+)?)?(?:\s*([ap])\.?m\.?)?\s*$/i;

export function normalizeAutomationTime(raw: string): string | null {
  const match = FLEX_TIME_RE.exec(raw);
  if (!match) return null;
  let hour = Number(match[1]);
  const minute = match[2];
  const meridiem = match[3]?.toLowerCase();
  if (meridiem) {
    if (hour < 1 || hour > 12) return null;
    if (meridiem === "a") hour = hour === 12 ? 0 : hour;
    else hour = hour === 12 ? 12 : hour + 12;
  } else if (hour > 23) {
    return null;
  }
  return `${String(hour).padStart(2, "0")}:${minute}`;
}

export function parseAutomationRunAt(value: string, timeZone?: string): Date | null {
  const [day, time, extra] = value.split("T");
  const date = parseDay(day);
  const normalizedTime = normalizeAutomationTime(time ?? "");
  if (!date || extra !== undefined || !normalizedTime) return null;
  const [hour, minute] = normalizedTime.split(":").map(Number);
  const tz = resolveValidTimeZone(timeZone);
  if (tz) {
    const [year, month, dayOfMonth] = day.split("-").map(Number);
    const utcMs = zonedWallTimeToUtcMs(year, month, dayOfMonth, hour, minute, tz);
    return utcMs === null ? null : new Date(utcMs);
  }
  date.setHours(hour, minute, 0, 0);
  return dateKey(date) === day && date.getHours() === hour && date.getMinutes() === minute ? date : null;
}

function moveMonth(date: Date, amount: number): Date {
  const month = localDay(date.getFullYear(), date.getMonth() + amount, 1);
  const lastDay = localDay(month.getFullYear(), month.getMonth() + 1, 0).getDate();
  month.setDate(Math.min(date.getDate(), lastDay));
  return month;
}

export function AutomationRunAtPicker({ value, onChange, disabled = false, errorId, timeZone }: {
  value: string;
  onChange: (value: string) => void;
  disabled?: boolean;
  errorId?: string;
  timeZone?: string;
}) {
  const { t, i18n } = useTranslation();
  const locale = i18n.resolvedLanguage || i18n.language;
  const activeTimeZone = resolveValidTimeZone(timeZone) ?? getLocalTimeZone();
  const id = useId();
  const [open, setOpen] = useState(false);
  const [dateValue, timeValue = ""] = value.split("T");
  const initialDay = () => parseDay(dateValue) ?? new Date();
  const [focusedDay, setFocusedDay] = useState(initialDay);
  const activeDay = useRef<HTMLButtonElement>(null);
  const restoreGridFocus = useRef(false);
  const month = localDay(focusedDay.getFullYear(), focusedDay.getMonth(), 1);
  const { monthKey, direction, monthLabel, firstDay, weekStart, weekdays, format } = useAutomationMonth(month, locale);
  const formatDay = format({ dateStyle: "full" });
  const formatWeekday = format({ weekday: "long" });
  const todayKey = dateKeyInTimeZone(Date.now(), activeTimeZone);
  const focusedKey = dateKey(focusedDay);

  const chooseDate = t("settings.automations.fields.chooseDate");
  const input = (field: "date" | "time") => {
    const date = field === "date";
    const text = date ? dateValue : timeValue;
    const invalid = !!errorId || (text !== "" && !(date ? parseDay(text) : normalizeAutomationTime(text)));
    return <Input id={`${id}-${field}`} type="text" value={text} placeholder={date ? "YYYY-MM-DD" : "HH:mm"}
      aria-describedby={errorId} aria-invalid={invalid || undefined} autoComplete="off" spellCheck={false}
      className={`${date ? "pe-11" : "ps-9"} text-[16px] tabular-nums sm:text-[13px]`}
      onChange={event => edit(field, event.target.value)}
      onBlur={date ? undefined : () => {
        const normalized = normalizeAutomationTime(timeValue);
        if (normalized && normalized !== timeValue) onChange(`${dateValue}T${normalized}`);
      }} />;
  };
  function edit(field: "date" | "time", raw: string) {
    const iso = ISO_DATETIME_RE.exec(raw);
    if (iso) {
      const normalized = normalizeAutomationTime(iso[2]);
      if (normalized) return onChange(`${iso[1]}T${normalized}`);
    }
    const clean = raw.replace(/T/gi, "");
    if (field === "time") {
      const hms = /^(\d{1,2}:[0-5]\d):[0-5]\d(?:\.\d+)?$/.exec(raw.trim());
      if (hms) {
        const normalized = normalizeAutomationTime(hms[1]);
        return onChange(`${dateValue}T${normalized ?? clean}`);
      }
      return onChange(`${dateValue}T${clean}`);
    }
    const separator = raw.search(/[T\s]/);
    if (separator <= 0) return onChange(`${clean}T${timeValue}`);
    const rawTime = raw.slice(separator + 1).replace(/T/gi, "").trim();
    const normalized = normalizeAutomationTime(rawTime);
    onChange(`${raw.slice(0, separator)}T${normalized ?? (rawTime || timeValue)}`);
  }

  useLayoutEffect(() => {
    if (restoreGridFocus.current) {
      activeDay.current?.focus({ preventScroll: true });
      restoreGridFocus.current = false;
    }
  }, [focusedDay]);

  const navigate = (next: Date, focus = false) => {
    if (outOfRange(next)) return;
    restoreGridFocus.current = focus;
    setFocusedDay(next);
  };
  const selectDay = (day: Date) => {
    onChange(`${dateKey(day)}T${timeValue}`);
    setOpen(false);
  };
  const onDayKeyDown = (event: KeyboardEvent<HTMLButtonElement>, day: Date) => {
    const weekday = (day.getDay() - firstDay + 7) % 7;
    const right = i18n.dir(locale) === "rtl" ? -1 : 1;
    const offsets: Record<string, number> = {
      ArrowLeft: -right, ArrowRight: right, ArrowUp: -7, ArrowDown: 7, Home: -weekday, End: 6 - weekday,
    };
    const offset = offsets[event.key];
    if (typeof offset === "number") {
      const next = new Date(day);
      next.setDate(day.getDate() + offset);
      event.preventDefault();
      navigate(next, true);
    } else if (event.key === "PageUp" || event.key === "PageDown") {
      event.preventDefault();
      navigate(moveMonth(day, (event.key === "PageUp" ? -1 : 1) * (event.shiftKey ? 12 : 1)), true);
    }
  };

  return (
    <fieldset className="automation-run-at-picker min-w-0" disabled={disabled}>
      <legend className="mb-1.5 flex w-full items-center justify-between gap-2 text-[12px] font-medium text-muted-foreground">
        <span>{t("settings.automations.fields.runAt")}</span>
        <span className="truncate font-normal text-muted-foreground/80" data-run-at-timezone={activeTimeZone}>
          {activeTimeZone}
        </span>
      </legend>
      <div className="automation-run-at-fields grid min-w-0 gap-2">
        <div className="relative min-w-0">
          <label htmlFor={`${id}-date`} className="sr-only">{t("settings.automations.fields.runDate")}</label>
          {input("date")}
          <Popover open={open} onOpenChange={(next) => {
            setOpen(next);
            if (next) setFocusedDay(initialDay());
          }}>
            <PopoverTrigger asChild>
              <Button type="button" variant="ghost" size="icon" disabled={disabled}
                aria-label={chooseDate}
                className="absolute end-1 top-1 h-8 w-8 rounded-full text-muted-foreground">
                <CalendarDays className="h-4 w-4" aria-hidden />
              </Button>
            </PopoverTrigger>
            <PopoverContent align="end" collisionPadding={12} aria-label={chooseDate}
              data-automation-date-calendar=""
              className="w-72 max-w-[calc(100vw-2rem)] overscroll-contain p-3"
              onEscapeKeyDown={(event) => {
                event.preventDefault();
                setOpen(false);
              }}
              onOpenAutoFocus={(event) => { event.preventDefault(); activeDay.current?.focus({ preventScroll: true }); }}>
              <div className="mb-2 flex items-center gap-1">
                <span id={`${id}-month`} aria-live="polite" className="min-w-0 flex-1 ps-2 text-[13px] font-semibold">
                  <BlurMorph contentKey={monthKey} inline>{monthLabel}</BlurMorph>
                </span>
                {[-1, 1].map(step => {
                  const next = moveMonth(focusedDay, step);
                  const Icon = step < 0 ? ChevronLeft : ChevronRight;
                  return <Button key={step} type="button" variant="ghost" size="icon" className="h-8 w-8 shrink-0"
                    disabled={outOfRange(next)}
                    aria-label={t(step < 0 ? "settings.automations.calendar.previousMonth" : "settings.automations.calendar.nextMonth")}
                    onClick={() => navigate(next)}>
                    <Icon className="h-4 w-4 rtl:rotate-180" aria-hidden />
                  </Button>;
                })}
              </div>
              <div className="overflow-hidden">
                <SlideSwap contentKey={monthKey} direction={direction}>
                  <LayoutGroup id={`${id}-days`}>
                    <table role="grid" aria-labelledby={`${id}-month`} className="w-full table-fixed border-collapse text-center text-[12px]">
                      <thead><tr>{weekdays.map(({ date, label }) => (
                        <th key={date.getDay()} scope="col" className="h-8 font-normal text-muted-foreground"
                          aria-label={formatWeekday(date)}>
                          {label}
                        </th>
                      ))}</tr></thead>
                      <tbody>{Array.from({ length: 6 }, (_, week) => (
                        <tr key={week}>{Array.from({ length: 7 }, (_, column) => {
                          const day = localDay(month.getFullYear(), month.getMonth(), 1 - weekStart + week * 7 + column);
                          const key = dateKey(day);
                          const selected = key === dateValue;
                          const focused = key === focusedKey;
                          return <td key={key} role="gridcell" aria-selected={selected} className="p-0.5">
                            <button ref={focused ? activeDay : undefined} type="button" tabIndex={focused ? 0 : -1}
                              disabled={outOfRange(day)}
                              aria-label={formatDay(day)} aria-current={key === todayKey ? "date" : undefined}
                              className={cn("relative flex h-8 w-full items-center justify-center rounded-full tabular-nums transition-colors motion-reduce:transition-none",
                                formControlFocusClassName,
                                !selected && "hover:bg-muted",
                                day.getMonth() !== month.getMonth() && "text-muted-foreground/60",
                                key === todayKey && !selected && "font-semibold ring-1 ring-inset ring-border",
                                selected && "font-medium text-background")}
                              onKeyDown={(event) => onDayKeyDown(event, day)} onClick={() => selectDay(day)}>
                              {selected ? (
                                <SegmentedHighlight
                                  layoutId={`run-at-selected-day-${id}`}
                                  transition={MOTION_SPRINGS.snappy}
                                  className="pointer-events-none absolute inset-0 rounded-full bg-foreground"
                                />
                              ) : null}
                              <span className="relative z-10">{day.getDate()}</span>
                            </button>
                          </td>;
                        })}</tr>
                      ))}</tbody>
                    </table>
                  </LayoutGroup>
                </SlideSwap>
              </div>
              <Button type="button" variant="ghost" size="sm" className="mt-2 w-full text-[12px]" onClick={() => selectDay(parseDay(todayKey) ?? new Date())}>
                {t("settings.automations.calendar.today")}
              </Button>
            </PopoverContent>
          </Popover>
        </div>
        <div className="relative">
          <label htmlFor={`${id}-time`} className="sr-only">{t("settings.automations.fields.runTime")}</label>
          <Clock3 className="pointer-events-none absolute start-3 top-3 z-10 h-4 w-4 text-muted-foreground" aria-hidden />
          {input("time")}
        </div>
      </div>
    </fieldset>
  );
}
