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
import { AutomationCalendar } from "@/components/settings/system/AutomationCalendar";
import { SkeletonStatus } from "@/components/settings/shared/SkeletonStatus";
import { TimezonePicker } from "@/components/settings/shared/TimezonePicker";
import { AutomationRunDialog } from "@/components/settings/system/AutomationRunDialog";
import { AutomationChatBinding, type AutomationChatNames, type ChangeAutomationChat } from "@/components/settings/system/AutomationChatBinding";
import { AutomationRunAtPicker, parseAutomationRunAt } from "@/components/settings/system/AutomationRunAtPicker";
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
import { SegmentedControl } from "@/components/ui/segmented-control";
import { Textarea } from "@/components/ui/textarea";
import { useAutomationDeletion } from "@/components/AutomationDeletion";
import { LocalToastViewport, ToastProvider, useToast, type ToastController } from "@/components/ui/toast";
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
  const outerToast = useToast();
  if (outerToast) {
    return <AutomationsSettingsInner {...props} />;
  }
  return (
    <ToastProvider scopeKey="automations">
      <LocalToastViewport surface="catalog" />
      <AutomationsSettingsInner {...props} />
    </ToastProvider>
  );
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
  const { t, i18n } = useTranslation();
  const showToast = useToast();
  const motionAllowed = useMotionAllowed();
  const tx = (key: string, fallback: string, values?: Record<string, unknown>) =>
    t(key, { defaultValue: fallback, ...(values ?? {}) });
  // Join display names by the server-owned handle ID, never by a mutable title.
  const chatNames: AutomationChatNames = useMemo(() => new Map(sessions.flatMap(session => (
    session.handle ? [[session.handle.id, {
      title: displayTitle(session, titleOverrides, t("chat.newChat")),
      handle: session.handle.name,
    }] as const] : []
  ))), [sessions, titleOverrides, t]);
  const jobs = useMemo(() => (payload?.jobs ?? []).map((job) => {
    const origin = job.origin;
    if (origin?.channel !== "websocket") return job;
    // Resolve UI-only titles from live sidebar state without changing task bindings.
    const title = displayTitle({
      key: origin.session_key ?? "", title: origin.title, preview: origin.preview ?? "",
    }, titleOverrides, t("chat.newChat"));
    return title === origin.title ? job : { ...job, origin: { ...origin, title } };
  }), [payload, titleOverrides, t]);
  const locale = i18n.resolvedLanguage || i18n.language;
  const [inspectedJob, setInspectedJob] = useState<SessionAutomationJob | null>(null);
  const [detailOpen, setDetailOpen] = useState(false);
  const [localModelPreset, setLocalModelPreset] = useState<string | null>(null);
  const [view, setView] = useState<"tasks" | "calendar">("calendar");
  const [month, setMonth] = useState(() => {
    const today = new Date();
    return new Date(today.getFullYear(), today.getMonth(), 1);
  });
  const pageTitle = useRef<HTMLHeadingElement | null>(null);
  const selectedTrigger = useRef<HTMLElement | null>(null);
  const afterDetailClose = useRef<((job: SessionAutomationJob) => void) | null>(null);
  const lastActionJobIdRef = useRef<string | null>(null);
  const hadErrorRef = useRef(false);
  const pageErrorToastRef = useRef<ToastController | null>(null);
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
  const visibleJobs = useMemo(() => jobs.filter((job) => !job.protected && !pending.has(job.id)), [jobs, pending]);
  const filtered = useMemo(() => visibleJobs.filter((job) => automationMatchesFilter(job, filter)), [filter, visibleJobs]);
  // Keep an inspected task open when an action moves it outside the current filter.
  const liveSelectedJob = jobs.find((job) => job.id === inspectedJob?.id);
  // Retain the last detail through its exit, even if a one-shot task disappears.
  const selectedJob = liveSelectedJob ?? inspectedJob;
  const summaryOptions: Array<{ value: AutomationFilter; label: string; count: number }> = [
    { value: "all", label: tx("settings.automations.filters.all", "All"), count: visibleJobs.length },
    { value: "active", label: tx("settings.automations.filters.active", "Active"),
      count: visibleJobs.filter((job) => automationMatchesFilter(job, "active")).length },
    { value: "paused", label: tx("settings.automations.filters.paused", "Disabled"),
      count: visibleJobs.filter((job) => automationMatchesFilter(job, "paused")).length },
    { value: "failed", label: tx("settings.automations.filters.failed", "Needs attention"),
      count: visibleJobs.filter(automationNeedsAttention).length },
  ];
  const configuredPresetNames = useMemo(
    () => new Set(settingsSnapshot?.model_presets?.map((preset) => preset.name) ?? []),
    [settingsSnapshot],
  );
  const activeModelPreset = (
    (localModelPreset && (!settingsSnapshot || configuredPresetNames.has(localModelPreset))
      ? localModelPreset
      : null)
    || settingsSnapshot?.agent.model_preset
    || "default"
  );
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
  const detailScopedError = detailOpen && selectedJob && errorOwnerJobId === selectedJob.id
    ? error
    : null;
  const pageScopedError = !detailOpen && !errorOwnerJobId ? error : null;

  useEffect(() => {
    if (!pageScopedError) {
      pageErrorToastRef.current?.dismiss();
      pageErrorToastRef.current = null;
      return;
    }
    if (!showToast) return;
    pageErrorToastRef.current = showToast({
      tone: "error",
      message: localizedAutomationError(pageScopedError, (key, fallback) => t(key, { defaultValue: fallback })),
      dedupeKey: "settings:automations:page",
    });
    return () => {
      pageErrorToastRef.current?.dismiss();
      pageErrorToastRef.current = null;
    };
  }, [pageScopedError, showToast, t]);
  const handOff = (callback: (job: SessionAutomationJob) => void) => {
    // Restore the row before opening the next dialog, so it has a mounted
    // element to return focus to when editing or confirmation finishes.
    afterDetailClose.current = callback;
    setDetailOpen(false);
  };
  const startAutomationChat = (
    content: string,
    images?: SendAttachment[],
    options?: SendOptions,
  ) => onStartChat?.(
    content.trim(),
    images,
    { ...options, intent: "create_automation" },
    localModelPreset,
  );
  const filterLabel = filter === "all" ? tx("settings.automations.filter", "Filter") : tx("settings.automations.filteredBy", "Filter: {{status}}", {
    status: summaryOptions.find((option) => option.value === filter)?.label,
  });
  const filters = visibleJobs.length ? (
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
              <span className="ms-auto tabular-nums text-muted-foreground">{option.count}</span>
            </DropdownMenuRadioItem>
          ))}
        </DropdownMenuRadioGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  ) : null;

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
              onSend={startAutomationChat}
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

        <div className="automation-panel overflow-hidden rounded-panel bg-[hsl(var(--settings-surface))]">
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
            {motionAllowed ? (
              <AnimatePresence mode="popLayout" initial={false}>
                {view === "calendar" ? (
                  <m.h2
                    key="calendar-month-heading"
                    initial={{ opacity: 0, scale: 0.96, filter: "blur(3px)" }}
                    animate={{ opacity: 1, scale: 1, filter: "blur(0px)" }}
                    exit={{ opacity: 0, scale: 0.96, filter: "blur(3px)" }}
                    transition={BLUR_MORPH_TRANSITION}
                    className="shrink-0 text-[13px] font-normal text-muted-foreground"
                  >
                    <BlurMorph contentKey={`${month.getFullYear()}-${month.getMonth()}`} inline>
                      {new Intl.DateTimeFormat(locale, { month: "long", year: "numeric" }).format(month)}
                    </BlurMorph>
                  </m.h2>
                ) : null}
              </AnimatePresence>
            ) : view === "calendar" ? (
              <h2 className="shrink-0 text-[13px] font-normal text-muted-foreground">
                {new Intl.DateTimeFormat(locale, { month: "long", year: "numeric" }).format(month)}
              </h2>
            ) : null}
            {filters || (loading && !payload) ? <div className="automation-panel-filters min-w-0">{filters ?? <div className="h-8 w-8" aria-hidden />}</div> : null}
            {motionAllowed ? (
              <AnimatePresence mode="popLayout" initial={false}>
                {view === "calendar" ? (
                  <m.div
                    key="calendar-navigation"
                    initial={{ opacity: 0, scale: 0.96, filter: "blur(3px)" }}
                    animate={{ opacity: 1, scale: 1, filter: "blur(0px)" }}
                    exit={{ opacity: 0, scale: 0.96, filter: "blur(3px)" }}
                    transition={BLUR_MORPH_TRANSITION}
                    className="automation-calendar-navigation flex shrink-0 items-center gap-1"
                  >
                    <Button type="button" variant="ghost" size="sm" className="h-8 rounded-full bg-background/60 px-3.5 text-[12px] text-foreground"
                      onClick={() => { const today = new Date(); setMonth(new Date(today.getFullYear(), today.getMonth(), 1)); }}>
                      {tx("settings.automations.calendar.today", "Today")}
                    </Button>
                    <Button type="button" variant="ghost" size="icon" className="h-8 w-8 text-muted-foreground"
                      aria-label={tx("settings.automations.calendar.previousMonth", "Previous month")}
                      onClick={() => setMonth((value) => new Date(value.getFullYear(), value.getMonth() - 1, 1))}>
                      <span className="text-lg leading-none" aria-hidden>‹</span>
                    </Button>
                    <Button type="button" variant="ghost" size="icon" className="h-8 w-8 text-muted-foreground"
                      aria-label={tx("settings.automations.calendar.nextMonth", "Next month")}
                      onClick={() => setMonth((value) => new Date(value.getFullYear(), value.getMonth() + 1, 1))}>
                      <span className="text-lg leading-none" aria-hidden>›</span>
                    </Button>
                  </m.div>
                ) : null}
              </AnimatePresence>
            ) : view === "calendar" ? (
              <div className="automation-calendar-navigation flex shrink-0 items-center gap-1">
                <Button type="button" variant="ghost" size="sm" className="h-8 rounded-full bg-background/60 px-3.5 text-[12px] text-foreground"
                  onClick={() => { const today = new Date(); setMonth(new Date(today.getFullYear(), today.getMonth(), 1)); }}>
                  {tx("settings.automations.calendar.today", "Today")}
                </Button>
                <Button type="button" variant="ghost" size="icon" className="h-8 w-8 text-muted-foreground"
                  aria-label={tx("settings.automations.calendar.previousMonth", "Previous month")}
                  onClick={() => setMonth((value) => new Date(value.getFullYear(), value.getMonth() - 1, 1))}>
                  <span className="text-lg leading-none" aria-hidden>‹</span>
                </Button>
                <Button type="button" variant="ghost" size="icon" className="h-8 w-8 text-muted-foreground"
                  aria-label={tx("settings.automations.calendar.nextMonth", "Next month")}
                  onClick={() => setMonth((value) => new Date(value.getFullYear(), value.getMonth() + 1, 1))}>
                  <span className="text-lg leading-none" aria-hidden>›</span>
                </Button>
              </div>
            ) : null}
          </div>
          <BlurMorph contentKey={view} variant="block">
            {view === "tasks" && loading && !payload ? (
              <SkeletonStatus label={tx("settings.automations.loading", "Loading automations...")} className="space-y-1 p-1">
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
                                {job.protected ? <span>{tx("settings.automations.filters.system", "System")}</span> : null}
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
                  <p className="px-3 py-10 text-center text-[13px] text-muted-foreground">
                    {visibleJobs.length ? tx("settings.automations.noMatches", "No automations match this view.") : tx("settings.automations.empty", "No automations yet.")}
                  </p>
                )}
              </section>
            ) : (
              <AutomationCalendar
                renderRunDialog={(props) => <AutomationRunDialog token={token} {...props} />}
                jobs={filtered}
                loadingLabel={loading && !payload ? tx("settings.automations.loading", "Loading automations...") : undefined}
                month={month}
                locale={locale}
                copy={{
                  planned: tx("settings.automations.calendar.planned", "Planned"),
                  recorded: tx("settings.automations.calendar.recorded", "Recorded"),
                  running: tx("settings.automations.status.running", "Running"),
                  failed: tx("settings.automations.status.failed", "Failed"),
                  more: (count) => tx("settings.automations.calendar.more", "+{{count}} more", { count }),
                  close: tx("common.close", "Close"),
                  system: tx("settings.automations.filters.system", "System"),
                  noEntries: filtered.length
                    ? tx("settings.automations.calendar.noEntries", "No runs in this month.")
                    : visibleJobs.length
                      ? tx("settings.automations.noMatches", "No automations match this view.")
                      : tx("settings.automations.empty", "No automations yet."),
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

export function AutomationDetailDialog({
  token = "",
  chatNames,
  onChangeChat,
  job,
  open,
  locale,
  actionKey,
  error,
  onOpenChange,
  onAction,
  onRequestEdit,
  onRequestDelete,
  onCloseAutoFocus,
}: {
  token?: string;
  chatNames?: AutomationChatNames;
  onChangeChat?: ChangeAutomationChat;
  job: SessionAutomationJob | null;
  open: boolean;
  locale: string;
  actionKey: string | null;
  error: string | null;
  onOpenChange: (open: boolean) => void;
  onAction: (action: AutomationAction, job: SessionAutomationJob) => void | Promise<void>;
  onRequestEdit: (job: SessionAutomationJob) => void;
  onRequestDelete: (job: SessionAutomationJob) => void;
  onCloseAutoFocus?: (event: Event) => void;
}) {
  const panel = (chatPicker?: ReactNode) => job ? <AutomationDetailPanel
    key={job.id} job={job} locale={locale} actionKey={actionKey} error={error}
    onAction={onAction} onRequestEdit={onRequestEdit} onRequestDelete={onRequestDelete}
    chatPicker={chatPicker}
  /> : null;
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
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
          onCloseAutoFocus={onCloseAutoFocus}
        >
          <ToastProvider scopeKey={job.id}>
            <LocalToastViewport surface="catalog" />
            {job.chat_binding_revision && onChangeChat ? (
              <AutomationChatBinding key={job.id} job={job} token={token} chatNames={chatNames} onSave={onChangeChat}>{panel}</AutomationChatBinding>
            ) : panel()}
          </ToastProvider>
        </DialogContent>
      ) : null}
    </Dialog>
  );
}


