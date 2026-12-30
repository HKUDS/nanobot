import { useEffect, useId, useMemo, useRef, useState } from "react";
import { AnimatePresence, m } from "motion/react";
import { LoadingRing } from "@/components/ui/loading-ring";
import type { FormEvent, ReactNode } from "react";
import type { TFunction } from "i18next";
import {
  CircleAlert,
  Clipboard,
  Info,
  ListFilter,
  MoreHorizontal,
} from "@/icons";
import { useTranslation } from "react-i18next";

import { channelTranslator } from "@/channel-plugins/i18n";
import { channelUiOwner, channelUiPresentation } from "@/channel-plugins/registry";
import { AutomationCalendar, calendarWindow } from "@/components/settings/system/AutomationCalendar";
import { fetchAutomationCalendar } from "@/lib/api";
import { SkeletonStatus } from "@/components/settings/shared/SkeletonStatus";
import { TimezonePicker } from "@/components/settings/shared/TimezonePicker";
import { useUnsavedDialogGuard } from "@/components/settings/shared/useUnsavedDialogGuard";
import { AutomationRunDialog } from "@/components/settings/system/AutomationRunDialog";
import { AutomationChatBinding, type AutomationChatNames, type ChangeAutomationChat } from "@/components/settings/system/AutomationChatBinding";
import { AutomationRunAtPicker, parseAutomationRunAt } from "@/components/settings/system/AutomationRunAtPicker";
import {
  formatDateTimeInputInTimeZone, getLocalTimeZone, resolveCalendarTimeZone, resolveValidTimeZone, wallClockParts,
} from "@/components/settings/system/automation-schedule-projection";
import {
  modelPresetOptionsFromSettings,
  toModelBadgeInfo,
} from "@/components/thread/model-preset";
import { ThreadComposer } from "@/components/thread/ThreadComposer";
import { Button } from "@/components/ui/button";
import { BLUR_MORPH_TRANSITION } from "@/components/ui/motion-presets";
import { AnimatedPresencePanel, BlurMorph, MorphCopyIcon, useMotionAllowed } from "@/components/ui/motion-primitives";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@/components/ui/tooltip";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuRadioGroup, DropdownMenuRadioItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { ExpandableText } from "@/components/ui/expandable-text";
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  dialogHeaderIconButtonClassName,
} from "@/components/ui/dialog";
import { formControlFocusClassName } from "@/components/ui/form-control";
import { Input } from "@/components/ui/input";
import { compactModalFooter } from "@/components/ui/layer-parts";
import { SegmentedControl } from "@/components/ui/segmented-control";
import { Textarea } from "@/components/ui/textarea";
import { useAutomationDeletion } from "@/components/AutomationDeletion";
import { LocalToastViewport, ToastProvider } from "@/components/ui/toast";
import { SystemSettingsScope, useSettingsError } from "./SystemSettingsFeedback";
import { displayTitle } from "@/lib/format";
import { useCopyFeedback } from "@/hooks/useCopyFeedback";
import { fmtDateTime, relativeTime } from "@/lib/format-time";
import type { SendAttachment, SendOptions } from "@/hooks/useNanobotStream";
import type {
  AutomationsPayload,
  AutomationUpdatePayload,
  ChatSummary,
  SessionAutomationJob,
  SettingsPayload,
} from "@/lib/types";
import { Scrollbar } from "@/components/ui/scrollbar";
import { cn } from "@/lib/utils";

export type AutomationFilter = "all" | "active" | "paused" | "failed" | "system";
export type AutomationAction = "enable" | "disable" | "delete" | "run";

const EMPTY_TITLE_OVERRIDES: Record<string, string> = {};
const EMPTY_SESSIONS: ChatSummary[] = [];

type AutomationsSettingsProps = {
  token?: string;
  payload: AutomationsPayload | null;
  titleOverrides?: Record<string, string>;
  sessions?: readonly ChatSummary[];
  settingsSnapshot?: SettingsPayload | null;
  loading: boolean;
  filter: AutomationFilter;
  actionKey: string | null;
  error: string | null;
  onFilterChange: (value: AutomationFilter) => void;
  onAction: (action: AutomationAction, job: SessionAutomationJob) => void | Promise<void>;
  onRequestEdit: (job: SessionAutomationJob) => void;
  onRequestDelete: (job: SessionAutomationJob) => void;
  onStartChat?: (
    content: string,
    images?: SendAttachment[],
    options?: SendOptions,
    modelPreset?: string | null,
  ) => boolean | void | Promise<boolean | void>;
  onManageModels?: () => void;
  returnToDetailJob?: SessionAutomationJob | null;
  onReturnToDetailHandled?: () => void;
  onChangeChat?: ChangeAutomationChat;
};

export function AutomationsSettings(props: AutomationsSettingsProps) {
  return (
    <SystemSettingsScope scope="automations">
      <AutomationsSettingsInner {...props} />
    </SystemSettingsScope>
  );
}

function currentMonth(timeZone: string) {
  const { year, month } = wallClockParts(Date.now(), timeZone);
  return new Date(year, month - 1, 1);
}

type Translate = (key: string, fallback: string, values?: Record<string, unknown>) => string;

function useAutomationText() {
  const { t, i18n } = useTranslation();
  const tx: Translate = (key, defaultValue, values) => t(key, { defaultValue, ...values });
  return { t, tx, locale: i18n.resolvedLanguage || i18n.language };
}

function useCalendarEstimates(token: string, jobs: SessionAutomationJob[], month: Date, locale: string, zone: string) {
  const { start, days } = calendarWindow(month, locale);
  // The task list polls every five seconds. Only a changed schedule or window needs new estimates.
  const schedules = jobs.filter(job => job.enabled && !job.delete_after_run && ["cron", "every"].includes(job.schedule.kind))
    .map(job => [job.id, job.schedule, job.state.next_run_at_ms]);
  const key = token && schedules.length ? JSON.stringify([token, start, days, zone, schedules]) : null;
  const [result, setResult] = useState<{ key: string; runs?: Record<string, number[]>; error?: string }>();
  useEffect(() => {
    if (!key) return;
    const controller = new AbortController();
    const { signal } = controller;
    void fetchAutomationCalendar(token, start, days, zone, signal).then(
      runs => { if (!signal.aborted) setResult({ key, runs }); },
      error => { if (!signal.aborted) setResult({ key, error: error.message }); },
    );
    return () => controller.abort();
  }, [key, start, days, zone, token]);
  const current = result?.key === key ? result : undefined;
  useSettingsError("automation-calendar", current?.error);
  return current?.runs;
}

