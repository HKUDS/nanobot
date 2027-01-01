import { AnimatePresence, m } from "motion/react";
import { MessageSquare } from "@/icons";
import { useTranslation } from "react-i18next";

import { Button } from "@/components/ui/button";
import { MOTION_SPRINGS } from "@/components/ui/motion-presets";
import { useMotionAllowed } from "@/components/ui/motion-primitives";
import { currentLocale } from "@/i18n";
import { fmtDateTime } from "@/lib/format-time";
import type { SessionAutomationJob, SessionDeleteItem } from "@/lib/types";

const units = { day: 86_400_000, hour: 3_600_000, minute: 60_000, second: 1000 };
function duration(ms: number, locale: string) {
  const exact = Object.entries(units).find(([, size]) => ms >= size && ms % size === 0);
  const [unit, size] = exact ?? ["minute", units.minute] as const;
  return new Intl.NumberFormat(locale, {
    style: "unit", unit, unitDisplay: "long", maximumFractionDigits: exact ? 0 : 1,
  }).format(ms / size);
}

export function AutomationDeleteToastDetails({ groups, onExcludeSession }: {
  groups: { item: SessionDeleteItem; jobs: SessionAutomationJob[] }[];
  onExcludeSession: (key: string) => void;
}) {
  const { t } = useTranslation();
  const locale = currentLocale();
  const motionAllowed = useMotionAllowed();

  function schedule({ schedule, kind, payload }: SessionAutomationJob) {
    if (schedule.kind === "at" && schedule.at_ms) {
      return t("settings.automations.schedule.at", { time: fmtDateTime(schedule.at_ms, locale) });
    }
    if (schedule.kind === "every" && schedule.every_ms) {
      return t("settings.automations.schedule.every", { duration: duration(schedule.every_ms, locale) });
    }
    if (schedule.kind === "cron" && schedule.expr) return schedule.expr;
    const local = kind === "local_trigger" || schedule.kind === "local" || payload.kind === "local_trigger";
    return t(local ? "settings.automations.commandCondition" : "settings.automations.schedule.custom");
  }

  function jobRow(job: SessionAutomationJob) {
    const failed = job.state.last_status === "error" || job.state.last_error;
    const dot = !job.enabled ? "bg-muted-foreground/35" : failed ? "bg-destructive" : "bg-emerald-500";
    return (
      <li key={job.id} className="flex items-center justify-between gap-3 rounded-lg px-2 py-1 text-[12.5px] leading-5 transition-colors hover:bg-muted/45">
        <div className="flex min-w-0 items-center gap-2">
          <span aria-hidden="true" className={`h-1.5 w-1.5 shrink-0 rounded-full ${dot}`} />
          <span className="min-w-0 truncate text-foreground/90">{job.name || job.id}</span>
        </div>
        {job.enabled ? (
          <span className="shrink-0 text-[11.5px] leading-4 tabular-nums text-muted-foreground">{schedule(job)}</span>
        ) : (
          <span className="shrink-0 rounded-full bg-muted px-2.5 py-0.5 text-[11px] font-medium leading-4 text-muted-foreground">
            {t("settings.automations.status.paused")}
          </span>
        )}
      </li>
    );
  }

  return (
    <div className="max-h-64 divide-y divide-border/60 overflow-y-auto overscroll-contain">
      <AnimatePresence mode="popLayout" initial={false}>
        {groups.map(({ item, jobs }) => (
          <m.section key={item.key} layout={motionAllowed} initial={false}
            exit={motionAllowed ? { opacity: 0, height: 0, scale: 0.97 } : undefined}
            transition={MOTION_SPRINGS.smooth} className="overflow-hidden px-3.5 py-2.5">
            <div className="flex items-center justify-between gap-3">
              <div className="flex min-w-0 items-center gap-2">
                <MessageSquare aria-hidden="true" className="h-3.5 w-3.5 shrink-0 text-muted-foreground/80" />
                <span className="min-w-0 truncate text-[13px] font-medium leading-5 text-foreground">{item.label}</span>
              </div>
              <Button type="button" variant="ghost" size="sm"
                aria-label={t("toast.excludeSessionAria", { title: item.label })}
                onClick={() => onExcludeSession(item.key)}
                className="h-6 shrink-0 rounded-full border border-border/70 bg-background/70 px-2.5 text-[11.5px] font-medium leading-4 text-muted-foreground transition-[color,background-color,border-color,transform] duration-150 hover:border-border hover:bg-muted/75 hover:text-foreground motion-safe:active:scale-95">
                {t("toast.excludeSession")}
              </Button>
            </div>
            <ul className="mt-1.5 space-y-0.5 pl-[1.375rem]">{jobs.map(jobRow)}</ul>
          </m.section>
        ))}
      </AnimatePresence>
    </div>
  );
}
