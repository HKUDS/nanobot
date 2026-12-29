import { lazy, Suspense, useEffect, useRef, useState } from "react";
import { CalendarClock, ChevronRight, CircleAlert } from "@/icons";
import { useTranslation } from "react-i18next";

import type { AutomationAction } from "@/components/settings/system/AutomationsSettings";
import { useAutomationDeletion } from "@/components/AutomationDeletion";
import { SurfaceErrorBoundary } from "@/components/SurfaceErrorBoundary";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { SkeletonStatus } from "@/components/settings/shared/SkeletonStatus";
import {
  floatingPanelClassName, floatingPanelEmptyClassName, floatingPanelFooterClassName,
  floatingPanelHeaderClassName, floatingPanelListClassName, floatingPanelRowClassName, floatingPanelTitleClassName,
} from "@/components/ui/floating-surface";
import { HoverHint } from "@/components/ui/hover-hint";
import { BlurMorph, RollingNumber } from "@/components/ui/motion-primitives";
import { formControlFocusClassName } from "@/components/ui/form-control";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { useOverlayEscapeFocus } from "@/hooks/useOverlayEscapeFocus";
import { useMediaQuery } from "@/hooks/useMediaQuery";
import { currentLocale } from "@/i18n";
import { fmtDateTime, relativeDuration } from "@/lib/format-time";
import type { AutomationUpdatePayload, SessionAutomationJob } from "@/lib/types";
import { cn } from "@/lib/utils";

const dialogs = () => import("@/components/settings/system/AutomationsSettings");
const AutomationDetailDialog = lazy(async () => ({ default: (await dialogs()).AutomationDetailDialog }));
const AutomationEditDialog = lazy(async () => ({ default: (await dialogs()).AutomationEditDialog }));