function AutomationsSettingsInner({
  token = "",
  payload, loading, filter, actionKey, error,
  titleOverrides = EMPTY_TITLE_OVERRIDES,
  sessions = EMPTY_SESSIONS,
  settingsSnapshot = null,
  onFilterChange, onAction,
  onRequestEdit, onRequestDelete, onStartChat, onManageModels,
  returnToDetailJob = null, onReturnToDetailHandled,
  onChangeChat,
}: AutomationsSettingsProps) {
  const { t, tx, locale } = useAutomationText();
  const motionAllowed = useMotionAllowed();
  const chatNames: AutomationChatNames = useMemo(() => new Map(sessions.flatMap(session => (
    session.handle ? [[session.handle.id, {
      title: displayTitle(session, titleOverrides, t("chat.newChat")),
      handle: session.handle.name,
    }] as const] : []
  ))), [sessions, titleOverrides, t]);
  const jobs = useMemo(() => (payload?.jobs ?? []).map((job) => {
    const origin = job.origin;
    if (origin?.channel !== "websocket") return job;
    const title = displayTitle({
      key: origin.session_key ?? "", title: origin.title, preview: origin.preview ?? "",
    }, titleOverrides, t("chat.newChat"));
    return title === origin.title ? job : { ...job, origin: { ...origin, title } };
  }), [payload, titleOverrides, t]);
  const [inspectedJob, setInspectedJob] = useState<SessionAutomationJob | null>(null);
  const [detailOpen, setDetailOpen] = useState(false);
  const [localModelPreset, setLocalModelPreset] = useState<string | null>(null);
  const [view, setView] = useState<"tasks" | "calendar">("calendar");
  const [browsedMonth, setMonth] = useState<Date | null>(null);
  const pageTitle = useRef<HTMLHeadingElement | null>(null);
  const selectedTrigger = useRef<HTMLElement | null>(null);
  const afterDetailClose = useRef<((job: SessionAutomationJob) => void) | null>(null);
  const lastActionJobIdRef = useRef<string | null>(null);
  const hadErrorRef = useRef(false);
  if (actionKey) {
    const colon = actionKey.indexOf(":");
    if (colon !== -1 && colon + 1 < actionKey.length) {
      lastActionJobIdRef.current = actionKey.slice(colon + 1);
    }
  } else if (!error && hadErrorRef.current) {
    lastActionJobIdRef.current = null;
  }
  hadErrorRef.current = Boolean(error);
  const { pending } = useAutomationDeletion();
  const groups = useMemo(() => {
    const grouped: Record<AutomationFilter, SessionAutomationJob[]> = {
      all: [], active: [], paused: [], failed: [], system: [],
    };
    for (const job of jobs) {
      if (job.protected || pending.has(job.id)) continue;
      grouped.all.push(job);
      const status = automationStatusKey(job);
      if (status === "active" || status === "running") grouped.active.push(job);
      if (status === "paused") grouped.paused.push(job);
      // A disabled or currently running job can also have a failed last run.
      if (job.state.last_status === "error") grouped.failed.push(job);
    }
    return grouped;
  }, [jobs, pending]);
  const filtered = groups[filter];
  const calendarZone = resolveCalendarTimeZone(filtered, settingsSnapshot?.agent?.timezone);
  const month = browsedMonth ?? currentMonth(calendarZone);
  const estimates = useCalendarEstimates(view === "calendar" ? token : "", filtered, month, locale, calendarZone);
  const initialLoading = loading && !payload;
  const loadingLabel = initialLoading ? tx("settings.automations.loading", "Loading automations...") : undefined;
  const noEntries = filtered.length ? tx("settings.automations.calendar.noEntries", "No runs in this month.")
    : groups.all.length ? tx("settings.automations.noMatches", "No automations match this view.")
    : tx("settings.automations.empty", "No automations yet.");
  const liveSelectedJob = jobs.find((job) => job.id === inspectedJob?.id);
  const selectedJob = liveSelectedJob ?? inspectedJob;
  const summaryOptions = [
    { value: "all", label: tx("settings.automations.filters.all", "All") },
    { value: "active", label: tx("settings.automations.filters.active", "Active") },
    { value: "paused", label: tx("settings.automations.filters.paused", "Disabled") },
    { value: "failed", label: tx("settings.automations.filters.failed", "Needs attention") },
  ] as const;
  const activeModelPreset = localModelPreset && (!settingsSnapshot || settingsSnapshot.model_presets?.some(preset => preset.name === localModelPreset))
    ? localModelPreset : settingsSnapshot?.agent.model_preset || "default";
  const modelPresetOptions = useMemo(
    () => modelPresetOptionsFromSettings(settingsSnapshot),
    [settingsSnapshot],
  );
  const modelBadge = useMemo(
    () => toModelBadgeInfo(settingsSnapshot?.agent.model ?? null, settingsSnapshot, activeModelPreset),
    [activeModelPreset, settingsSnapshot],
  );
  const modelBadgeLabel = modelBadge.needsSetup
    ? tx("thread.composer.configureModel", "Set up model")
    : modelBadge.label;

  useEffect(() => {
    if (liveSelectedJob) setInspectedJob(liveSelectedJob);
    else setDetailOpen(false);
  }, [liveSelectedJob]);

  useEffect(() => {
    if (!returnToDetailJob) return;
    const currentJob = jobs.find((job) => job.id === returnToDetailJob.id) ?? returnToDetailJob;
    setInspectedJob(currentJob);
    setDetailOpen(true);
    onReturnToDetailHandled?.();
  }, [jobs, onReturnToDetailHandled, returnToDetailJob]);

  const inspectJob = (job: SessionAutomationJob, trigger: HTMLElement) => {
    selectedTrigger.current = trigger;
    setInspectedJob(job);
    setDetailOpen(true);
  };
  const handleAction = (action: AutomationAction, job: SessionAutomationJob) => {
    lastActionJobIdRef.current = job.id;
    return onAction(action, job);
  };
  const errorOwnerJobId = lastActionJobIdRef.current;
  const detailScopedError = detailOpen && errorOwnerJobId === selectedJob?.id ? error : null;
  const pageScopedError = !detailOpen && !errorOwnerJobId ? error : null;
  useSettingsError("automations:page", pageScopedError && localizedAutomationError(pageScopedError, tx));
  const handOff = (callback: (job: SessionAutomationJob) => void) => {
    afterDetailClose.current = callback;
    setDetailOpen(false);
  };
  const filterLabel = filter === "all" ? tx("settings.automations.filter", "Filter") : tx("settings.automations.filteredBy", "Filter: {{status}}", {
    status: summaryOptions.find((option) => option.value === filter)?.label,
  });
  const filters = groups.all.length ? (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button variant="ghost" size="sm" aria-label={filterLabel} title={filter === "all" ? filterLabel : undefined}
          className={cn("h-8 text-[12px]", filter === "all" ? "w-8 p-0 text-muted-foreground" : "gap-1.5 bg-background text-foreground")}>
          <ListFilter className="h-4 w-4" aria-hidden />
          {filter !== "all" ? filterLabel : null}
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" aria-label={tx("settings.automations.filter", "Filter")}>
        <DropdownMenuRadioGroup value={filter} onValueChange={(value) => {
          const option = summaryOptions.find((item) => item.value === value);
          if (option) onFilterChange(option.value);
        }}>
          {summaryOptions.map((option) => (
            <DropdownMenuRadioItem key={option.value} value={option.value} className="gap-6">
              <span>{option.label}</span>
              <span className="ms-auto tabular-nums text-muted-foreground">{groups[option.value].length}</span>
            </DropdownMenuRadioItem>
          ))}
        </DropdownMenuRadioGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  ) : null;

  const calendarControl = (tag: "h2" | "div", key: string, className: string, children: ReactNode) => {
    const Tag = tag;
    if (!motionAllowed) return view === "calendar" && <Tag className={className}>{children}</Tag>;
    const MotionTag = m[tag];
    const hidden = { opacity: 0, scale: 0.96, filter: "blur(3px)" };
    return (
      <AnimatePresence mode="popLayout" initial={false}>
        {view === "calendar" && (
          <MotionTag key={key} className={className}
            initial={hidden} exit={hidden} animate={{ opacity: 1, scale: 1, filter: "blur(0px)" }}
            transition={BLUR_MORPH_TRANSITION}>
            {children}
          </MotionTag>
        )}
      </AnimatePresence>
    );
  };
  const monthLabel = new Intl.DateTimeFormat(locale, { month: "long", year: "numeric" }).format(month);
  const monthButton = (offset: number, label: string) => (
    <Button type="button" variant="ghost" size="icon" className="h-8 w-8 text-muted-foreground"
      aria-label={label} onClick={() => setMonth(new Date(month.getFullYear(), month.getMonth() + offset, 1))}>
      <span className="text-lg leading-none" aria-hidden>{offset < 0 ? "‹" : "›"}</span>
    </Button>
  );

  return (
    <div className="automations-page">
      <header className="settings-feature-header mb-7">
        <h1 ref={pageTitle} tabIndex={-1} className="text-[24px] font-normal leading-tight tracking-normal text-foreground outline-none sm:text-[28px]">
          {tx("settings.nav.automations", "Automations")}
        </h1>
      </header>

      <div className="settings-stack">
        {onStartChat ? (
          <div
            className="automation-create-composer"
            aria-label={tx("settings.automations.create", "Create automation")}
          >
            <ThreadComposer
              onSend={(content, images, options) => onStartChat(
                content.trim(), images, { ...options, intent: "create_automation" }, localModelPreset,
              )}
              inputAriaLabel={tx("settings.automations.createInput", "Describe an automation")}
              placeholder={tx(
                "settings.automations.createPrompt",
                "What would you like nanobot to automate?",
              )}
              autoFocus={false}
              expandable={false}
              modelLabel={modelBadgeLabel}
              modelDetail={modelBadge.model}
              modelPreset={activeModelPreset}
              modelPresets={modelPresetOptions}
              onModelPresetChange={setLocalModelPreset}
              modelProvider={modelBadge.provider}
              modelProviderLabel={modelBadge.providerLabel}
              modelNeedsSetup={modelBadge.needsSetup}
              onModelBadgeClick={modelBadge.needsSetup ? onManageModels : undefined}
              onManageModels={onManageModels}
            />
          </div>
        ) : null}

        <div className="automation-panel liquid-glass-panel overflow-hidden rounded-panel">
          <div className="automation-panel-toolbar bg-foreground/[0.025]">
            <div className="automation-view-switch" role="group" aria-label={tx("settings.automations.views.label", "Automation view")}>
              <SegmentedControl
                value={view}
                className="rounded-[var(--radius-panel)] bg-[var(--automation-view-track)]"
                itemClassName="min-h-8 rounded-[calc(var(--radius-panel)-0.25rem)]"
                indicatorClassName="rounded-[calc(var(--radius-panel)-0.25rem)]"
                options={[
                  { value: "tasks", label: tx("settings.automations.views.tasks", "Tasks") },
                  { value: "calendar", label: tx("settings.automations.views.calendar", "Calendar") },
                ]}
                onChange={setView}
              />
            </div>
            {calendarControl("h2", "calendar-month-heading", "shrink-0 text-[13px] font-normal text-muted-foreground",
              motionAllowed ? <BlurMorph contentKey={`${month.getFullYear()}-${month.getMonth()}`} inline>{monthLabel}</BlurMorph> : monthLabel,
            )}
            {filters || initialLoading ? <div className="automation-panel-filters min-w-0">{filters ?? <div className="h-8 w-8" aria-hidden />}</div> : null}
            {calendarControl("div", "calendar-navigation", "automation-calendar-navigation flex shrink-0 items-center gap-1", <>
              <Button type="button" variant="ghost" size="sm" className="h-8 rounded-full bg-background/60 px-3.5 text-[12px] text-foreground"
                onClick={() => setMonth(null)}>
                {tx("settings.automations.calendar.today", "Today")}
              </Button>
              {monthButton(-1, tx("settings.automations.calendar.previousMonth", "Previous month"))}
              {monthButton(1, tx("settings.automations.calendar.nextMonth", "Next month"))}
            </>)}
          </div>
          <BlurMorph contentKey={view} variant="block">
            {view === "tasks" && loadingLabel !== undefined ? (
              <SkeletonStatus label={loadingLabel} className="space-y-1 p-1">
                {[0, 1, 2].map((index) => <div key={index} data-automation-task-skeleton className="px-3 py-3">
                  <div className="flex h-[21px] items-center"><div className="h-3.5 w-2/5 rounded bg-muted-foreground/20" /></div>
                  <div className="mt-1 flex h-5 items-center"><div className="h-3 w-1/4 rounded bg-muted-foreground/15" /></div>
                </div>)}
              </SkeletonStatus>
            ) : view === "tasks" ? (
              <section className="p-1" aria-label={tx("settings.automations.views.tasks", "Tasks")}>
                {filtered.length ? (
                  <ul className="space-y-1">
                    {filtered.map((job) => {
                      const status = automationStatusKey(job);
                      const emphasizedStatus = status === "running" || status === "failed" || status === "paused";
                      return (
                        <li key={job.id}>
                          <button
                            type="button"
                            aria-haspopup="dialog"
                            onClick={(event) => inspectJob(job, event.currentTarget)}
                            className={cn("flex w-full min-w-0 flex-wrap items-center justify-between gap-x-6 gap-y-2 rounded-control px-3 py-3 text-start transition-colors hover:bg-foreground/[0.045] motion-reduce:transition-none", formControlFocusClassName)}
                          >
                            <span className="min-w-0 flex-1 basis-48">
                              <span className="block truncate text-[14px] font-medium text-foreground">{job.name || job.id}</span>
                              <span className="mt-1 flex flex-wrap gap-x-3 gap-y-1 text-[12px] leading-5 text-muted-foreground">
                                <span>{formatAutomationSchedule(job, locale, tx)}</span>
                              </span>
                            </span>
                            {emphasizedStatus ? (
                              <span className={cn("inline-flex items-center gap-1.5 text-[12px]", status === "failed" ? "text-destructive" : "text-muted-foreground")}>
                                {status === "running" ? <LoadingRing className="h-3.5 w-3.5" /> : null}
                                {status === "failed" ? <CircleAlert className="h-3.5 w-3.5" aria-hidden /> : null}
                                {tx(`settings.automations.status.${status}`, status === "paused" ? "Disabled" : status === "running" ? "Running" : "Failed")}
                              </span>
                            ) : null}
                          </button>
                        </li>
                      );
                    })}
                  </ul>
                ) : (
                  <p className="px-3 py-10 text-center text-[13px] text-muted-foreground">{noEntries}</p>
                )}
              </section>
            ) : (
              <AutomationCalendar
                renderRunDialog={(props) => <AutomationRunDialog token={token} {...props} />}
                jobs={filtered}
                estimates={estimates}
                loadingLabel={loadingLabel}
                month={month}
                locale={locale}
                timeZone={calendarZone}
                copy={{
                  planned: tx("settings.automations.calendar.planned", "Planned"),
                  projected: tx("settings.automations.calendar.projected", "Scheduled"),
                  recorded: tx("settings.automations.calendar.recorded", "Recorded"),
                  running: tx("settings.automations.status.running", "Running"),
                  failed: tx("settings.automations.status.failed", "Failed"),
                  more: (count) => tx("settings.automations.calendar.more", "+{{count}} more", { count }),
                  timezone: (tz) => tx("settings.automations.calendar.timezone", "Timezone: {{timezone}}", { timezone: tz }),
                  close: tx("common.close", "Close"),
                  system: tx("settings.automations.filters.system", "System"),
                  noEntries,
                  completed: tx("settings.automations.status.completed", "Completed"),
                  skipped: tx("settings.automations.skipped", "Skipped"),
                }}
                onInspect={inspectJob}
              />
            )}
          </BlurMorph>
        </div>

      </div>

      <AutomationDetailDialog
        token={token}
        chatNames={chatNames}
        onChangeChat={onChangeChat}
        job={selectedJob}
        open={detailOpen}
        locale={locale}
        actionKey={actionKey}
        error={detailScopedError}
        onOpenChange={setDetailOpen}
        onAction={handleAction}
        onRequestEdit={() => handOff(onRequestEdit)}
        onRequestDelete={() => handOff(onRequestDelete)}
        onCloseAutoFocus={(event) => {
          event.preventDefault();
          if (detailOpen) return;
          setInspectedJob(null);
          const target = selectedTrigger.current?.isConnected
            ? selectedTrigger.current : pageTitle.current;
          target?.focus({ preventScroll: true });
          const next = afterDetailClose.current;
          afterDetailClose.current = null;
          if (liveSelectedJob) next?.(liveSelectedJob);
        }}
      />
    </div>
  );
}

