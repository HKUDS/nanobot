import { CircleAlert, X } from "@/icons";
import { LoadingRing } from "@/components/ui/loading-ring";
import { useId, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";

import type { AutomationRunProps, AutomationRunRecord } from "./AutomationRunDialogView";
import { SkeletonStatus } from "@/components/settings/shared/SkeletonStatus";
import { Button } from "@/components/ui/button";
import { formControlFocusClassName } from "@/components/ui/form-control";
import { SlideSwap } from "@/components/ui/motion-primitives";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import type { SessionAutomationJob } from "@/lib/types";
import { cn } from "@/lib/utils";
import {
  dateKeyInTimeZone,
  firstDayOfWeek,
  formatDateKey,
  projectRecurringOccurrences,
  resolveCalendarTimeZone,
  zonedWallTimeToUtcMs,
} from "./automation-schedule-projection";
import "./automation-calendar.css";

type CalendarEntry = {
  id: string;
  job: SessionAutomationJob;
  startMs: number;
  run: AutomationRunRecord | null;
  projected?: boolean;
};

type CalendarCopy = Record<
  "planned" | "recorded" | "running" | "failed" | "close" | "noEntries" | "completed" | "skipped" | "system", string
> & {
  more: (count: number) => string;
  projected?: string;
  timezone?: (timezone: string) => string;
};

interface AutomationCalendarProps {
  jobs: SessionAutomationJob[];
  loadingLabel?: string;
  month: Date;
  locale: string;
  timeZone?: string;
  copy: CalendarCopy;
  onInspect: (job: SessionAutomationJob, trigger: HTMLElement) => void;
  renderRunDialog: (props: AutomationRunProps) => ReactNode;
}

export function useAutomationMonth(month: Date, locale: string) {
  const time = month.getTime();
  const [nav, setNav] = useState({ time, direction: 1 });
  if (time !== nav.time) setNav({ time, direction: time > nav.time ? 1 : -1 });
  const format = (options: Intl.DateTimeFormatOptions) => new Intl.DateTimeFormat(locale, options).format;
  const weekday = format({ weekday: "short" });
  const firstDay = firstDayOfWeek(locale);
  return {
    format,
    direction: nav.direction,
    monthKey: `${month.getFullYear()}-${month.getMonth()}`,
    monthLabel: format({ month: "long", year: "numeric" })(month),
    firstDay,
    weekStart: (month.getDay() - firstDay + 7) % 7,
    weekdays: Array.from({ length: 7 }, (_, index) => {
      // Jan 4, 2026 is Sunday (getDay() === 0).
      const date = new Date(2026, 0, 4 + firstDay + index, 12);
      return { date, label: weekday(date) };
    }),
  };
}

function dateKey(date: Date) {
  return formatDateKey(date.getFullYear(), date.getMonth() + 1, date.getDate());
}

function entriesForJob(
  job: SessionAutomationJob,
  windowStartMs: number,
  windowEndMs: number,
  displayTimeZone: string,
) {
  const { state } = job;
  const next = job.enabled ? state.next_run_at_ms : null;
  const entries: CalendarEntry[] = [];
  function record(run: AutomationRunRecord, index: number) {
    entries.push({ id: `${job.id}:recorded:${run.run_at_ms}:${index}`, job, run, startMs: run.run_at_ms });
  }
  state.run_history?.forEach(record);
  if (next != null) {
    entries.push({ id: `${job.id}:planned:${next}`, job, startMs: next, run: null });
  } else if (!entries.length && state.last_run_at_ms != null) {
    record({ run_at_ms: state.last_run_at_ms, status: state.last_status ?? "unknown", error: state.last_error }, 0);
  }
  for (const startMs of projectRecurringOccurrences(job, { windowStartMs, windowEndMs, displayTimeZone })) {
    entries.push({ id: `${job.id}:projected:${startMs}`, job, startMs, run: null, projected: true });
  }
  return entries;
}

type EntryActions = {
  formatTime: (ms: number) => string;
  copy: CalendarCopy;
  onInspect: (entry: CalendarEntry, trigger: HTMLElement) => void;
};

function CalendarEntryRow({ entry, formatTime, copy, onInspect, compact }:
  EntryActions & { entry: CalendarEntry; compact: boolean }) {
  const { job, run, projected } = entry;
  const name = job.name || job.id;
  const time = formatTime(entry.startMs);
  const running = !run && !projected && job.state.pending;
  const failed = run?.status === "error";
  const status = !run ? (projected ? (copy.projected ?? copy.planned) : running ? copy.running : copy.planned)
    : failed ? copy.failed : run.status === "ok" ? copy.completed
    : run.status === "skipped" ? copy.skipped : copy.recorded;
  return (
    <button type="button" aria-haspopup="dialog"
      data-projected={projected ? "true" : undefined}
      aria-label={`${name}, ${time}, ${status}${job.protected ? `, ${copy.system}` : ""}`}
      onClick={event => onInspect(entry, event.currentTarget)}
      className={cn(
        "flex w-full min-w-0 items-start gap-2 rounded-compact px-2 py-1.5 text-left text-[11px] leading-4",
        "transition-colors duration-150 hover:bg-foreground/[0.055] motion-reduce:transition-none",
        formControlFocusClassName,
        compact && "py-2 text-[12px]",
        failed && "bg-destructive/[0.045]",
      )}>
      <span className="min-w-0 flex-1">
        <span className={cn(
          "block truncate",
          run && !failed ? "font-normal text-muted-foreground"
            : projected ? "font-normal text-foreground/80" : "font-medium text-foreground",
        )}>{name}</span>
        <span className={cn("mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-ui-label leading-4", failed ? "text-destructive" : "text-muted-foreground")}>
          {running && <LoadingRing className="h-3 w-3" />}
          {failed && <CircleAlert className="h-3 w-3" aria-hidden />}
          <span className="tabular-nums">{time}</span>
          {(compact || run) && <span>{status}</span>}
          {job.protected && <span>{copy.system}</span>}
        </span>
      </span>
    </button>
  );
}

const visibleRows = 3;

function CalendarOverflowEntries({ entries, dayLabel, ...actions }:
  EntryActions & { entries: CalendarEntry[]; dayLabel: string }) {
  const [open, setOpen] = useState(false);
  const titleId = useId();
  const trigger = useRef<HTMLButtonElement>(null);
  const pending = useRef<CalendarEntry | null>(null);
  function select(entry: CalendarEntry) {
    pending.current = entry;
    setOpen(false);
  }
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <button ref={trigger} type="button" className={cn(
          "min-h-6 w-full rounded-compact px-2 py-1 text-left text-ui-label text-muted-foreground transition-colors duration-150 hover:bg-foreground/[0.055] hover:text-foreground motion-reduce:transition-none",
          formControlFocusClassName,
        )}>
          {actions.copy.more(entries.length - visibleRows)}
        </button>
      </PopoverTrigger>
      <PopoverContent align="start" side="right" collisionPadding={16} aria-labelledby={titleId}
        className="w-80 max-w-[calc(100vw-2rem)] overscroll-contain p-2"
        onCloseAutoFocus={event => {
          const entry = pending.current;
          pending.current = null;
          if (!entry || !trigger.current?.isConnected) return;
          event.preventDefault();
          actions.onInspect(entry, trigger.current);
        }}>
        <div className="mb-1 flex items-center gap-2 px-2 py-1">
          <h3 id={titleId} className="min-w-0 flex-1 text-[13px] font-semibold">{dayLabel}</h3>
          <Button type="button" variant="ghost" size="icon" className="h-8 w-8 shrink-0" aria-label={actions.copy.close} onClick={() => setOpen(false)}>
            <X className="h-4 w-4" aria-hidden />
          </Button>
        </div>
        {entries.map(entry => <CalendarEntryRow key={entry.id} entry={entry} {...actions} onInspect={select} compact />)}
      </PopoverContent>
    </Popover>
  );
}

