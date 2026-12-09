import { lazy, Suspense, useEffect, useRef, useState } from "react";
import { CalendarClock, ChevronRight, CircleAlert } from "@/icons";
import type { TFunction } from "i18next";
import { useTranslation } from "react-i18next";

import type { AutomationAction } from "@/components/settings/system/AutomationsSettings";
import { SurfaceErrorBoundary } from "@/components/SurfaceErrorBoundary";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { SkeletonStatus } from "@/components/settings/shared/SkeletonStatus";
import {
  floatingPanelClassName,
  floatingPanelEmptyClassName,
  floatingPanelFooterClassName,
  floatingPanelHeaderClassName,
  floatingPanelListClassName,
  floatingPanelRowClassName,
  floatingPanelTitleClassName,
} from "@/components/ui/floating-surface";
import { HoverHint } from "@/components/ui/hover-hint";
import { BlurMorph, RollingNumber } from "@/components/ui/motion-primitives";
import { formControlFocusClassName } from "@/components/ui/form-control";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/components/ui/popover";
import { useOverlayEscapeFocus } from "@/hooks/useOverlayEscapeFocus";
import { useMediaQuery } from "@/hooks/useMediaQuery";
import { currentLocale } from "@/i18n";
import { fmtDateTime } from "@/lib/format-time";
import type {
  AutomationUpdatePayload,
  SessionAutomationJob,
} from "@/lib/types";
import { cn } from "@/lib/utils";

const AutomationDetailDialog = lazy(async () => {
  const module = await import("@/components/settings/system/AutomationsSettings");
  return { default: module.AutomationDetailDialog };
});
const AutomationEditDialog = lazy(async () => {
  const module = await import("@/components/settings/system/AutomationsSettings");
  return { default: module.AutomationEditDialog };
});
const AutomationDeleteDialog = lazy(async () => {
  const module = await import("@/components/settings/system/AutomationsSettings");
  return { default: module.AutomationDeleteDialog };
});

const RELATIVE_THRESHOLDS: [number, Intl.RelativeTimeFormatUnit][] = [
  [60, "second"],
  [60, "minute"],
  [24, "hour"],
  [7, "day"],
  [4.345, "week"],
  [12, "month"],
  [Number.POSITIVE_INFINITY, "year"],
];