type DetailProps = Pick<AutomationsSettingsProps,
  "actionKey" | "error" | "onAction" | "onRequestEdit" | "onRequestDelete"
> & { locale: string };

type DetailDialogProps = DetailProps & Pick<AutomationsSettingsProps, "token" | "onChangeChat"> & {
  chatNames?: AutomationChatNames;
  job: SessionAutomationJob | null;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onCloseAutoFocus?: (event: Event) => void;
};

export function AutomationDetailDialog({
  token = "", chatNames, onChangeChat, job, open, onOpenChange, onCloseAutoFocus, ...details
}: DetailDialogProps) {
  const [bindingState, setBindingState] = useState({ dirty: false, saving: false });
  useEffect(() => {
    if (!open) setBindingState({ dirty: false, saving: false });
  }, [open, job?.id]);
  const bindingGuard = useUnsavedDialogGuard({
    dirty: open && bindingState.dirty,
    busy: bindingState.saving,
    onDiscard: () => onOpenChange(false),
  });
  const panel = (chatPicker?: ReactNode) => job && (
    <AutomationDetailPanel key={job.id} {...details} job={job} chatPicker={chatPicker} />
  );
  return <>
    <Dialog open={open} onOpenChange={(next) => { if (next) onOpenChange(true); else bindingGuard.requestDismiss(); }}>
      {job ? (
        <DialogContent
          padding="none"
          showCloseButton={false}
          aria-describedby={undefined}
          {...(!open ? { inert: "", "aria-hidden": true } : {})}
          className={cn(
            "flex max-h-[calc(100dvh-2rem)] max-w-[520px] flex-col text-sm font-normal leading-normal text-foreground",
            job.protected && "max-w-[440px]",
          )}
          onEscapeKeyDown={(event) => { bindingGuard.guardEvent(event); }}
          onPointerDownOutside={(event) => { bindingGuard.guardEvent(event); }}
          onCloseAutoFocus={onCloseAutoFocus}
        >
          <ToastProvider scopeKey={job.id}>
            <LocalToastViewport surface="catalog" />
            {job.chat_binding_revision && onChangeChat ? (
              <AutomationChatBinding key={job.id} job={job} token={token} chatNames={chatNames} onSave={onChangeChat}
                onDraftStateChange={setBindingState}>{panel}</AutomationChatBinding>
            ) : panel()}
          </ToastProvider>
        </DialogContent>
      ) : null}
    </Dialog>
    {bindingGuard.confirmation}
  </>;
}