export function SessionInfoPopoverView({ jobs: allJobs, loading, loadFailed, now, onAction, onEdit,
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
  // Undefined until first inspection. Keep the lazy dialogs mounted after close
  // and retain the selected job until focus has returned from the detail view.
  const [selectedJob, setSelectedJob] = useState<SessionAutomationJob | null>();
  const [detailOpen, setDetailOpen] = useState(false);
  const [actionKey, setActionKey] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [pendingEdit, setPendingEdit] = useState<SessionAutomationJob | null>(null);
  const deletion = useAutomationDeletion();
  const jobs = allJobs.filter(job => !deletion.pending.has(job.id));
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const afterDetailClose = useRef<(() => void) | null>(null);
  const surfacesOpen = open || detailOpen || Boolean(pendingEdit);
  useEffect(() => { onSurfacesOpenChange?.(surfacesOpen); }, [onSurfacesOpenChange, surfacesOpen]);
  useEffect(() => {
    const openInfo = () => {
      const node = triggerRef.current;
      if (node && !node.closest("[hidden]")) setOpen(true);
    };
    window.addEventListener("nanobot:open-session-info", openInfo);
    return () => window.removeEventListener("nanobot:open-session-info", openInfo);
  }, []);

  const inspect = (job: SessionAutomationJob) => {
    setActionError(null);
    setSelectedJob(job);
    setOpen(false);
    setDetailOpen(true);
  };
  const handOff = (next: () => void) => {
    setActionError(null);
    afterDetailClose.current = next;
    setDetailOpen(false);
  };
  const onCloseAutoFocus = (event: Event) => {
    event.preventDefault();
    if (detailOpen) return;
    setSelectedJob(null);
    triggerRef.current?.focus({ preventScroll: true });
    const next = afterDetailClose.current;
    afterDetailClose.current = null;
    next?.();
  };
  const update = async (job: SessionAutomationJob, action: AutomationAction | AutomationUpdatePayload) => {
    const editing = typeof action !== "string";
    setActionKey(`${editing ? "update" : action}:${job.id}`);
    setActionError(null);
    try {
      const next = editing ? await onEdit(job, action) : await onAction(action, job);
      const updated = next.find(item => item.id === job.id);
      if (updated) setSelectedJob(updated);
      if (editing) setPendingEdit(null);
    } catch (error) {
      setActionError(error instanceof Error ? error.message : String(error));
    } finally {
      setActionKey(null);
    }
  };
  const detail = { open: detailOpen, onOpenChange: setDetailOpen };
  const loadingLabel = t("thread.sessionInfo.loading");
  const failedLabel = t("thread.sessionInfo.loadFailed");
  const placeholder = (failed: boolean) => (
    <Dialog {...detail}>
      <DialogContent aria-describedby={undefined} className="max-w-[520px]" onCloseAutoFocus={onCloseAutoFocus}>
        <DialogHeader><DialogTitle>{selectedJob?.name || selectedJob?.id}</DialogTitle></DialogHeader>
        {failed ? <p role="alert" className="text-sm text-destructive">{failedLabel}</p> : (
          <SkeletonStatus label={loadingLabel} className="space-y-3">
            <div className="h-24 rounded-control bg-muted/35" />
          </SkeletonStatus>
        )}
      </DialogContent>
    </Dialog>
  );

  const status = jobs.length ? "list" : loading ? "loading" : loadFailed ? "error" : "empty";
  const hasFailed = jobs.some(job => job.state?.last_status === "error" || Boolean(job.state?.last_error));
  const label = hasFailed ? t("thread.sessionInfo.triggerNeedsAttention") : t("thread.header.sessionInfo");
  const title = t("thread.sessionInfo.automations");
  const trigger = (
    <Button ref={triggerRef} {...(mobile ? {} : escapeFocus.triggerProps)} variant="ghost" size="icon"
      data-session-info-trigger data-has-failed-automation={hasFailed ? "true" : undefined}
      aria-label={label} onClick={mobile ? () => setOpen(true) : undefined}
      className="host-no-drag relative h-8 w-8 rounded-control text-muted-foreground/85 hover:text-foreground">
      <CalendarClock className="h-4 w-4" />
      {hasFailed && (
        <span
          data-testid="session-info-failure-badge"
          aria-hidden
          className="pointer-events-none absolute end-1 top-1 h-2 w-2 rounded-full bg-destructive ring-2 ring-background"
        />
      )}
    </Button>
  );
  const Header = mobile ? DialogHeader : "header";
  const Title = mobile ? DialogTitle : "span";
  const CalendarLink = calendarHref ? "a" : "button";
  const body = <>
    <Header className={mobile ? "flex flex-row items-center justify-between space-y-0 px-2 pb-1" : cn(floatingPanelHeaderClassName, "px-2.5")}>
      <Title className={mobile ? "text-sm font-medium text-muted-foreground" : floatingPanelTitleClassName}>{title}</Title>
      <span className="shrink-0 text-[11.5px] tabular-nums text-muted-foreground/75">
        {status === "loading" ? "-" : <RollingNumber value={t("thread.sessionInfo.count", { count: jobs.length })} numericValue={jobs.length} />}
      </span>
    </Header>
    <BlurMorph contentKey={status} variant="block">
      {status === "loading" ? (
        <SkeletonStatus label={loadingLabel} className={floatingPanelListClassName}>
          {[0, 1, 2].map(index => (
            <div key={index} data-session-job-skeleton className="flex min-h-8 [@media(pointer:coarse)]:min-h-11 w-full items-center gap-2 rounded-control px-2.5 py-1.5">
              <div className="h-3.5 min-w-0 flex-1 rounded bg-muted-foreground/20" />
              <div className="flex shrink-0 items-center gap-1.5">
                <div className="h-1.5 w-1.5 rounded-full bg-muted-foreground/20" />
                <div className="h-3 w-16 rounded bg-muted-foreground/15" />
              </div>
            </div>
          ))}
        </SkeletonStatus>
      ) : status === "error" ? (
        <div className="flex items-center gap-2 rounded-control bg-destructive/10 px-2.5 py-2 text-[12.5px] text-destructive">
          <CircleAlert className="h-3.5 w-3.5 shrink-0" />
          {failedLabel}
        </div>
      ) : status === "list" ? (
        <ul className={floatingPanelListClassName}>
          {jobs.map(job => <li key={job.id}><AutomationRow job={job} now={now} onSelect={inspect} /></li>)}
        </ul>
      ) : <p className={floatingPanelEmptyClassName}>{t("thread.sessionInfo.empty")}</p>}
    </BlurMorph>
    <div className={floatingPanelFooterClassName}>
      <CalendarLink {...(calendarHref ? { href: calendarHref } : { type: "button" as const })}
        onClick={onOpenCalendar} className={cn(floatingPanelRowClassName, "group justify-between")}>
        <span>{t("thread.sessionInfo.openCalendar")}</span>
        <ChevronRight className="h-3.5 w-3.5 shrink-0 text-muted-foreground/70 transition-transform duration-150 motion-safe:group-hover:translate-x-0.5" aria-hidden />
      </CalendarLink>
    </div>
  </>;
  const panel = { open, onOpenChange: setOpen };
  const preventDetailBlur = (event: Event) => {
    if (detailOpen) event.preventDefault();
    if (!mobile) escapeFocus.contentProps.onCloseAutoFocus(event);
  };
  return <>
    {mobile ? <>
      {trigger}
      <Dialog {...panel}>
        <DialogContent placement="bottom" aria-describedby={undefined} onCloseAutoFocus={preventDetailBlur}
          overlayClassName="bg-black/25 backdrop-blur-[8px]"
          className="gap-2 p-4 pt-5 pb-[max(1rem,env(safe-area-inset-bottom))] outline-none">
          {body}
        </DialogContent>
      </Dialog>
    </> : (
      <Popover {...panel}>
        <HoverHint content={label} side="bottom" enabled={!surfacesOpen}>
          <PopoverTrigger asChild>{trigger}</PopoverTrigger>
        </HoverHint>
        <PopoverContent align="end" sideOffset={8} collisionPadding={8} aria-label={title}
          className={cn(floatingPanelClassName, "max-h-[min(var(--radix-popover-content-available-height),20rem)]")}
          onEscapeKeyDown={escapeFocus.contentProps.onEscapeKeyDown} onCloseAutoFocus={preventDetailBlur}>
          {body}
        </PopoverContent>
      </Popover>
    )}
    {selectedJob !== undefined && <SurfaceErrorBoundary fallback={placeholder(true)}>
      <Suspense fallback={placeholder(false)}>
        <AutomationDetailDialog {...detail} job={selectedJob} locale={currentLocale()} actionKey={actionKey} error={actionError}
          onAction={(action, job) => update(job, action)} onCloseAutoFocus={onCloseAutoFocus}
          onRequestEdit={job => handOff(() => setPendingEdit(job))}
          onRequestDelete={job => handOff(() => deletion.stage(job, () => onAction("delete", job)))} />
        <AutomationEditDialog job={pendingEdit} saving={actionKey === `update:${pendingEdit?.id ?? ""}`}
          error={pendingEdit ? actionError : null} onCancel={inspect} onSave={update}
          onOpenChange={next => {
            if (next) return;
            setPendingEdit(null);
            setActionError(null);
          }} />
      </Suspense>
    </SurfaceErrorBoundary>}
  </>;
}

function AutomationRow({ job, now, onSelect }: {
  job: SessionAutomationJob; now: number; onSelect: (job: SessionAutomationJob) => void;
}) {
  const { t } = useTranslation("common");
  const name = job.name || job.id;
  const { last_status, last_error, next_run_at_ms: next, pending } = job.state;
  const failed = last_status === "error" || Boolean(last_error);
  const local = job.kind === "local_trigger" || job.payload.kind === "local_trigger" || job.schedule.kind === "local";
  const state = !job.enabled ? "disabled" : pending ? "pending" : local ? "local" : !next ? "none" : null;
  const label = failed ? t("settings.automations.filters.failed", { defaultValue: "Needs attention" })
    : state ? t(`thread.sessionInfo.next.${state}`) : t("thread.sessionInfo.next.label", { time: relativeDuration(next! - now, currentLocale()) });
  const title = failed ? label : state ? "" : fmtDateTime(next, currentLocale());
  const dot = !job.enabled ? "bg-muted-foreground/35" : failed ? "bg-destructive" : "bg-emerald-500";
  return <button type="button" aria-haspopup="dialog" aria-label={`${name}, ${label}`} onClick={() => onSelect(job)}
    className={cn(floatingPanelRowClassName, formControlFocusClassName)}>
    <span className="min-w-0 flex-1 truncate">{name}</span>
    <span title={title} className={cn("inline-flex max-w-[48%] shrink-0 items-center gap-1.5 text-[11.5px]",
      failed ? "font-medium text-destructive" : job.enabled ? "text-muted-foreground" : "text-muted-foreground/70")}>
      <span className={cn("h-1.5 w-1.5 shrink-0 rounded-full", dot)} aria-hidden />
      <span className="truncate">{label}</span>
    </span>
  </button>;
}