export function SessionInfoPopoverView({ jobs, loading, loadFailed, now, onAction, onEdit,
  onSurfacesOpenChange, calendarHref, onOpenCalendar }: {
  jobs: SessionAutomationJob[];
  loading: boolean;
  loadFailed: boolean;
  now: number;
  onAction: (action: AutomationAction, job: SessionAutomationJob) => Promise<SessionAutomationJob[]>;
  onEdit: (job: SessionAutomationJob, values: AutomationUpdatePayload) => Promise<SessionAutomationJob[]>;
  onSurfacesOpenChange?: (open: boolean) => void;
  calendarHref?: string;
  onOpenCalendar?: () => void;
}) {
  const { t } = useTranslation("common");
  const mobile = useMediaQuery("(max-width: 767px)");
  const [open, setOpen] = useState(false);
  const escapeFocus = useOverlayEscapeFocus();
  const [inspectedJob, setInspectedJob] = useState<SessionAutomationJob | null>(null);
  // Keep requested dialogs mounted through their close and focus-restoration lifecycle.
  const [dialogsRequested, setDialogsRequested] = useState(false);
  const [detailOpen, setDetailOpen] = useState(false);
  const [actionKey, setActionKey] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [pendingEdit, setPendingEdit] = useState<SessionAutomationJob | null>(null);
  const [pendingDelete, setPendingDelete] = useState<SessionAutomationJob | null>(null);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const afterDetailClose = useRef<(() => void) | null>(null);
  const surfacesOpen = open || detailOpen || Boolean(pendingEdit) || Boolean(pendingDelete);
  useEffect(() => { onSurfacesOpenChange?.(surfacesOpen); }, [onSurfacesOpenChange, surfacesOpen]);
  useEffect(() => {
    const openInfo = () => {
      const node = triggerRef.current;
      if (!node || node.closest("[hidden]")) return;
      setOpen(true);
    };
    window.addEventListener("nanobot:open-session-info", openInfo);
    return () => window.removeEventListener("nanobot:open-session-info", openInfo);
  }, []);
  const selectedJob = inspectedJob;

  const inspectJob = (job: SessionAutomationJob) => {
    setDialogsRequested(true);
    setActionError(null);
    setInspectedJob(job);
    setOpen(false);
    setDetailOpen(true);
  };
  const handOffDetail = (next: () => void) => {
    setActionError(null);
    afterDetailClose.current = next;
    setDetailOpen(false);
  };
  const handleDetailCloseAutoFocus = (event: Event) => {
    event.preventDefault();
    if (detailOpen) return;
    setInspectedJob(null);
    triggerRef.current?.focus({ preventScroll: true });
    const next = afterDetailClose.current;
    afterDetailClose.current = null;
    next?.();
  };
  const updateInspectedJob = (nextJobs: SessionAutomationJob[], id: string) => {
    const nextJob = nextJobs.find((job) => job.id === id);
    if (nextJob) setInspectedJob(nextJob);
  };
  const handleAction = async (action: AutomationAction, job: SessionAutomationJob) => {
    const key = `${action}:${job.id}`;
    setActionKey(key);
    setActionError(null);
    try {
      const nextJobs = await onAction(action, job);
      if (action === "delete") {
        setPendingDelete(null);
        setInspectedJob(null);
      } else {
        updateInspectedJob(nextJobs, job.id);
      }
    } catch (error) {
      setActionError(error instanceof Error ? error.message : String(error));
    } finally {
      setActionKey(null);
    }
  };
  const handleEdit = async (job: SessionAutomationJob, values: AutomationUpdatePayload) => {
    const key = `update:${job.id}`;
    setActionKey(key);
    setActionError(null);
    try {
      const nextJobs = await onEdit(job, values);
      updateInspectedJob(nextJobs, job.id);
      setPendingEdit(null);
    } catch (error) {
      setActionError(error instanceof Error ? error.message : String(error));
    } finally {
      setActionKey(null);
    }
  };
  const detailPlaceholder = (failed: boolean) => (
    <Dialog open={detailOpen} onOpenChange={setDetailOpen}>
      <DialogContent aria-describedby={undefined} className="max-w-[520px]" onCloseAutoFocus={handleDetailCloseAutoFocus}>
        <DialogHeader><DialogTitle>{selectedJob?.name || selectedJob?.id}</DialogTitle></DialogHeader>
        {failed ? <p role="alert" className="text-sm text-destructive">{t("thread.sessionInfo.loadFailed")}</p> : (
          <SkeletonStatus label={t("thread.sessionInfo.loading")} className="space-y-3">
            <div className="h-24 rounded-control bg-muted/35" />
          </SkeletonStatus>
        )}
      </DialogContent>
    </Dialog>
  );
  const automationContent = loading && jobs.length === 0 ? (
    <SkeletonStatus label={t("thread.sessionInfo.loading")} className={floatingPanelListClassName}>
      {[0, 1, 2].map((index) => (
        <div
          key={index}
          data-session-job-skeleton
          className="flex min-h-8 w-full items-center gap-2 rounded-control px-2.5 py-1.5"
        >
          <div className="h-3.5 min-w-0 flex-1 rounded bg-muted-foreground/20" />
          <div className="flex shrink-0 items-center gap-1.5">
            <div className="h-1.5 w-1.5 rounded-full bg-muted-foreground/20" />
            <div className="h-3 w-16 rounded bg-muted-foreground/15" />
          </div>
        </div>
      ))}
    </SkeletonStatus>
  ) : loadFailed && jobs.length === 0 ? (
    <div className="flex items-center gap-2 rounded-control bg-destructive/10 px-2.5 py-2 text-[12.5px] text-destructive">
      <CircleAlert className="h-3.5 w-3.5 shrink-0" />
      {t("thread.sessionInfo.loadFailed")}
    </div>
  ) : jobs.length ? (
    <ul className={floatingPanelListClassName}>
      {jobs.map((job) => (
        <li key={job.id}>
          <AutomationRow job={job} now={now} onSelect={inspectJob} />
        </li>
      ))}
    </ul>
  ) : (
    <p className={floatingPanelEmptyClassName}>
      {t("thread.sessionInfo.empty")}
    </p>
  );

  const automationKey = loading && jobs.length === 0
    ? "loading"
    : loadFailed && jobs.length === 0
      ? "error"
      : jobs.length
        ? "list"
        : "empty";
  const automationBody = (
    <BlurMorph contentKey={automationKey} variant="block">
      {automationContent}
    </BlurMorph>
  );

  const countDisplay = loading && jobs.length === 0 ? (
    "-"
  ) : (
    <RollingNumber value={t("thread.sessionInfo.count", { count: jobs.length })} numericValue={jobs.length} />
  );
  const footerLink = (
    <div className={floatingPanelFooterClassName}>
      {calendarHref ? (
        <a
          href={calendarHref}
          onClick={onOpenCalendar}
          className={cn(floatingPanelRowClassName, "group justify-between")}
        >
          <span>{t("thread.sessionInfo.openCalendar")}</span>
          <ChevronRight className="h-3.5 w-3.5 shrink-0 text-muted-foreground/70 transition-transform duration-150 motion-safe:group-hover:translate-x-0.5" aria-hidden />
        </a>
      ) : (
        <button
          type="button"
          onClick={onOpenCalendar}
          className={cn(floatingPanelRowClassName, "group justify-between")}
        >
          <span>{t("thread.sessionInfo.openCalendar")}</span>
          <ChevronRight className="h-3.5 w-3.5 shrink-0 text-muted-foreground/70 transition-transform duration-150 motion-safe:group-hover:translate-x-0.5" aria-hidden />
        </button>
      )}
    </div>
  );
  const triggerButton = (
    <Button
      ref={triggerRef}
      {...(mobile ? {} : escapeFocus.triggerProps)}
      variant="ghost"
      size="icon"
      data-session-info-trigger
      aria-label={t("thread.header.sessionInfo")}
      onClick={mobile ? () => setOpen(true) : undefined}
      className={cn(
        "host-no-drag h-8 w-8 rounded-control text-muted-foreground/85",
        "hover:text-foreground",
      )}
    >
      <CalendarClock className="h-4 w-4" />
    </Button>
  );

  return (
    <>
      {mobile ? (
        <>
          {triggerButton}
          <Dialog open={open} onOpenChange={setOpen}>
            <DialogContent
              placement="bottom"
              aria-describedby={undefined}
              overlayClassName="bg-black/25 backdrop-blur-[8px]"
              className="gap-2 p-4 pt-5 pb-[max(1rem,env(safe-area-inset-bottom))] outline-none"
              onCloseAutoFocus={(event) => {
                if (detailOpen) event.preventDefault();
              }}
            >
              <DialogHeader className="flex flex-row items-center justify-between space-y-0 px-2 pb-1">
                <DialogTitle className="text-sm font-medium text-muted-foreground">
                  {t("thread.sessionInfo.automations")}
                </DialogTitle>
                <span className="shrink-0 text-[11.5px] tabular-nums text-muted-foreground/75">
                  {countDisplay}
                </span>
              </DialogHeader>
              {automationBody}
              {footerLink}
            </DialogContent>
          </Dialog>
        </>
      ) : (
        <Popover open={open} onOpenChange={setOpen}>
          <HoverHint content={t("thread.header.sessionInfo")} side="bottom" enabled={!surfacesOpen}>
            <PopoverTrigger asChild>{triggerButton}</PopoverTrigger>
          </HoverHint>
          <PopoverContent
            align="end"
            sideOffset={8}
            collisionPadding={8}
            aria-label={t("thread.sessionInfo.automations")}
            className={cn(
              floatingPanelClassName,
              "max-h-[min(var(--radix-popover-content-available-height),20rem)]",
            )}
            onEscapeKeyDown={escapeFocus.contentProps.onEscapeKeyDown}
            onCloseAutoFocus={(event) => {
              if (detailOpen) event.preventDefault();
              escapeFocus.contentProps.onCloseAutoFocus(event);
            }}
          >
            <header className={cn(floatingPanelHeaderClassName, "px-2.5")}>
              <span className={floatingPanelTitleClassName}>
                {t("thread.sessionInfo.automations")}
              </span>
              <span className="shrink-0 text-[11.5px] tabular-nums text-muted-foreground/75">
                {countDisplay}
              </span>
            </header>

            {automationBody}

            {footerLink}
          </PopoverContent>
        </Popover>
      )}

      {dialogsRequested ? <SurfaceErrorBoundary fallback={detailPlaceholder(true)}>
        <Suspense fallback={detailPlaceholder(false)}>
          <AutomationDetailDialog
            job={selectedJob}
            open={detailOpen}
            locale={currentLocale()}
            actionKey={actionKey}
            error={actionError}
            onOpenChange={setDetailOpen}
            onAction={handleAction}
            onRequestEdit={(job) => handOffDetail(() => setPendingEdit(job))}
            onRequestDelete={(job) => handOffDetail(() => setPendingDelete(job))}
            onCloseAutoFocus={handleDetailCloseAutoFocus}
          />
          <AutomationEditDialog
            job={pendingEdit}
            saving={actionKey === `update:${pendingEdit?.id ?? ""}`}
            error={pendingEdit ? actionError : null}
            onOpenChange={(nextOpen) => {
              if (!nextOpen) {
                setPendingEdit(null);
                setActionError(null);
              }
            }}
            onCancel={(job) => {
              setInspectedJob(job);
              setDetailOpen(true);
            }}
            onSave={handleEdit}
          />
          <AutomationDeleteDialog
            job={pendingDelete}
            deleting={actionKey === `delete:${pendingDelete?.id ?? ""}`}
            error={pendingDelete ? actionError : null}
            onOpenChange={(nextOpen) => {
              if (!nextOpen) {
                setPendingDelete(null);
                setActionError(null);
              }
            }}
            onConfirm={(job) => handleAction("delete", job)}
          />
        </Suspense>
      </SurfaceErrorBoundary> : null}
    </>
  );
}