function AutomationDetailPanel({
  job, locale, actionKey, error, onAction, onRequestEdit, onRequestDelete, chatPicker,
}: DetailProps & { chatPicker?: ReactNode; job: SessionAutomationJob }) {
  const { t, tx } = useAutomationText();
  useSettingsError(`automations:detail:${job.id}`, error && localizedAutomationError(error, tx));
  const originHref = job.origin?.channel === "websocket" && job.origin.session_key
    ? `#/chat/${encodeURIComponent(job.origin.session_key)}` : null;
  const localTrigger = isLocalTriggerAutomation(job);
  const command = job.trigger?.command || job.payload.command || "";
  const nextRun = !localTrigger && formatAutomationNext(job, tx);
  const message = typeof job.payload.message === "string" ? job.payload.message : "";
  const hasMessage = message.trim().length > 0;
  const timezone = job.schedule.kind === "cron" ? job.schedule.tz?.trim() || null : null;
  const [messageExpanded, setMessageExpanded] = useState(false);
  const messageId = useId();
  const { copied: commandCopied, copy: handleCopyCommand } = useCopyFeedback(command);
  const messageNeedsExpansion = hasMessage && (message.length > 360 || message.split(/\r?\n/).length > 6);
  const messagePreview = hasMessage && <>
    <ExpandableText id={messageId} expanded={messageExpanded || !messageNeedsExpansion} lines={6} className="whitespace-pre-wrap break-words text-sm leading-normal text-foreground [overflow-wrap:anywhere]">
      {message}
    </ExpandableText>
    {messageNeedsExpansion && <button type="button" aria-expanded={messageExpanded} aria-controls={messageId} onClick={() => setMessageExpanded(!messageExpanded)} className="mt-2 rounded-sm text-sm text-muted-foreground underline-offset-4 hover:text-foreground hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">
      {messageExpanded ? t("settings.automations.message.showLess") : t("settings.automations.message.showMore")}
    </button>}
  </>;
  const busy = Boolean(actionKey);
  const canManage = !job.protected;
  const canToggle = job.enabled || Boolean(job.origin);
  const canRun = Boolean(job.origin) && job.enabled && !job.state.pending;
  const { last_status, last_run_at_ms, next_run_at_ms } = job.state;
  const lastStatus = last_status === "ok" ? tx("settings.automations.status.completed", "Completed")
    : last_status === "error" ? tx("settings.automations.status.failed", "Failed")
    : last_status === "skipped" ? tx("settings.automations.skipped", "Skipped") : last_status;
  const infoLabel = tx("settings.automations.taskInfo", "Task information");

  const infoPopover = (
    <Popover>
      <TooltipProvider>
        <Tooltip>
          <TooltipTrigger asChild>
            <PopoverTrigger asChild>
              <button type="button" className={dialogHeaderIconButtonClassName} aria-label={infoLabel}>
                <Info className="h-4 w-4" aria-hidden />
              </button>
            </PopoverTrigger>
          </TooltipTrigger>
          <TooltipContent>{infoLabel}</TooltipContent>
        </Tooltip>
      </TooltipProvider>
      <PopoverContent side="bottom" align="end" collisionPadding={16}
        aria-label={infoLabel}
        className="w-80 max-w-[calc(100vw-2rem)] p-4 text-sm font-normal">
        <dl>
          <AutomationDetail label={tx("settings.automations.labels.schedule", "Schedule")}>
            {formatAutomationSchedule(job, locale, tx)}
          </AutomationDetail>
          {!localTrigger ? (
            <AutomationDetail label={tx("settings.automations.sort.next", "Next run")}
              title={next_run_at_ms ? fmtDateTime(next_run_at_ms, locale) : nextRun || undefined}>
              {nextRun}
            </AutomationDetail>
          ) : null}
          <AutomationDetail label={tx("settings.automations.sort.last", "Last run")} title={last_run_at_ms ? fmtDateTime(last_run_at_ms, locale) : undefined}>
            {last_run_at_ms
              ? <span className="flex flex-wrap gap-x-3 gap-y-1">
                  {lastStatus ? <span>{lastStatus}</span> : null}
                  <span>{relativeTime(last_run_at_ms)}</span>
                </span>
              : lastStatus || tx("settings.automations.neverRun", "Not run yet")}
          </AutomationDetail>
          {timezone ? (
            <AutomationDetail label={tx("settings.automations.fields.timezone", "Timezone")}>{timezone}</AutomationDetail>
          ) : null}
          {job.delete_after_run ? <AutomationDetail label={tx("settings.automations.oneShot", "One-time")}>{tx("settings.automations.oneShotHint", "Removed after running")}</AutomationDetail> : null}
          {job.created_at_ms ? <AutomationDetail label={tx("settings.automations.labels.created", "Created")}>{fmtDateTime(job.created_at_ms, locale)}</AutomationDetail> : null}
          {job.updated_at_ms ? <AutomationDetail label={tx("settings.automations.labels.updated", "Updated")}>{fmtDateTime(job.updated_at_ms, locale)}</AutomationDetail> : null}
          <AutomationDetail label="ID"><span className="break-all font-mono">{job.id}</span></AutomationDetail>
        </dl>
      </PopoverContent>
    </Popover>
  );

  return (
    <>
      <DialogHeader chrome showCloseButton actions={infoPopover}>
        <DialogTitle className="min-w-0 break-words text-lg font-medium leading-snug tracking-normal text-balance">{job.name || job.id}</DialogTitle>
        {(actionKey === `enable:${job.id}` || actionKey === `disable:${job.id}`) && <p role="status" className="text-xs text-muted-foreground">{t("settings.actions.saving")}</p>}
      </DialogHeader>
      <div className="min-h-0 overflow-y-auto overscroll-contain px-6 pb-5 pt-1">
        <Scrollbar />
        <div className="space-y-4">
          {canManage && localTrigger ? (
            <>
              <section data-trigger-latest-message>
                <div className="mb-2 select-none text-ui-label text-muted-foreground">
                  {tx("settings.automations.trigger.latestMessage", "Latest message")}
                </div>
                {hasMessage ? (
                  <div
                    data-trigger-message-preview
                    className="rounded-control border border-border/60 bg-secondary/45 px-3.5 py-2.5"
                  >
                    {messagePreview}
                  </div>
                ) : (
                  <p
                    data-trigger-message-empty
                    className="rounded-control border border-dashed border-border/65 bg-muted/25 px-3.5 py-2.5 text-sm leading-normal text-muted-foreground"
                  >
                    {tx("settings.automations.trigger.noMessageYet", "No message received yet")}
                  </p>
                )}
              </section>
              {command.trim() ? (
                <section data-trigger-command>
                  <div className="mb-2 flex items-center justify-between gap-3">
                    <span className="select-none text-ui-label text-muted-foreground">
                      {tx("settings.automations.fields.command", "Command")}
                    </span>
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      className="-my-1.5 -me-2 h-7 shrink-0 gap-1.5 px-2 text-ui-label font-normal text-muted-foreground hover:text-foreground"
                      onClick={handleCopyCommand}
                    >
                      <MorphCopyIcon icon={Clipboard} copied={commandCopied} className="h-3.5 w-3.5" />
                      <BlurMorph contentKey={commandCopied ? "copied" : "copy"} inline>
                        {commandCopied ? tx("settings.automations.commandCopied", "Copied") : tx("settings.automations.copyCommand", "Copy")}
                      </BlurMorph>
                    </Button>
                  </div>
                  <pre className="m-0 overflow-x-auto rounded-control border border-border/60 bg-muted/35 px-3.5 py-2.5 font-mono text-xs leading-relaxed text-foreground/90">
                    <code className="select-text whitespace-pre-wrap break-words [overflow-wrap:anywhere]">
                      {command}
                    </code>
                  </pre>
                </section>
              ) : null}
            </>
          ) : canManage && hasMessage ? <section>{messagePreview}</section> : null}
          {job.state.last_error ? <AutomationError message={job.state.last_error} className="mb-0" /> : null}
          {chatPicker ?? (canManage && job.origin?.channel && job.origin.channel !== "websocket" ? (
            <dl>
              <AutomationDetail label={tx("settings.automations.labels.origin", "Linked chat")}>
                {automationChannelLabel(job.origin.channel, t)}
              </AutomationDetail>
            </dl>
          ) : null)}
        </div>
      </div>
      {canManage ? (
        <DialogFooter chrome className="justify-start">
          <DropdownMenu modal={false}>
            <DropdownMenuTrigger asChild><Button size="icon" variant="ghost" disabled={busy} aria-label={tx("settings.automations.moreActions", "More actions")} className="-ms-4 h-11 w-11 rounded-full text-muted-foreground sm:-ms-3 sm:h-9 sm:w-9"><MoreHorizontal className="h-4 w-4" aria-hidden /></Button></DropdownMenuTrigger>
            <DropdownMenuContent side="top" align="start">
              <DropdownMenuItem disabled={busy || !canToggle} onSelect={() => void onAction(job.enabled ? "disable" : "enable", job)}>{job.enabled ? tx("settings.automations.pause", "Disable") : tx("settings.automations.resume", "Enable")}</DropdownMenuItem>
              {originHref ? <DropdownMenuItem asChild><a href={originHref}>{tx("settings.automations.emptyAction", "Open a chat")}</a></DropdownMenuItem> : null}
              <DropdownMenuSeparator />
              <DropdownMenuItem tone="destructive" disabled={busy} onSelect={() => onRequestDelete(job)}>{tx("settings.automations.delete", "Delete")}</DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
          <div className="ml-auto flex items-center gap-2">
            <Button variant={localTrigger ? "secondary" : "ghost"} size="sm" className="h-11 font-normal sm:h-9" disabled={busy} onClick={() => onRequestEdit(job)}>{tx("settings.automations.edit", "Edit")}</Button>
            {!localTrigger ? <Button variant="secondary" size="sm" className="h-11 font-normal sm:h-9" aria-busy={actionKey === `run:${job.id}`} disabled={busy || !canRun} onClick={() => void onAction("run", job)}>{actionKey === `run:${job.id}` && <LoadingRing className="mr-1.5 h-3.5 w-3.5" />}{tx("settings.automations.runNow", "Run now")}</Button> : null}
          </div>
        </DialogFooter>
      ) : null}
    </>
  );
}