function AutomationDetailPanel({
  job, locale, actionKey, error, onAction, onRequestEdit, onRequestDelete,
  chatPicker,
}: {
  chatPicker?: ReactNode;
  job: SessionAutomationJob;
  locale: string;
  actionKey: string | null;
  error: string | null;
  onAction: (action: AutomationAction, job: SessionAutomationJob) => void | Promise<void>;
  onRequestEdit: (job: SessionAutomationJob) => void;
  onRequestDelete: (job: SessionAutomationJob) => void;
}) {
  const { t } = useTranslation();
  const showToast = useToast();
  const tx = (key: string, fallback: string, values?: Record<string, unknown>) =>
    t(key, { defaultValue: fallback, ...(values ?? {}) });
  useEffect(() => {
    if (!error || !showToast) return;
    const handle = showToast({
      tone: "error",
      message: localizedAutomationError(error, (key, fallback) => t(key, { defaultValue: fallback })),
      dedupeKey: `settings:automations:detail:${job.id}`,
    });
    return () => handle.dismiss();
  }, [error, job.id, showToast, t]);
  const originHref = job.origin?.channel === "websocket" && job.origin.session_key
    ? `#/chat/${encodeURIComponent(job.origin.session_key)}` : null;
  const localTrigger = isLocalTriggerAutomation(job);
  const command = automationTriggerCommand(job);
  const message = typeof job.payload.message === "string" ? job.payload.message : "";
  const hasMessage = message.trim().length > 0;
  const timezone = job.schedule.kind === "cron" ? job.schedule.tz?.trim() || null : null;
  const [messageExpanded, setMessageExpanded] = useState(false);
  const messageId = useId();
  const { copied: commandCopied, copy: handleCopyCommand } = useCopyFeedback(command);
  const messageNeedsExpansion = hasMessage && automationMessageNeedsExpansion(message);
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
  const canToggle = canManage && (job.enabled || Boolean(job.origin));
  const canRun = canManage && Boolean(job.origin) && job.enabled && !job.state.pending && !localTrigger;
  const lastStatus = job.state.last_status === "ok"
    ? tx("settings.automations.status.completed", "Completed")
    : job.state.last_status === "error"
      ? tx("settings.automations.status.failed", "Failed")
      : job.state.last_status === "skipped"
        ? tx("settings.automations.skipped", "Skipped")
        : job.state.last_status;

  const infoPopover = (
    <Popover>
      <TooltipProvider>
        <Tooltip>
          <TooltipTrigger asChild>
            <PopoverTrigger asChild>
              <button
                type="button"
                className={dialogHeaderIconButtonClassName}
                aria-label={tx("settings.automations.taskInfo", "Task information")}
              >
                <Info className="h-4 w-4" aria-hidden />
              </button>
            </PopoverTrigger>
          </TooltipTrigger>
          <TooltipContent>{tx("settings.automations.taskInfo", "Task information")}</TooltipContent>
        </Tooltip>
      </TooltipProvider>
      <PopoverContent side="bottom" align="end" collisionPadding={16}
        aria-label={tx("settings.automations.taskInfo", "Task information")}
        className="w-80 max-w-[calc(100vw-2rem)] p-4 text-sm font-normal">
        <dl>
          <AutomationDetail label={tx("settings.automations.labels.schedule", "Schedule")}>
            {formatAutomationSchedule(job, locale, tx)}
          </AutomationDetail>
          {!localTrigger ? (
            <AutomationDetail label={tx("settings.automations.sort.next", "Next run")} title={formatAutomationNextTitle(job, locale, tx)}>
              {formatAutomationNext(job, tx)}
            </AutomationDetail>
          ) : null}
          <AutomationDetail label={tx("settings.automations.sort.last", "Last run")} title={job.state.last_run_at_ms ? fmtDateTime(job.state.last_run_at_ms, locale) : undefined}>
            {job.state.last_run_at_ms
              ? <span className="flex flex-wrap gap-x-3 gap-y-1">
                  {lastStatus ? <span>{lastStatus}</span> : null}
                  <span>{relativeTime(job.state.last_run_at_ms)}</span>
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
          {chatPicker ?? (!job.protected && job.origin?.channel && job.origin.channel !== "websocket" ? (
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
  const { t } = useTranslation();
  const tx = (key: string, fallback: string) => t(key, { defaultValue: fallback });
  return <p role="alert" className={cn("mb-4 flex items-start gap-2 text-[13px] leading-5 text-destructive", className)}>
    <CircleAlert className="mt-0.5 h-4 w-4 shrink-0" aria-hidden />
    <span className="min-w-0 break-words [overflow-wrap:anywhere]">
      {localizedAutomationError(message, tx)}
    </span>
  </p>;
}

const LEGACY_AUTOMATION_DESTINATION_ERROR = "legacy cron payload is missing channel/to";

function localizedAutomationError(
  message: string,
  tx: (key: string, fallback: string) => string,
): string {
  if (message.toLowerCase().includes(LEGACY_AUTOMATION_DESTINATION_ERROR)) {
    return tx(
      "settings.automations.errors.legacyMissingDestination",
      "This older automation is missing its delivery destination. Recreate it from the linked chat to continue.",
    );
  }
  return message;
}

function automationMessageNeedsExpansion(message: string): boolean {
  return message.length > 360 || message.split(/\r?\n/).length > 6;
}

function AutomationDetail({ label, title, children }: { label: ReactNode; title?: string; children: ReactNode }) {
  return (
    <div className="grid min-w-0 grid-cols-[minmax(6.5rem,0.75fr)_minmax(0,1.75fr)] items-start gap-4 py-2.5 text-sm leading-normal">
      <dt className="text-muted-foreground">{label}</dt>
      <dd className="min-w-0 break-words text-start text-foreground [overflow-wrap:anywhere]" title={title}>{children}</dd>
    </div>
  );
}

type AutomationEveryUnit = "second" | "minute" | "hour" | "day";

// These dialogs are opened programmatically, without a mounted DialogTrigger.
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

type AutomationEditDraft = {
  name: string;
  message: string;
  scheduleKind: "at" | "every" | "cron";
  everyValue: string;
  everyUnit: AutomationEveryUnit;
  cronExpr: string;
  tz: string;
  atLocal: string;
};
type AutomationScheduleUpdate = NonNullable<AutomationUpdatePayload["schedule"]>;

const AUTOMATION_EVERY_UNITS: Array<{ value: AutomationEveryUnit; ms: number }> = [
  { value: "second", ms: 1000 },
  { value: "minute", ms: 60_000 },
  { value: "hour", ms: 3_600_000 },
  { value: "day", ms: 86_400_000 },
];

export function AutomationEditDialog({
  job,
  saving,
  error,
  onOpenChange,
  onCancel,
  onSave,
}: {
  job: SessionAutomationJob | null;
  saving: boolean;
  error?: string | null;
  onOpenChange: (open: boolean) => void;
  onCancel?: (job: SessionAutomationJob) => void;
  onSave: (job: SessionAutomationJob, values: AutomationUpdatePayload) => void | Promise<void>;
}) {
  const dialogFocus = useAutomationDialogFocus();
  const { t, i18n } = useTranslation();
  const tx = (key: string, fallback: string, values?: Record<string, unknown>) =>
    t(key, { defaultValue: fallback, ...(values ?? {}) });
  const locale = i18n.resolvedLanguage || i18n.language;
  const localTimezone = useMemo(() => {
    try {
      return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
    } catch {
      return "UTC";
    }
  }, []);
  const [draft, setDraft] = useState<AutomationEditDraft>(() => automationDraftFromJob(null));
  const fieldIdBase = useId();
  const nameErrorId = `${fieldIdBase}-name-error`;
  const messageErrorId = `${fieldIdBase}-message-error`;
  const everyErrorId = `${fieldIdBase}-every-error`;
  const cronErrorId = `${fieldIdBase}-cron-error`;
  const cronPreviewId = `${fieldIdBase}-cron-preview`;
  const tzInputId = `${fieldIdBase}-tz`;
  const atErrorId = `${fieldIdBase}-at-error`;
  const localTrigger = isLocalTriggerAutomation(job);

  useEffect(() => {
    setDraft(automationDraftFromJob(job));
  }, [job]);

  const fieldErrors = automationEditFieldErrors(draft, job, tx);
  const hasValidationError = Boolean(
    fieldErrors.name || fieldErrors.message || fieldErrors.every || fieldErrors.cron || fieldErrors.at,
  );
  const cronPreview = !localTrigger && draft.scheduleKind === "cron" && !fieldErrors.cron
    ? (formatCronScheduleSummary(draft.cronExpr, locale, tx)
      ?? tx("settings.automations.schedule.custom", "Custom schedule"))
    : null;
  const scheduleOptions = [
    { value: "every", label: tx("settings.automations.scheduleTypes.every", "Interval") },
    { value: "cron", label: tx("settings.automations.scheduleTypes.cron", "Cron") },
    { value: "at", label: tx("settings.automations.scheduleTypes.at", "Once") },
  ];
  const unitLabels: Record<AutomationEveryUnit, string> = {
    second: tx("settings.automations.everyUnits.second", "Seconds"),
    minute: tx("settings.automations.everyUnits.minute", "Minutes"),
    hour: tx("settings.automations.everyUnits.hour", "Hours"),
    day: tx("settings.automations.everyUnits.day", "Days"),
  };

  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (saving) return;
    const payload = automationUpdatePayloadFromDraft(draft, job);
    if (!job || typeof payload === "string") return;
    void onSave(job, payload);
  };
  const changeOpen = (open: boolean) => {
    if (!open && saving) return;
    onOpenChange(open);
    if (!open && job) onCancel?.(job);
  };

  return (
    <Dialog
      open={Boolean(job)}
      onOpenChange={changeOpen}
    >
      {job ? (
        <DialogContent
          {...dialogFocus}
          aria-describedby={undefined}
          showCloseButton={!saving}
          className="w-[min(calc(100vw-2rem),34rem)]"
          onEscapeKeyDown={(event) => {
            // Escape in the nested date calendar must not cancel the editor.
            if (event.target instanceof Element && event.target.closest("[data-automation-date-calendar]")) {
              event.preventDefault();
            }
          }}
        >
          <form className="space-y-5" onSubmit={submit}>
            <DialogHeader>
              <DialogTitle>{tx("settings.automations.editTitle", "Edit automation")}</DialogTitle>
            </DialogHeader>

            <div className="space-y-4">
              <div className="space-y-1.5">
                <label className="block space-y-1.5">
                  <span className="text-[12px] font-medium text-muted-foreground">
                    {tx("settings.automations.fields.name", "Name")}
                  </span>
                  <Input
                    value={draft.name}
                    aria-invalid={Boolean(fieldErrors.name) || undefined}
                    aria-describedby={fieldErrors.name ? nameErrorId : undefined}
                    className="aria-[invalid=true]:border-destructive"
                    onChange={(event) => setDraft((prev) => ({ ...prev, name: event.target.value }))}
                  />
                </label>
                {fieldErrors.name ? (
                  <p id={nameErrorId} role="alert" className="text-[12px] leading-4 text-destructive">
                    {fieldErrors.name}
                  </p>
                ) : null}
              </div>

              {!localTrigger ? (
                <div className="space-y-1.5">
                  <label className="block space-y-1.5">
                    <span className="text-[12px] font-medium text-muted-foreground">
                      {tx("settings.automations.fields.message", "Message")}
                    </span>
                    <Textarea
                      value={draft.message}
                      aria-invalid={Boolean(fieldErrors.message) || undefined}
                      aria-describedby={fieldErrors.message ? messageErrorId : undefined}
                      onChange={(event) => setDraft((prev) => ({ ...prev, message: event.target.value }))}
                      className="min-h-[160px] resize-none text-[13px] leading-5 aria-[invalid=true]:border-destructive"
                    />
                  </label>
                  {fieldErrors.message ? (
                    <p id={messageErrorId} role="alert" className="text-[12px] leading-4 text-destructive">
                      {fieldErrors.message}
                    </p>
                  ) : null}
                </div>
              ) : null}

              {!localTrigger ? (
                <div className="space-y-2">
                  <span className="text-[12px] font-medium text-muted-foreground">
                    {tx("settings.automations.fields.scheduleType", "Schedule type")}
                  </span>
                  <SegmentedControl
                    mode="radio"
                    ariaLabel={tx("settings.automations.fields.scheduleType", "Schedule type")}
                    value={draft.scheduleKind}
                    options={scheduleOptions}
                    onChange={(value) =>
                      setDraft((prev) => ({
                        ...prev,
                        scheduleKind: value as AutomationEditDraft["scheduleKind"],
                      }))
                    }
                  />
                </div>
              ) : null}

              {!localTrigger ? (
                <BlurMorph contentKey={draft.scheduleKind} variant="block">
                  {draft.scheduleKind === "every" ? (
                    <div className="space-y-1.5">
                      <div className="grid gap-2 sm:grid-cols-[minmax(0,1fr)_10rem]">
                        <label className="block space-y-1.5">
                          <span className="text-[12px] font-medium text-muted-foreground">
                            {tx("settings.automations.fields.every", "Every")}
                          </span>
                          <Input
                            type="number"
                            min={1}
                            step={1}
                            value={draft.everyValue}
                            aria-invalid={Boolean(fieldErrors.every) || undefined}
                            aria-describedby={fieldErrors.every ? everyErrorId : undefined}
                            className="aria-[invalid=true]:border-destructive"
                            onChange={(event) =>
                              setDraft((prev) => ({ ...prev, everyValue: event.target.value }))
                            }
                          />
                        </label>
                        <label className="block space-y-1.5">
                          <span className="text-[12px] font-medium text-muted-foreground">
                            {tx("settings.automations.fields.unit", "Unit")}
                          </span>
                          <select
                            value={draft.everyUnit}
                            onChange={(event) =>
                              setDraft((prev) => ({
                                ...prev,
                                everyUnit: event.target.value as AutomationEveryUnit,
                              }))
                            }
                            className={cn(
                              "glass-control h-10 w-full rounded-control border px-3 text-[13px] text-foreground transition-colors",
                              formControlFocusClassName,
                            )}
                          >
                            {AUTOMATION_EVERY_UNITS.map((unit) => (
                              <option key={unit.value} value={unit.value}>
                                {unitLabels[unit.value]}
                              </option>
                            ))}
                          </select>
                        </label>
                      </div>
                      {fieldErrors.every ? (
                        <p id={everyErrorId} role="alert" className="text-[12px] leading-4 text-destructive">
                          {fieldErrors.every}
                        </p>
                      ) : null}
                    </div>
                  ) : draft.scheduleKind === "cron" ? (
                    <div className="space-y-1.5">
                      <div className="grid gap-2 sm:grid-cols-[minmax(0,1fr)_12rem]">
                        <label className="block space-y-1.5">
                          <span className="text-[12px] font-medium text-muted-foreground">
                            {tx("settings.automations.fields.cronExpression", "Cron expression")}
                          </span>
                          <Input
                            value={draft.cronExpr}
                            aria-invalid={Boolean(fieldErrors.cron) || undefined}
                            aria-describedby={fieldErrors.cron ? cronErrorId : cronPreview ? cronPreviewId : undefined}
                            onChange={(event) => setDraft((prev) => ({ ...prev, cronExpr: event.target.value }))}
                            placeholder="0 9 * * *"
                            className="font-mono text-[13px] aria-[invalid=true]:border-destructive"
                          />
                        </label>
                        <div className="space-y-1.5">
                          <label htmlFor={tzInputId} className="block text-[12px] font-medium text-muted-foreground">
                            {tx("settings.automations.fields.timezone", "Timezone")}
                          </label>
                          <TimezonePicker
                            id={tzInputId}
                            aria-label={tx("settings.automations.fields.timezone", "Timezone")}
                            value={draft.tz || localTimezone}
                            disabled={saving}
                            onChange={(tz) => setDraft((prev) => ({ ...prev, tz }))}
                          />
                        </div>
                      </div>
                      {fieldErrors.cron ? (
                        <p id={cronErrorId} role="alert" className="text-[12px] leading-4 text-destructive">
                          {fieldErrors.cron}
                        </p>
                      ) : cronPreview ? (
                        <p id={cronPreviewId} className="text-[12px] leading-4 text-muted-foreground">
                          {cronPreview}
                        </p>
                      ) : null}
                    </div>
                  ) : (
                    <div className="space-y-1.5">
                      <AutomationRunAtPicker
                        value={draft.atLocal}
                        onChange={(atLocal) => setDraft((prev) => ({ ...prev, atLocal }))}
                        disabled={saving}
                        errorId={fieldErrors.at ? atErrorId : undefined}
                      />
                      {fieldErrors.at ? (
                        <p id={atErrorId} role="alert" className="text-[12px] leading-4 text-destructive">
                          {fieldErrors.at}
                        </p>
                      ) : null}
                    </div>
                  )}
                </BlurMorph>
              ) : null}

              <AnimatedPresencePanel open={Boolean(error)}>
                {error ? <AutomationError message={error} /> : null}
              </AnimatedPresencePanel>
            </div>

            <DialogFooter>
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
  );
}

function isLocalTriggerAutomation(job: SessionAutomationJob | null): boolean {
  if (!job) return false;
  return job.kind === "local_trigger"
    || job.payload.kind === "local_trigger"
    || job.schedule.kind === "local";
}

function automationTriggerCommand(job: SessionAutomationJob): string {
  return job.trigger?.command || job.payload.command || "";
}


function automationNeedsAttention(job: SessionAutomationJob): boolean {
  return job.state.last_status === "error";
}

function automationStatusKey(
  job: SessionAutomationJob,
): "active" | "running" | "paused" | "failed" | "completed" | "idle" {
  if (job.state.pending) return "running";
  if (!job.enabled) return "paused";
  if (job.state.last_status === "error") return "failed";
  if (isLocalTriggerAutomation(job)) return "active";
  if (job.delete_after_run && !job.state.next_run_at_ms && job.state.last_status === "ok") {
    return "completed";
  }
  if (!job.state.next_run_at_ms) return "idle";
  return "active";
}

function automationDraftFromJob(job: SessionAutomationJob | null): AutomationEditDraft {
  const every = automationIntervalDraft(job?.schedule.every_ms ?? 3_600_000);
  const scheduleKind = job?.schedule.kind === "at" || job?.schedule.kind === "cron"
    ? job.schedule.kind
    : "every";
  return {
    name: job?.name ?? "",
    message: job?.payload.message ?? "",
    scheduleKind,
    everyValue: every.value,
    everyUnit: every.unit,
    cronExpr: job?.schedule.expr ?? "0 9 * * *",
    tz: job?.schedule.tz ?? "",
    atLocal: formatLocalDateTimeInput(job?.schedule.at_ms ?? Date.now() + 3_600_000),
  };
}

function automationIntervalDraft(ms: number): { value: string; unit: AutomationEveryUnit } {
  for (const unit of [...AUTOMATION_EVERY_UNITS].reverse()) {
    if (ms >= unit.ms && ms % unit.ms === 0) {
      return { value: String(ms / unit.ms), unit: unit.value };
    }
  }
  return { value: String(Math.max(1, Math.round(ms / 60_000))), unit: "minute" };
}

function formatLocalDateTimeInput(ms: number): string {
  const date = new Date(ms);
  if (!Number.isFinite(date.getTime())) return "";
  const local = new Date(ms - date.getTimezoneOffset() * 60_000);
  return local.toISOString().slice(0, 16);
}

const CRON_MONTH_NAMES = new Set(["JAN", "FEB", "MAR", "APR", "MAY", "JUN", "JUL", "AUG", "SEP", "OCT", "NOV", "DEC"]);
const CRON_DOW_NAMES = new Set(["SUN", "MON", "TUE", "WED", "THU", "FRI", "SAT"]);

function isValidCronAtom(token: string, min: number, max: number, names?: Set<string>): boolean {
  if (/^\d+$/.test(token)) {
    const n = Number(token);
    return n >= min && n <= max;
  }
  return Boolean(names?.has(token.toUpperCase()));
}

function isValidCronField(field: string, min: number, max: number, names?: Set<string>): boolean {
  if (!field) return false;
  return field.split(",").every((segment) => {
    if (!segment) return false;
    const slashParts = segment.split("/");
    if (slashParts.length > 2) return false;
    const [base, step] = slashParts;
    if (step !== undefined && (!/^\d+$/.test(step) || Number(step) <= 0)) return false;
    if (base === "*") return true;
    if (base.includes("-")) {
      const rangeParts = base.split("-");
      if (rangeParts.length !== 2) return false;
      const [start, end] = rangeParts;
      if (!isValidCronAtom(start, min, max, names) || !isValidCronAtom(end, min, max, names)) return false;
      if (/^\d+$/.test(start) && /^\d+$/.test(end) && Number(start) > Number(end)) return false;
      return true;
    }
    return isValidCronAtom(base, min, max, names);
  });
}

function isValidCronExpression(expr: string): boolean {
  const parts = expr.trim().split(/\s+/);
  if (parts.length !== 5) return false;
  return isValidCronField(parts[0], 0, 59)
    && isValidCronField(parts[1], 0, 23)
    && isValidCronField(parts[2], 1, 31)
    && isValidCronField(parts[3], 1, 12, CRON_MONTH_NAMES)
    && isValidCronField(parts[4], 0, 7, CRON_DOW_NAMES);
}

type AutomationEditFieldErrors = {
  name?: string;
  message?: string;
  every?: string;
  cron?: string;
  at?: string;
};

function automationEditFieldErrors(
  draft: AutomationEditDraft,
  job: SessionAutomationJob | null,
  tx: (key: string, fallback: string, values?: Record<string, unknown>) => string,
): AutomationEditFieldErrors {
  const errors: AutomationEditFieldErrors = {};
  if (!draft.name.trim()) {
    errors.name = tx("settings.automations.validation.nameRequired", "Enter a task name.");
  }
  if (isLocalTriggerAutomation(job)) return errors;
  if (!draft.message.trim()) {
    errors.message = tx("settings.automations.validation.messageRequired", "Enter a task message.");
  }
  if (draft.scheduleKind === "every") {
    const value = Number(draft.everyValue);
    if (!Number.isInteger(value) || value <= 0) {
      errors.every = tx("settings.automations.validation.intervalRequired", "Enter a positive whole number for the interval.");
    }
  }
  if (draft.scheduleKind === "cron") {
    if (!draft.cronExpr.trim()) {
      errors.cron = tx("settings.automations.validation.cronRequired", "Enter a Cron expression.");
    } else if (!isValidCronExpression(draft.cronExpr)) {
      errors.cron = tx("settings.automations.validation.cronInvalid", "Enter a valid 5-field Cron expression (for example, 0 9 * * *).");
    }
  }
  if (draft.scheduleKind === "at") {
    const atMs = parseAutomationRunAt(draft.atLocal)?.getTime() ?? NaN;
    if (!Number.isFinite(atMs)) {
      errors.at = tx("settings.automations.validation.timeRequired", "Choose a run time.");
    } else if (atMs <= Date.now() && automationScheduleChanged(draft, job)) {
      errors.at = tx("settings.automations.validation.futureRequired", "Choose a time in the future.");
    }
  }
  return errors;
}

function automationUpdatePayloadFromDraft(
  draft: AutomationEditDraft,
  job: SessionAutomationJob | null,
): AutomationUpdatePayload | string {
  const name = draft.name.trim();
  if (isLocalTriggerAutomation(job)) {
    if (!name) return "invalid";
    return { name };
  }
  const message = draft.message.trim();
  if (!name || !message) return "invalid";
  const payload: AutomationUpdatePayload = { name, message };
  const schedule = automationSchedulePayloadFromDraft(draft);
  if (typeof schedule === "string") return schedule;
  if (automationScheduleChanged(draft, job, schedule)) {
    payload.schedule = schedule;
  }
  return payload;
}

function automationSchedulePayloadFromDraft(draft: AutomationEditDraft): AutomationScheduleUpdate | string {
  if (draft.scheduleKind === "every") {
    const unit = AUTOMATION_EVERY_UNITS.find((candidate) => candidate.value === draft.everyUnit);
    const value = Number(draft.everyValue);
    if (!unit || !Number.isInteger(value) || value <= 0) return "invalid";
    return { kind: "every", every_ms: value * unit.ms };
  } else if (draft.scheduleKind === "cron") {
    const expr = draft.cronExpr.trim();
    if (!expr || !isValidCronExpression(expr)) return "invalid";
    return { kind: "cron", expr, ...(draft.tz.trim() ? { tz: draft.tz.trim() } : {}) };
  } else {
    const atMs = parseAutomationRunAt(draft.atLocal)?.getTime() ?? NaN;
    if (!Number.isFinite(atMs)) return "invalid";
    return { kind: "at", at_ms: atMs };
  }
}

function automationScheduleChanged(
  draft: AutomationEditDraft,
  job: SessionAutomationJob | null,
  schedule: AutomationScheduleUpdate | string = automationSchedulePayloadFromDraft(draft),
): boolean {
  if (!job || typeof schedule === "string") return true;
  if (schedule.kind !== job.schedule.kind) return true;
  if (schedule.kind === "every") return schedule.every_ms !== job.schedule.every_ms;
  if (schedule.kind === "cron") {
    return schedule.expr !== (job.schedule.expr ?? "") || (schedule.tz ?? null) !== (job.schedule.tz ?? null);
  }
  return draft.atLocal !== formatLocalDateTimeInput(job.schedule.at_ms ?? NaN);
}

function automationMatchesFilter(job: SessionAutomationJob, filter: AutomationFilter): boolean {
  const status = automationStatusKey(job);
  if (filter === "active") return status === "active" || status === "running";
  if (filter === "paused") return status === "paused";
  if (filter === "failed") return automationNeedsAttention(job);
  if (filter === "system") return Boolean(job.protected);
  return true;
}

const HOST_AUTOMATION_CHANNEL_LABELS: Record<string, string> = {
  api: "API",
  cli: "CLI",
};

function automationChannelLabel(channel: string, t: TFunction): string {
  const key = channel.trim().toLowerCase();
  const presentation = channelUiPresentation(key);
  if (presentation) {
    return channelTranslator(t, channelUiOwner(key))("displayName", presentation.displayName);
  }
  const displayName = HOST_AUTOMATION_CHANNEL_LABELS[key];
  return displayName
    ? t(`settings.automations.channels.${key}`, { defaultValue: displayName })
    : channel;
}

function formatAutomationSchedule(
  job: SessionAutomationJob,
  locale: string,
  tx: (key: string, fallback: string, values?: Record<string, unknown>) => string,
): string {
  if (job.schedule.kind === "at" && job.schedule.at_ms) {
    return tx("settings.automations.schedule.at", "At {{time}}", {
      time: fmtDateTime(job.schedule.at_ms, locale),
    });
  }
  if (job.schedule.kind === "every" && job.schedule.every_ms) {
    return tx("settings.automations.schedule.every", "Every {{duration}}", {
      duration: formatAutomationInterval(job.schedule.every_ms, locale),
    });
  }
  if (job.schedule.kind === "cron" && job.schedule.expr) {
    const summary = formatCronScheduleSummary(job.schedule.expr, locale, tx);
    if (summary) return summary;
    return tx("settings.automations.schedule.custom", "Custom schedule");
  }
  if (isLocalTriggerAutomation(job)) {
    return tx("settings.automations.commandCondition", "Triggered by command");
  }
  return tx("settings.automations.schedule.custom", "Custom schedule");
}

function formatCronScheduleSummary(
  expr: string,
  locale: string,
  tx: (key: string, fallback: string, values?: Record<string, unknown>) => string,
): string | null {
  const parts = expr.trim().split(/\s+/);
  if (parts.length !== 5) return null;
  const [minute, hour, dayOfMonth, month, dayOfWeek] = parts;
  const numericMinute = cronNumericToken(minute, 59);
  const numericHour = cronNumericToken(hour, 23);
  const everyDay = dayOfMonth === "*" && month === "*" && dayOfWeek === "*";
  const workdays = dayOfMonth === "*" && month === "*" && ["1-5", "MON-FRI", "mon-fri"].includes(dayOfWeek);

  if (numericMinute !== null && numericHour !== null) {
    const time = `${String(numericHour).padStart(2, "0")}:${String(numericMinute).padStart(2, "0")}`;
    if (everyDay) return tx("settings.automations.schedule.dailyAt", "Daily at {{time}}", { time });
    if (workdays) return tx("settings.automations.schedule.weekdaysAt", "Weekdays at {{time}}", { time });
    const weekday = /^\d$/.test(dayOfWeek) ? Number(dayOfWeek) : ["SUN", "MON", "TUE", "WED", "THU", "FRI", "SAT"].indexOf(dayOfWeek.toUpperCase());
    if (dayOfMonth === "*" && month === "*" && weekday >= 0 && weekday <= 7) {
      return tx("settings.automations.schedule.weeklyAt", "Every {{day}} at {{time}}", {
        day: new Intl.DateTimeFormat(locale, { weekday: "long" }).format(new Date(2024, 0, 7 + weekday % 7)),
        time,
      });
    }
    const day = cronNumericToken(dayOfMonth, 31);
    if (day !== null && day > 0 && month === "*" && dayOfWeek === "*") {
      return tx("settings.automations.schedule.monthlyAt", "Monthly on day {{day}} at {{time}}", { day, time });
    }
  }

  if (everyDay && numericMinute !== null && hour === "*") {
    return tx("settings.automations.schedule.hourlyAt", "Hourly at :{{minute}}", {
      minute: String(numericMinute).padStart(2, "0"),
    });
  }

  const range = /^(\d{1,2})-(\d{1,2})$/.exec(hour);
  if (everyDay && numericMinute !== null && range) {
    const start = Number(range[1]);
    const end = Number(range[2]);
    if (start > 23 || end > 23) return null;
    return tx("settings.automations.schedule.hourlyWindow", "Hourly {{start}}-{{end}} at :{{minute}}", {
      start: String(start).padStart(2, "0"),
      end: String(end).padStart(2, "0"),
      minute: String(numericMinute).padStart(2, "0"),
    });
  }

  return null;
}

function cronNumericToken(value: string, max: number): number | null {
  if (!/^\d{1,2}$/.test(value)) return null;
  const parsed = Number(value);
  return parsed <= max ? parsed : null;
}

function formatAutomationNext(
  job: SessionAutomationJob,
  tx: (key: string, fallback: string, values?: Record<string, unknown>) => string,
): string {
  if (!job.enabled) return tx("settings.automations.next.paused", "Disabled");
  if (job.state.pending) return tx("settings.automations.next.pending", "Running now");
  if (isLocalTriggerAutomation(job)) {
    return tx("settings.automations.next.local", "Waiting for trigger");
  }
  if (automationStatusKey(job) === "completed") {
    return tx("settings.automations.status.completed", "Completed");
  }
  if (!job.state.next_run_at_ms) return tx("settings.automations.next.none", "No next run");
  return relativeTime(job.state.next_run_at_ms);
}

function formatAutomationNextTitle(
  job: SessionAutomationJob,
  locale: string,
  tx: (key: string, fallback: string, values?: Record<string, unknown>) => string,
): string {
  if (!job.state.next_run_at_ms) return formatAutomationNext(job, tx);
  return fmtDateTime(job.state.next_run_at_ms, locale);
}

function formatAutomationUnit(
  value: number,
  unit: Intl.NumberFormatOptions["unit"],
  locale: string,
  maximumFractionDigits = 0,
): string {
  return new Intl.NumberFormat(locale, {
    style: "unit",
    unit,
    unitDisplay: "long",
    maximumFractionDigits,
  }).format(value);
}

function formatAutomationInterval(ms: number, locale: string): string {
  const units: Array<[Intl.NumberFormatOptions["unit"], number]> = [
    ["day", 86_400_000],
    ["hour", 3_600_000],
    ["minute", 60_000],
    ["second", 1000],
  ];
  for (const [unit, size] of units) {
    if (ms >= size && ms % size === 0) return formatAutomationUnit(ms / size, unit, locale);
  }
  const fallbackUnit = ms < 60_000 ? "second" : "minute";
  const fallbackSize = fallbackUnit === "second" ? 1000 : 60_000;
  return formatAutomationUnit(ms / fallbackSize, fallbackUnit, locale, 1);
}