function AutomationRow({
  job,
  now,
  onSelect,
}: {
  job: SessionAutomationJob;
  now: number;
  onSelect: (job: SessionAutomationJob) => void;
}) {
  const { t } = useTranslation("common");
  const nextRun = formatNextRun(job, t, now);
  const needsAttention = job.state.last_status === "error" || Boolean(job.state.last_error);
  const summary = needsAttention
    ? t("settings.automations.filters.failed", { defaultValue: "Needs attention" })
    : nextRun.label;
  const statusClass = job.enabled
    ? needsAttention
      ? "bg-destructive"
      : "bg-emerald-500"
    : "bg-muted-foreground/35";

  return (
    <button
      type="button"
      aria-haspopup="dialog"
      aria-label={`${job.name || job.id}, ${summary}`}
      onClick={() => onSelect(job)}
      className={cn(floatingPanelRowClassName, formControlFocusClassName)}
    >
      <span className="min-w-0 flex-1 truncate">{job.name || job.id}</span>
      <span
        className={cn(
          "inline-flex max-w-[48%] shrink-0 items-center gap-1.5 text-[11.5px]",
          needsAttention
            ? "font-medium text-destructive"
            : job.enabled
              ? "text-muted-foreground"
              : "text-muted-foreground/70",
        )}
        title={needsAttention ? summary : nextRun.title}
      >
        <span className={cn("h-1.5 w-1.5 shrink-0 rounded-full", statusClass)} aria-hidden />
        <span className="truncate">{summary}</span>
      </span>
    </button>
  );
}