function AutomationError({ message, className }: { message: string; className?: string }) {
  const { tx } = useAutomationText();
  return <p role="alert" className={cn("mb-4 flex items-start gap-2 text-[13px] leading-5 text-destructive", className)}>
    <CircleAlert className="mt-0.5 h-4 w-4 shrink-0" aria-hidden />
    <span className="min-w-0 break-words [overflow-wrap:anywhere]">
      {localizedAutomationError(message, tx)}
    </span>
  </p>;
}

function localizedAutomationError(message: string, tx: Translate) {
  if (!message.toLowerCase().includes("legacy cron payload is missing channel/to")) return message;
  return tx("settings.automations.errors.legacyMissingDestination",
    "This older automation is missing its delivery destination. Recreate it from the linked chat to continue.");
}

function AutomationDetail({ label, title, children }: { label: ReactNode; title?: string; children: ReactNode }) {
  return (
    <div className="grid min-w-0 grid-cols-[minmax(6.5rem,0.75fr)_minmax(0,1.75fr)] items-start gap-4 py-2.5 text-sm leading-normal">
      <dt className="text-muted-foreground">{label}</dt>
      <dd className="min-w-0 break-words text-start text-foreground [overflow-wrap:anywhere]" title={title}>{children}</dd>
    </div>
  );
}