export function AutomationCalendar({ jobs, loadingLabel, month, locale, timeZone, copy, onInspect, renderRunDialog }: AutomationCalendarProps) {
  const calendarRef = useRef<HTMLElement>(null);
  const [selected, setSelected] = useState<Pick<AutomationRunProps, "job" | "run" | "open"> & { trigger: HTMLElement }>();
  function inspect({ job, run }: CalendarEntry, trigger: HTMLElement) {
    if (run) setSelected({ job, run, trigger, open: true });
    else onInspect(job, trigger);
  }
  const [wide, setWide] = useState(true);
  useLayoutEffect(() => {
    const calendar = calendarRef.current;
    if (!calendar) return;
    function update(width: number) {
      if (!(width > 0)) return;
      const rem = Number.parseFloat(window.getComputedStyle(document.documentElement).fontSize);
      setWide(width >= 44 * (Number.isFinite(rem) && rem > 0 ? rem : 16));
    }
    const measure = () => update(calendar.getBoundingClientRect().width);
    measure();
    window.addEventListener("resize", measure);
    const observer = typeof ResizeObserver !== "undefined"
      ? new ResizeObserver(([entry]) => update(entry?.contentRect.width ?? calendar.getBoundingClientRect().width))
      : null;
    observer?.observe(calendar);
    return () => {
      window.removeEventListener("resize", measure);
      observer?.disconnect();
    };
  }, []);

  const activeTimeZone = useMemo(() => resolveCalendarTimeZone(jobs, timeZone), [jobs, timeZone]);
  const { monthKey, direction, monthLabel, weekdays, weekStart, format } = useAutomationMonth(month, locale);
  const today = dateKeyInTimeZone(Date.now(), activeTimeZone);
  const start = new Date(month.getFullYear(), month.getMonth(), month.getDate() - weekStart);
  const daysInMonth = new Date(month.getFullYear(), month.getMonth() + 1, 0).getDate();
  const dayCount = weekStart + daysInMonth > 35 ? 42 : 35;
  const gridDay = (index: number) => new Date(start.getFullYear(), start.getMonth(), start.getDate() + index);
  const endDate = gridDay(dayCount);
  const windowStartMs = zonedWallTimeToUtcMs(
    start.getFullYear(), start.getMonth() + 1, start.getDate(), 0, 0, activeTimeZone,
  ) ?? start.getTime();
  const windowEndMs = zonedWallTimeToUtcMs(
    endDate.getFullYear(), endDate.getMonth() + 1, endDate.getDate(), 0, 0, activeTimeZone,
  ) ?? endDate.getTime();
  const sorted = useMemo(
    () => jobs.flatMap(job => entriesForJob(job, windowStartMs, windowEndMs, activeTimeZone)).sort((a, b) => a.startMs - b.startMs),
    [jobs, windowStartMs, windowEndMs, activeTimeZone],
  );
  const entriesByDay = new Map<string, CalendarEntry[]>();
  for (const entry of sorted) {
    if (!(entry.startMs >= windowStartMs && entry.startMs < windowEndMs)) continue;
    const key = dateKeyInTimeZone(entry.startMs, activeTimeZone);
    if (!entriesByDay.has(key)) entriesByDay.set(key, []);
    entriesByDay.get(key)!.push(entry);
  }
  const days = Array.from({ length: dayCount }, (_, index) => {
    const day = gridDay(index);
    const key = dateKey(day);
    return { day, key, currentDay: key === today, entries: entriesByDay.get(key) ?? [] };
  });
  const formatDay = format({ day: "numeric" });
  const formatDayLabel = wide && format({ dateStyle: "full" });
  const formatAgenda = format({ month: "short", day: "numeric", weekday: "short" });
  const actions = {
    formatTime: format({ hour: "2-digit", minute: "2-digit", timeZone: activeTimeZone }),
    copy,
    onInspect: inspect,
  };
  const timezoneLabel = copy.timezone ? copy.timezone(activeTimeZone) : activeTimeZone;
  const row = (entry: CalendarEntry) => <CalendarEntryRow key={entry.id} entry={entry} {...actions} compact={!wide} />;
  const content = <>
    <div className="automation-calendar-header bg-foreground/[0.025]">
      {wide && <div className="automation-calendar-weekdays" aria-hidden>
        {weekdays.map(({ label }) => <div key={label}>{label}</div>)}
      </div>}
    </div>
    <SlideSwap contentKey={`${monthKey}:${wide ? "grid" : "agenda"}`} direction={direction}>
      {formatDayLabel ? <div className="automation-calendar-grid" aria-label={monthLabel}>
        <div className="automation-calendar-month">
          {days.map(({ day, key, currentDay, entries }) => {
            const currentMonth = day.getMonth() === month.getMonth();
            const dayLabel = formatDayLabel(day);
            return (
              <div key={key} className={cn("automation-calendar-day", !currentMonth && "bg-muted/15")} aria-label={dayLabel}>
                <div className="flex h-8 items-center justify-end px-2 pt-1">
                  <time dateTime={key} aria-current={currentDay ? "date" : undefined}
                    className={cn(
                      "inline-flex h-6 min-w-6 items-center justify-center rounded-full px-1 text-[11px] tabular-nums",
                      currentDay ? "bg-foreground font-medium text-background" : currentMonth ? "text-foreground" : "text-muted-foreground/55",
                    )}>
                    {formatDay(day)}
                  </time>
                </div>
                <div className="space-y-0.5 px-1 pb-1">
                  {loadingLabel ? <div className="flex h-7 items-center px-2"><div className="h-2.5 w-3/4 rounded bg-muted-foreground/15" /></div> : null}
                  {entries.slice(0, visibleRows).map(row)}
                  {entries.length > visibleRows && <CalendarOverflowEntries entries={entries} dayLabel={dayLabel} {...actions} />}
                </div>
              </div>
            );
          })}
        </div>
      </div> : <div className="automation-calendar-agenda px-3 py-2 sm:px-4">
        {loadingLabel ? <div>
          {[0, 1, 2].map(index => <div key={index} data-agenda-skeleton-row className="grid grid-cols-[5.25rem_minmax(0,1fr)] gap-2 py-2.5">
            <div className="pt-2"><div className="mt-1 h-2.5 w-16 rounded bg-muted-foreground/15" /></div>
            <div className="px-2 py-2">
              <div className="flex h-4 items-center"><div className="h-3 w-2/3 rounded bg-muted-foreground/20" /></div>
              <div className="mt-1 flex h-4 items-center"><div className="h-2.5 w-1/2 rounded bg-muted-foreground/15" /></div>
            </div>
          </div>)}
        </div> : entriesByDay.size ? (
          <ol>
            {days.filter(day => day.entries.length).map(({ key, day, currentDay, entries }) => (
              <li key={key} className="grid grid-cols-[5.25rem_minmax(0,1fr)] gap-2 py-2.5">
                <time className={cn("pt-2 text-[11px] leading-4 text-muted-foreground", currentDay && "font-semibold text-foreground")}>{formatAgenda(day)}</time>
                <div className="min-w-0 space-y-1">{entries.map(row)}</div>
              </li>
            ))}
          </ol>
        ) : (
          <div className="flex min-h-28 items-center justify-center text-[13px] text-muted-foreground">{copy.noEntries}</div>
        )}
      </div>}
    </SlideSwap>
    {!loadingLabel && (
      <div className="flex items-center justify-end border-t border-border/40 bg-foreground/[0.015] px-3 py-1.5 text-[11px] leading-4 text-muted-foreground"
        data-automation-calendar-timezone={activeTimeZone}>
        <span className="truncate">{timezoneLabel}</span>
      </div>
    )}
  </>;

  return (
    <section ref={calendarRef} tabIndex={-1} className="automation-calendar overflow-hidden">
      {loadingLabel ? <SkeletonStatus label={loadingLabel} className="">{content}</SkeletonStatus> : content}
      {selected && renderRunDialog({
        job: selected.job, run: selected.run, locale, open: selected.open,
        onOpenChange: open => setSelected(current => current && { ...current, open }),
        onCloseAutoFocus: event => {
          event.preventDefault();
          if (selected.open) return;
          setSelected(undefined);
          const target = selected.trigger.isConnected ? selected.trigger : calendarRef.current;
          target?.focus({ preventScroll: true });
        },
      })}
    </section>
  );
}