function formatNextRun(job: SessionAutomationJob, t: TFunction, now: number) {
  const locale = currentLocale();
  if (!job.enabled) {
    return { label: t("thread.sessionInfo.next.disabled"), title: "" };
  }
  if (job.state.pending) {
    return { label: t("thread.sessionInfo.next.pending"), title: "" };
  }
  if (isLocalTriggerAutomation(job)) {
    return { label: t("thread.sessionInfo.next.local"), title: "" };
  }
  const next = job.state.next_run_at_ms;
  if (!next) {
    return { label: t("thread.sessionInfo.next.none"), title: "" };
  }
  return {
    label: t("thread.sessionInfo.next.label", { time: relativeTimeFrom(next, now, locale) }),
    title: fmtDateTime(next, locale),
  };
}

function isLocalTriggerAutomation(job: SessionAutomationJob): boolean {
  return job.kind === "local_trigger"
    || job.payload.kind === "local_trigger"
    || job.schedule.kind === "local";
}

function relativeTimeFrom(value: number, now: number, locale: string): string {
  let delta = (value - now) / 1000;
  const formatter = new Intl.RelativeTimeFormat(locale, { numeric: "auto" });
  for (const [step, unit] of RELATIVE_THRESHOLDS) {
    if (Math.abs(delta) < step) {
      return formatter.format(Math.round(delta), unit);
    }
    delta /= step;
  }
  return formatter.format(Math.round(delta), "year");
}