const INTERVALS = [
  { value: "second", ms: 1000, label: "Seconds" },
  { value: "minute", ms: 60_000, label: "Minutes" },
  { value: "hour", ms: 3_600_000, label: "Hours" },
  { value: "day", ms: 86_400_000, label: "Days" },
] as const;
type AutomationEveryUnit = typeof INTERVALS[number]["value"];
type ScheduleKind = NonNullable<AutomationUpdatePayload["schedule"]>["kind"];
type EditField = "name" | "message" | ScheduleKind;

function useAutomationDialogFocus() {
  const previousFocus = useRef<HTMLElement | null>(null);
  return {
    onOpenAutoFocus: (event: Event) => {
      previousFocus.current = document.activeElement instanceof HTMLElement
        ? document.activeElement : null;
      event.preventDefault();
      if (event.target instanceof HTMLElement) event.target.focus({ preventScroll: true });
    },
    onCloseAutoFocus: (event: Event) => {
      event.preventDefault();
      previousFocus.current?.focus({ preventScroll: true });
    },
  };
}

type AutomationEditDraft = Record<EditField, string> & {
  scheduleKind: ScheduleKind;
  everyUnit: AutomationEveryUnit;
  tz: string;
};

export function AutomationEditDialog({
  job,
  saving,
  error,
  timeZone,
  onOpenChange,
  onCancel,
  onSave,
}: {
  job: SessionAutomationJob | null;
  saving: boolean;
  error?: string | null;
  timeZone?: string;
  onOpenChange: (open: boolean) => void;
  onCancel?: (job: SessionAutomationJob) => void;
  onSave: (job: SessionAutomationJob, values: AutomationUpdatePayload) => void | Promise<void>;
}) {
  const dialogFocus = useAutomationDialogFocus();
  const { t, tx, locale } = useAutomationText();
  const resolvedTimeZone = useMemo(
    () => resolveValidTimeZone(timeZone) ?? getLocalTimeZone(),
    [timeZone],
  );
  const runAtTimeZone = resolveValidTimeZone(timeZone);
  const [initialDraft, setInitialDraft] = useState<AutomationEditDraft>(() => automationDraftFromJob(job, runAtTimeZone));
  const [draft, setDraft] = useState<AutomationEditDraft>(() => initialDraft);
  const id = useId();
  useEffect(() => {
    const next = automationDraftFromJob(job, runAtTimeZone);
    setInitialDraft(next);
    setDraft(next);
  }, [job, runAtTimeZone]);
  const update = (changes: Partial<AutomationEditDraft>) => setDraft(prev => ({ ...prev, ...changes }));
  const localTrigger = isLocalTriggerAutomation(job);
  const { errors, payload } = automationEdit(draft, job?.schedule, localTrigger, t, runAtTimeZone);
  const hasValidationError = Object.values(errors).some(Boolean);
  const preview = !localTrigger && draft.scheduleKind === "cron" && !errors.cron
    ? formatCronScheduleSummary(draft.cron, locale, tx)
    : null;
  const errorId = (key: EditField) => errors[key] ? `${id}-${key}-error` : undefined;
  const labelClass = "block text-ui-label font-medium text-muted-foreground";
  const field = (key: EditField, control: ReactNode) => (
    <div className="space-y-1.5">
      {control}
      {errors[key] ? (
        <p id={errorId(key)} role="alert" className="text-[12px] leading-4 text-destructive">{errors[key]}</p>
      ) : key === "cron" && preview ? (
        <p id={`${id}-cron-preview`} className="text-[12px] leading-4 text-muted-foreground">{preview}</p>
      ) : null}
    </div>
  );
  const input = (key: Exclude<EditField, "at">, title: string) => {
    const binding = {
      value: draft[key],
      "aria-invalid": Boolean(errors[key]) || undefined,
      "aria-describedby": errorId(key) ?? (key === "cron" && preview ? `${id}-cron-preview` : undefined),
      onChange: (event: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement>) => update({ [key]: event.target.value }),
    };
    return (
      <label className="block space-y-1.5">
        <span className={labelClass}>{title}</span>
        {key === "message" ? (
          <Textarea {...binding} rows={4} className="max-h-52 min-h-24 resize-none rounded-xl text-ui leading-5 [field-sizing:content] aria-[invalid=true]:border-destructive" />
        ) : (
          <Input {...binding}
            {...(key === "every" ? { type: "number", min: 1, step: 1 } : {})}
            placeholder={key === "cron" ? "0 9 * * *" : undefined}
            className={cn(key === "cron" && "font-mono text-[13px]", "aria-[invalid=true]:border-destructive")}
          />
        )}
      </label>
    );
  };
  const timezone = tx("settings.automations.fields.timezone", "Timezone");
  const scheduleLabel = tx("settings.automations.fields.scheduleType", "Schedule type");
  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!saving && job && !hasValidationError) void onSave(job, payload);
  };
  const changeOpen = (open: boolean) => {
    if (!open && saving) return;
    onOpenChange(open);
    if (!open && job) onCancel?.(job);
  };
  const dirty = Boolean(job) && JSON.stringify(draft) !== JSON.stringify(initialDraft);
  const dismissGuard = useUnsavedDialogGuard({ dirty, busy: saving, onDiscard: () => changeOpen(false) });

  return <>
    <Dialog
      open={Boolean(job)}
      onOpenChange={(open) => { if (open) changeOpen(true); else dismissGuard.requestDismiss(); }}
    >
      {job ? (
        <DialogContent
          {...dialogFocus}
          aria-describedby={undefined}
          showCloseButton={!saving}
          className="grid-cols-1 p-5 sm:p-6"
          onPointerDownOutside={(event) => { dismissGuard.guardEvent(event); }}
          onEscapeKeyDown={(event) => {
            if (event.target instanceof Element && event.target.closest("[data-automation-date-calendar]")) {
              event.preventDefault();
              return;
            }
            dismissGuard.guardEvent(event);
          }}
        >
          <form className="space-y-4" onSubmit={submit}>
            <DialogHeader>
              <DialogTitle className="text-base tracking-tight">{tx("settings.automations.editTitle", "Edit automation")}</DialogTitle>
            </DialogHeader>

            <div className="space-y-3">
              {field("name", input("name", tx("settings.automations.fields.name", "Name")))}
              {!localTrigger && <>
                {field("message", input("message", tx("settings.automations.fields.message", "Message")))}
                <div className="space-y-1.5">
                  <span className={labelClass}>{scheduleLabel}</span>
                  <SegmentedControl<ScheduleKind>
                    className="w-full"
                    itemClassName="flex-1 whitespace-normal px-1 py-1.5 text-ui [overflow-wrap:anywhere]"
                    mode="radio"
                    ariaLabel={scheduleLabel}
                    value={draft.scheduleKind}
                    options={[
                      { value: "every", label: tx("settings.automations.scheduleTypes.every", "Interval") },
                      { value: "cron", label: tx("settings.automations.scheduleTypes.cron", "Cron") },
                      { value: "at", label: tx("settings.automations.scheduleTypes.at", "Once") },
                    ]}
                    onChange={scheduleKind => update({ scheduleKind })}
                  />
                </div>
                <BlurMorph contentKey={draft.scheduleKind} variant="block">
                  {field(draft.scheduleKind, draft.scheduleKind === "every" ? (
                    <div className="grid gap-2 sm:grid-cols-[minmax(0,1fr)_10rem]">
                      {input("every", tx("settings.automations.fields.every", "Every"))}
                      <label className="block space-y-1.5">
                        <span className={labelClass}>{tx("settings.automations.fields.unit", "Unit")}</span>
                        <select
                          value={draft.everyUnit}
                          onChange={event => update({ everyUnit: event.target.value as AutomationEveryUnit })}
                          className={cn(
                            "glass-control h-10 w-full rounded-full border px-3 text-ui text-foreground transition-colors",
                            formControlFocusClassName,
                          )}
                        >
                          {INTERVALS.map(({ value, label }) => (
                            <option key={value} value={value}>{tx(`settings.automations.everyUnits.${value}`, label)}</option>
                          ))}
                        </select>
                      </label>
                    </div>
                  ) : draft.scheduleKind === "cron" ? (
                    <div className="grid gap-2 sm:grid-cols-[minmax(0,1fr)_12rem]">
                      {input("cron", tx("settings.automations.fields.cronExpression", "Cron expression"))}
                      <div className="space-y-1.5">
                        <label htmlFor={`${id}-tz`} className={labelClass}>{timezone}</label>
                        <TimezonePicker
                          id={`${id}-tz`}
                          aria-label={timezone}
                          value={draft.tz || resolvedTimeZone}
                          disabled={saving}
                          onChange={tz => update({ tz })}
                        />
                      </div>
                    </div>
                  ) : (
                    <AutomationRunAtPicker
                      value={draft.at}
                      onChange={at => update({ at })}
                      disabled={saving}
                      errorId={errorId("at")}
                      timeZone={runAtTimeZone}
                    />
                  ))}
                </BlurMorph>
              </>}

              <AnimatedPresencePanel open={Boolean(error)}>
                {error ? <AutomationError message={error} /> : null}
              </AnimatedPresencePanel>
            </div>

            <DialogFooter className={compactModalFooter}>
              <Button
                type="button"
                variant="ghost"
                onClick={() => changeOpen(false)}
                disabled={saving}
              >
                {tx("settings.automations.cancel", "Cancel")}
              </Button>
              <Button type="submit" disabled={hasValidationError || saving}>
                {saving ? <LoadingRing className="mr-2 h-4 w-4" /> : null}
                {tx("settings.automations.save", "Save")}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      ) : null}
    </Dialog>
    {dismissGuard.confirmation}
  </>;
}

function isLocalTriggerAutomation(job: SessionAutomationJob | null) {
  return job?.kind === "local_trigger" || job?.payload.kind === "local_trigger" || job?.schedule.kind === "local";
}

function automationStatusKey(job: SessionAutomationJob) {
  const { pending, last_status, next_run_at_ms } = job.state;
  if (pending) return "running";
  if (!job.enabled) return "paused";
  if (last_status === "error") return "failed";
  if (isLocalTriggerAutomation(job) || next_run_at_ms) return "active";
  return job.delete_after_run && last_status === "ok" ? "completed" : "idle";
}

function automationDraftFromJob(job: SessionAutomationJob | null, timeZone?: string): AutomationEditDraft {
  const schedule = job?.schedule;
  const ms = schedule?.every_ms ?? 3_600_000;
  const exact = exactInterval(ms);
  return {
    name: job?.name ?? "",
    message: job?.payload.message ?? "",
    scheduleKind: schedule?.kind === "at" || schedule?.kind === "cron" ? schedule.kind : "every",
    every: String(exact ? ms / exact.ms : Math.max(1, Math.round(ms / 60_000))),
    everyUnit: exact?.value ?? "minute",
    cron: schedule?.expr ?? "0 9 * * *",
    tz: schedule?.tz ?? "",
    at: formatDateTimeInputInTimeZone(schedule?.at_ms ?? Date.now() + 3_600_000, timeZone),
  };
}

function exactInterval(ms: number) {
  return [...INTERVALS].reverse().find(unit => ms >= unit.ms && ms % unit.ms === 0);
}

const CRON_WEEKDAYS = ["SUN", "MON", "TUE", "WED", "THU", "FRI", "SAT"];
const CRON_FIELDS = [
  { min: 0, max: 59 },
  { min: 0, max: 23 },
  { min: 1, max: 31 },
  { min: 1, max: 12, names: ["JAN", "FEB", "MAR", "APR", "MAY", "JUN", "JUL", "AUG", "SEP", "OCT", "NOV", "DEC"] },
  { min: 0, max: 7, names: CRON_WEEKDAYS },
];

function isValidCronExpression(expr: string) {
  const fields = expr.trim().split(/\s+/);
  return fields.length === CRON_FIELDS.length && fields.every((field, index) => {
    const { min, max, names } = CRON_FIELDS[index];
    const valid = (token: string) => /^\d+$/.test(token)
      ? Number(token) >= min && Number(token) <= max : names?.includes(token.toUpperCase());
    return field.split(",").every(segment => {
      const [base, step, extra] = segment.split("/");
      if (extra !== undefined || (step !== undefined && (!/^\d+$/.test(step) || Number(step) <= 0))) return false;
      if (base === "*") return true;
      const range = base.split("-");
      if (range.length > 2 || !range.every(valid)) return false;
      // Only purely numeric ranges are ordered. Named ranges may wrap.
      return range.length === 1 || !range.every(token => /^\d+$/.test(token)) || Number(range[0]) <= Number(range[1]);
    });
  });
}

function automationEdit(
  draft: AutomationEditDraft,
  saved: SessionAutomationJob["schedule"] | undefined,
  localTrigger: boolean,
  t: TFunction,
  timeZone?: string,
) {
  const errors: Partial<Record<EditField, string>> = {};
  const payload: AutomationUpdatePayload = { name: draft.name.trim() };
  if (!payload.name) errors.name = t("settings.automations.validation.nameRequired", "Enter a task name.");
  if (localTrigger) return { errors, payload };
  payload.message = draft.message.trim();
  if (!payload.message) errors.message = t("settings.automations.validation.messageRequired", "Enter a task message.");

  const kind = draft.scheduleKind;
  if (kind === "every") {
    const unit = INTERVALS.find(item => item.value === draft.everyUnit);
    const value = Number(draft.every);
    if (!unit || !Number.isInteger(value) || value <= 0) {
      errors.every = t("settings.automations.validation.intervalRequired", "Enter a positive whole number for the interval.");
    } else if (saved?.kind !== kind || saved.every_ms !== value * unit.ms) {
      payload.schedule = { kind, every_ms: value * unit.ms };
    }
  } else if (kind === "cron") {
    const expr = draft.cron.trim();
    const tz = draft.tz.trim();
    if (!expr) {
      errors.cron = t("settings.automations.validation.cronRequired", "Enter a Cron expression.");
    } else if (!isValidCronExpression(expr)) {
      errors.cron = t("settings.automations.validation.cronInvalid", "Enter a valid 5-field Cron expression (for example, 0 9 * * *).");
    } else if (saved?.kind !== kind || saved.expr !== expr || (saved.tz ?? null) !== (tz || null)) {
      payload.schedule = { kind, expr, ...(tz ? { tz } : {}) };
    }
  } else {
    const at = parseAutomationRunAt(draft.at, timeZone);
    if (!at) errors.at = t("settings.automations.validation.timeRequired", "Choose a run time.");
    else if (saved?.kind !== kind || draft.at !== formatDateTimeInputInTimeZone(saved.at_ms ?? NaN, timeZone)) {
      if (at.getTime() <= Date.now()) errors.at = t("settings.automations.validation.futureRequired", "Choose a time in the future.");
      else payload.schedule = { kind, at_ms: at.getTime() };
    }
  }
  return { errors, payload };
}

const HOST_AUTOMATION_CHANNEL_LABELS: Record<string, string> = {
  api: "API",
  cli: "CLI",
};

function automationChannelLabel(channel: string, t: TFunction): string {
  const key = channel.trim().toLowerCase();
  const presentation = channelUiPresentation(key);
  if (presentation) return channelTranslator(t, channelUiOwner(key))("displayName", presentation.displayName);
  const defaultValue = HOST_AUTOMATION_CHANNEL_LABELS[key];
  return defaultValue ? t(`settings.automations.channels.${key}`, { defaultValue }) : channel;
}

function formatAutomationSchedule(job: SessionAutomationJob, locale: string, tx: Translate) {
  const { kind, at_ms, every_ms, expr } = job.schedule;
  if (kind === "at" && at_ms) {
    return tx("settings.automations.schedule.at", "At {{time}}", { time: fmtDateTime(at_ms, locale) });
  }
  if (kind === "every" && every_ms) {
    return tx("settings.automations.schedule.every", "Every {{duration}}", {
      duration: formatAutomationInterval(every_ms, locale),
    });
  }
  if (kind === "cron" && expr) return formatCronScheduleSummary(expr, locale, tx);
  return isLocalTriggerAutomation(job) ? tx("settings.automations.commandCondition", "Triggered by command")
    : tx("settings.automations.schedule.custom", "Custom schedule");
}

function formatCronScheduleSummary(expr: string, locale: string, tx: Translate) {
  const custom = tx("settings.automations.schedule.custom", "Custom schedule");
  const parts = expr.trim().split(/\s+/);
  const [minuteField, hour, dayOfMonth, month, dayOfWeek] = parts;
  const numeric = (token: string, max: number) => /^\d{1,2}$/.test(token) && Number(token) <= max;
  if (parts.length !== 5 || month !== "*" || !numeric(minuteField, 59)) return custom;
  const minute = minuteField.padStart(2, "0");
  const everyDay = dayOfMonth === "*" && dayOfWeek === "*";
  if (numeric(hour, 23)) {
    const time = `${hour.padStart(2, "0")}:${minute}`;
    if (everyDay) return tx("settings.automations.schedule.dailyAt", "Daily at {{time}}", { time });
    if (dayOfMonth === "*" && ["1-5", "MON-FRI", "mon-fri"].includes(dayOfWeek)) {
      return tx("settings.automations.schedule.weekdaysAt", "Weekdays at {{time}}", { time });
    }
    const weekday = /^\d$/.test(dayOfWeek) ? Number(dayOfWeek) : CRON_WEEKDAYS.indexOf(dayOfWeek.toUpperCase());
    if (dayOfMonth === "*" && weekday >= 0 && weekday <= 7) {
      return tx("settings.automations.schedule.weeklyAt", "Every {{day}} at {{time}}", {
        day: new Intl.DateTimeFormat(locale, { weekday: "long" }).format(new Date(2024, 0, 7 + weekday % 7)),
        time,
      });
    }
    if (dayOfWeek === "*" && numeric(dayOfMonth, 31) && Number(dayOfMonth) > 0) {
      return tx("settings.automations.schedule.monthlyAt", "Monthly on day {{day}} at {{time}}", { day: Number(dayOfMonth), time });
    }
  } else if (everyDay) {
    if (hour === "*") return tx("settings.automations.schedule.hourlyAt", "Hourly at :{{minute}}", { minute });
    const range = hour.split("-");
    if (range.length === 2 && range.every(value => numeric(value, 23))) {
      return tx("settings.automations.schedule.hourlyWindow", "Hourly {{start}}-{{end}} at :{{minute}}", {
        start: range[0].padStart(2, "0"), end: range[1].padStart(2, "0"), minute,
      });
    }
  }
  return custom;
}

function formatAutomationNext(job: SessionAutomationJob, tx: Translate) {
  if (!job.enabled) return tx("settings.automations.next.paused", "Disabled");
  if (job.state.pending) return tx("settings.automations.next.pending", "Running now");
  if (automationStatusKey(job) === "completed") return tx("settings.automations.status.completed", "Completed");
  return job.state.next_run_at_ms ? relativeTime(job.state.next_run_at_ms) : tx("settings.automations.next.none", "No next run");
}

function formatAutomationInterval(ms: number, locale: string) {
  const exact = exactInterval(ms);
  const unit = exact ?? (ms < 60_000 ? INTERVALS[0] : INTERVALS[1]);
  return new Intl.NumberFormat(locale, {
    style: "unit",
    unit: unit.value,
    unitDisplay: "long",
    maximumFractionDigits: exact ? 0 : 1,
  }).format(ms / unit.ms);
}
