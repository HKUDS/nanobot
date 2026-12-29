import { ArrowUpRight, CancelledTaskIcon, ErrorTaskIcon, IncompleteTaskIcon, InterruptedTaskIcon, QueuedTaskIcon, StopIcon, StoppingTaskIcon, X } from "@/icons";
import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type ComponentProps, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { useTranslation } from "react-i18next";
import type { Message, SendMessage } from "@/application/composer/message";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog";
import { HoverChevron } from "@/components/ui/control-chevron";
import { LoadingRing } from "@/components/ui/loading-ring";
import { BlurMorph } from "@/components/ui/motion-primitives";
import { HoverHint } from "@/components/ui/hover-hint";
import { sidePanelSurfaceClassName } from "@/components/ui/floating-surface";
import { SidebarPanel } from "@/components/ui/sidebar-panel";
import { DiffViewportContext } from "@/components/thread/activity/DiffViewportContext";
import { TaskElapsed } from "@/components/thread/SubagentTaskElapsed";
import { useSubagentTasks, type SubagentTasksContextValue } from "./subagent-tasks-context";
import { ThreadComposer } from "./ThreadComposer";
import { ComposerActionIcon } from "./ComposerActionIcon";
import { usePanelEscape } from "./useThreadPaneLayout";
import { watchComposerSize } from "./useComposerSizing";
import { useToast } from "@/components/ui/toast";
import { usePageVisibility } from "@/hooks/usePageVisibility";
import { useThreadVisibility } from "@/hooks/useThreadVisibility";
import { fetchSubagentThread, fetchSubagentThreadTraceDetail, promoteSubagentTask } from "@/lib/api";
import { hasKeyboardFocusIntent } from "@/lib/focus-modality";
import { useLiquidGlass } from "@/lib/liquid-glass";
import type { NanobotClient } from "@/lib/nanobot-client";
import { isActiveSubagentTask, type ObservedSubagentTask } from "@/lib/subagent-tasks";
import type { SubagentTaskSnapshot, ThreadProjectionEvent, UIMessage, WebuiThreadPersistedPayload } from "@/lib/types";
import { cn } from "@/lib/utils";
import { SubagentThreadView } from "@/components/thread/SubagentThreadView";
import { ExecSessionCommandsContext } from "@/components/thread/activity/exec-session-context";
import { execSessionCommands } from "@/components/thread/activity/exec-session-model";
import { projectWebuiThreadMessages } from "@/lib/thread-display-projection";
import { projectThreadEvents } from "@/lib/thread-event-projection";
export { useSubagentTasks };
export type SubagentHandoffMessage = Message;
export interface SubagentComposerSlotProps {
  task: SubagentTaskSnapshot; onSend: (...args: Parameters<SendMessage>) => Promise<boolean>; disabled: boolean;
}
export type OpenSubagentChat = (sessionKey: string, initialMessage?: SubagentHandoffMessage, beforeNavigate?: () => void) => Promise<void> | void;
const LIVE_POLL_INTERVAL_MS = 1500;
const TASK_ICONS = {
  queued: QueuedTaskIcon, stopping: StoppingTaskIcon, cancelled: CancelledTaskIcon,
  incomplete: IncompleteTaskIcon, interrupted: InterruptedTaskIcon, error: ErrorTaskIcon,
};
const canStopTask = (task: SubagentTaskSnapshot) => !task.promoted && (task.state === "queued" || task.state === "running");
export function needsReview(task: ObservedSubagentTask) {
  return task.state === "error" || task.state === "incomplete" || task.state === "interrupted";
}
function SubagentThread({ token, sessionKey, task, historyEnabled, onThreadPayload, ...view }:
  Pick<ComponentProps<typeof SubagentThreadView>, "isStreaming" | "cliApps" | "mcpPresets" | "onOpenFilePreview"> & {
    token: string; sessionKey: string; task: SubagentTaskSnapshot; historyEnabled: boolean;
    onThreadPayload?: (payload: WebuiThreadPersistedPayload | null) => void;
  }) {
  const visible = usePageVisibility() && historyEnabled;
  const [thread, setThread] = useState<WebuiThreadPersistedPayload | null>(null);
  const [expandedDetails, setExpandedDetails] = useState<Record<string, ThreadProjectionEvent[]>>({});
  const [error, setError] = useState<string | null>(null);
  const refreshRef = useRef<() => void>(), detailRequests = useRef(new Map<string, Promise<void>>());
  const retry = useCallback(() => { void refreshRef.current?.(); }, []);
  const { task_id: taskId, task_description, created_at, result, completed_at } = task;
  const polling = visible && isActiveSubagentTask(task);
  useEffect(() => {
    if (!visible) return;
    const controller = new AbortController(), { signal } = controller;
    let refreshing = false, pending = false;
    refreshRef.current = async () => {
      if (refreshing) { pending = true; return; }
      refreshing = true;
      do {
        pending = false; setError(null);
        try { const payload = await fetchSubagentThread(token, sessionKey, taskId, signal); if (!signal.aborted) setThread(payload); }
        catch (reason) { if (!signal.aborted) setError(reason instanceof Error ? reason.message : String(reason)); }
      } while (!signal.aborted && pending);
      refreshing = false;
    };
    return () => { refreshRef.current = undefined; controller.abort(); };
  }, [visible, sessionKey, taskId, token]);
  useEffect(() => { retry(); }, [retry, visible, sessionKey, taskId, task.revision, token]);
  useEffect(() => { if (polling) { const timer = window.setInterval(retry, LIVE_POLL_INTERVAL_MS); return () => window.clearInterval(timer); } }, [polling, retry, sessionKey, taskId]);
  useEffect(() => { detailRequests.current = new Map(); setExpandedDetails({}); }, [sessionKey, taskId]);
  useEffect(() => { onThreadPayload?.(thread); }, [onThreadPayload, thread]);
  const loadTraceDetails = useCallback(async (refs: string[]) => {
    if (!historyEnabled || !refs.length) return;
    const requests = detailRequests.current;
    await Promise.all(refs.map(ref => {
      const existing = requests.get(ref);
      if (existing) return existing;
      const request = fetchSubagentThreadTraceDetail(token, sessionKey, taskId, ref).then(({ events }) => {
        if (requests === detailRequests.current) setExpandedDetails(prev => prev[ref] === events ? prev : { ...prev, [ref]: events });
      }).finally(() => requests.delete(ref));
      requests.set(ref, request);
      return request;
    }));
  }, [historyEnabled, sessionKey, taskId, token]);
  const messages = useMemo(() => {
    if (!historyEnabled) {
      const summary: UIMessage[] = [{ id: `${taskId}-description`, role: "user", content: task_description, createdAt: created_at * 1000 }];
      if (result) summary.push({ id: `${taskId}-result`, role: "assistant", content: result, createdAt: (completed_at ?? created_at) * 1000 });
      return summary;
    }
    if (!thread) return [];
    const rows = projectThreadEvents(thread.events);
    if (!Object.keys(expandedDetails).length) return projectWebuiThreadMessages(rows);
    return projectWebuiThreadMessages(rows.flatMap(row => {
      const ref = row.traceDetail?.ref, events = ref && expandedDetails[ref];
      return events ? projectThreadEvents(events).map((rep, idx) => ({ ...rep, id: `detail:${ref}:${idx}`, activitySegmentId: row.activitySegmentId })) : [row];
    }));
  }, [expandedDetails, historyEnabled, taskId, task_description, created_at, completed_at, result, thread]);
  const commands = useMemo(() => execSessionCommands(messages), [messages]);
  return <ExecSessionCommandsContext.Provider value={commands}>
    <SubagentThreadView {...view} messages={messages} loading={historyEnabled && thread === null && error === null} error={error}
      activeTurnId={thread?.active_turn_id} runStartedAt={created_at} onRetry={retry}
      traceDetailScope={`${sessionKey}:${taskId}`} onLoadTraceDetails={historyEnabled ? loadTraceDetails : undefined} />
  </ExecSessionCommandsContext.Provider>;
}
export function SubagentTasksHost({
  onContextChange, client, sessionKey, enabled, historyEnabled = false, windowReady = true, active = true,
  sidebarHost, forceDrawer, dismissToken = 0, onDetailOpenChange, onOpenPromotedChat, renderComposer, ...thread
}: Pick<ComponentProps<typeof SubagentThreadView>, "cliApps" | "mcpPresets" | "onOpenFilePreview"> & {
  token: string; client: Pick<NanobotClient, "requestMutation" | "subagentTasks" | "threadCache">; sessionKey: string | null;
  enabled: boolean; historyEnabled?: boolean; windowReady?: boolean; active?: boolean;
  sidebarHost?: HTMLElement | null; forceDrawer?: boolean; dismissToken?: number;
  onDetailOpenChange?: (open: boolean) => void; onOpenPromotedChat?: OpenSubagentChat;
  renderComposer?: (props: SubagentComposerSlotProps) => ReactNode;
  onContextChange: (value: SubagentTasksContextValue | null) => void;
}) {
  const { t } = useTranslation("common");
  const showToast = useToast(), panelId = useId();
  const visible = useThreadVisibility() && active, available = enabled && visible, watching = usePageVisibility() && available;
  const { token } = thread, source = watching && token ? sessionKey : null;
  const view = useMemo(() => client.subagentTasks.view(source, token, watching), [client, source, token, watching]);
  const { tasks, stoppingId } = useSyncExternalStore(view.subscribe, view.getSnapshot, view.getSnapshot);
  const [selectedId, setSelectedId] = useState<string | null>(), [promotingId, setPromotingId] = useState<string | null>(null);
  const [narrow, setNarrow] = useState(false), [scroller, setScroller] = useState<HTMLDivElement | null>(null);
  const visit = useRef<{ selected?: ObservedSubagentTask; thread?: { taskId: string; payload: WebuiThreadPersistedPayload } }>({});
  const trigger = useRef<HTMLButtonElement | null>(null), buttons = useRef(new Map<string, HTMLButtonElement>());
  const interactedOutside = useRef(false), content = useRef<HTMLDivElement>(null);
  const viewport = useMemo(() => scroller && { scroller: { current: scroller }, content }, [scroller]);
  useEffect(() => watchComposerSize(() => setNarrow((sidebarHost?.clientWidth ?? window.innerWidth) < 780), sidebarHost), [sidebarHost]);
  useEffect(() => { view.setReady(!!source && windowReady); }, [view, source, windowReady]);
  // Ordinary dismissals keep the final frame for the exit. Navigation must not
  // display a previous session's task, even briefly, in the destination pane.
  const dismiss = useCallback((immediate = false) => {
    if (immediate) visit.current.selected = undefined;
    setSelectedId(immediate ? undefined : null);
    onDetailOpenChange?.(false);
  }, [onDetailOpenChange]);
  useLayoutEffect(() => { setPromotingId(null); dismiss(true); return () => { visit.current = {}; }; }, [client, dismiss, sessionKey]);
  const lastDismissToken = useRef(dismissToken);
  useEffect(() => { if (!visible || lastDismissToken.current !== dismissToken) dismiss(); lastDismissToken.current = dismissToken; }, [visible, dismiss, dismissToken]);
  const open = useCallback((task: SubagentTaskSnapshot, target: HTMLButtonElement | null) => {
    trigger.current = target; interactedOutside.current = false; setSelectedId(task.task_id); onDetailOpenChange?.(true);
  }, [onDetailOpenChange]);
  const register = useCallback<SubagentTasksContextValue["register"]>((key, button, previous) => {
    if (button) buttons.current.set(key, button);
    else if (buttons.current.get(key) === previous) buttons.current.delete(key);
  }, []);
  const restoreFocus = useCallback(() => {
    const saved = trigger.current;
    if (!visible || !saved) return;
    const { subagentSurface: surface, subagentId: id } = saved.dataset, registered = buttons.current;
    const button = saved.isConnected ? saved : !id ? null
      : (surface ? registered.get(`${surface}:${id}`) : undefined) ?? registered.get(`trajectory:${id}`) ?? registered.get(`activity:${id}`);
    const focusable = (node?: HTMLElement | null) => node?.isConnected && !node.closest("[hidden], [inert]");
    const dock = "[data-testid='subagent-task-dock-trigger']", activity = ".activity-shell-trigger";
    const fallback = surface === "activity" ? dock : surface === "trajectory" ? activity : null;
    const focus = focusable(button) ? button
      : button?.closest(".subagent-task-dock")?.querySelector<HTMLElement>(dock)
        ?? button?.closest(".activity-shell")?.querySelector<HTMLElement>(`${activity}, [data-thread-disclosure]`)
        ?? (fallback && (sidebarHost ?? document).querySelector<HTMLElement>(fallback));
    if (focusable(focus)) focus?.focus({ preventScroll: true });
  }, [visible, sidebarHost]);
  const selected = available ? tasks.find(task => task.task_id === selectedId) : undefined;
  if (selected) visit.current.selected = selected;
  const detailOpen = !!selected, drawer = forceDrawer || narrow;
  const close = useCallback((restore = true) => { dismiss(); if (restore) requestAnimationFrame(restoreFocus); }, [dismiss, restoreFocus]);
  const onPanelKeyDown = usePanelEscape(detailOpen && !drawer, close);
  const taskId = selected?.task_id;
  const rememberThread = useCallback((payload: WebuiThreadPersistedPayload | null) => {
    if (taskId && payload) visit.current.thread = { taskId, payload };
  }, [taskId]);
  const reportFailure = useCallback((origin: typeof visit.current, operation: "stopFailed" | "openAsChatFailed", reason: unknown) => {
    if (origin === visit.current) showToast?.({ tone: "error", message: t(`thread.subagents.${operation}`), detail: reason instanceof Error ? reason.message : undefined });
  }, [showToast, t]);
  const stop = useCallback(async (task: SubagentTaskSnapshot) => {
    if (!sessionKey || task.promoted) return;
    const origin = visit.current;
    try { await view.stop(task.task_id); } catch (reason) { reportFailure(origin, "stopFailed", reason); }
  }, [sessionKey, reportFailure, view]);
  const promote = useCallback(async (task: SubagentTaskSnapshot, message?: Message) => {
    if (!sessionKey || !onOpenPromotedChat) return false;
    const origin = visit.current;
    setPromotingId(task.task_id);
    try {
      let key = task.session_key;
      if (!task.promoted) {
        const promoted = await promoteSubagentTask(client, sessionKey, task.task_id);
        if (origin !== visit.current) return false;
        view.observe(promoted.task);
        key = promoted.session_key;
      }
      const cached = origin.thread;
      if (cached?.taskId === task.task_id && cached.payload.revision) client.threadCache.set(key, cached.payload);
      await onOpenPromotedChat(key, message, () => dismiss(true));
      return true;
    } catch (reason) { reportFailure(origin, "openAsChatFailed", reason); return false; }
    finally { if (origin === visit.current) setPromotingId(null); }
  }, [client, dismiss, onOpenPromotedChat, sessionKey, reportFailure, view]);
  const onSend = useCallback<SubagentComposerSlotProps["onSend"]>(async (body, images, options) => !selected ? false : promote(selected, {
    content: body, images, options: isActiveSubagentTask(selected) ? { ...options, continueActiveTurn: true } : options,
  }), [promote, selected]);
  const value = useMemo<SubagentTasksContextValue>(() => ({
    sessionKey, available, detailOpen, tasks: enabled ? tasks : [], stoppingId, open, stop, register,
  }), [sessionKey, available, detailOpen, enabled, tasks, stoppingId, open, stop, register]);
  useEffect(() => { onContextChange(value); }, [onContextChange, value]);
  useEffect(() => () => onContextChange(null), [onContextChange]);
  const task = visit.current.selected;
  if (!task || !sessionKey) return null;
  const disabled = promotingId !== null, promoting = promotingId === task.task_id;
  const panelBody = <>
    <div className="pointer-events-none absolute inset-x-0 top-0 z-20 flex items-center justify-between gap-2 px-2 pt-2">
      <TaskTitle task={task} />
      <div className="flex shrink-0 items-center gap-1.5">
        {onOpenPromotedChat && <PanelAction label={t("thread.subagents.openAsChat")} data-testid="subagent-open-as-chat"
          aria-busy={promoting} disabled={disabled || stoppingId !== null} onClick={() => void promote(task)}>
          {promoting ? <LoadingRing className="h-3.5 w-3.5" /> : <ArrowUpRight className="h-4 w-4" aria-hidden />}
        </PanelAction>}
        <StopTask task={task} context={value} panel disabled={disabled} />
        <PanelAction label={t("common.close")} onClick={() => close(hasKeyboardFocusIntent(document) || !!document.activeElement?.closest("[data-subagent-sheet]"))}>
          <X className="h-4 w-4" aria-hidden />
        </PanelAction>
      </div>
    </div>
    <div ref={setScroller} className="subagent-panel-scroll min-h-0 flex-1 overflow-y-auto overscroll-contain pt-[52px] pb-3">
      <div ref={content}>
        <DiffViewportContext.Provider value={viewport}>
          {task.error && <p role="alert" className="whitespace-pre-wrap break-words px-4 pb-3 text-sm text-destructive">{task.error}</p>}
          <SubagentThread key={`${sessionKey}:${task.task_id}`} {...thread} sessionKey={sessionKey} task={task}
            historyEnabled={historyEnabled} isStreaming={isActiveSubagentTask(task)} onThreadPayload={rememberThread} />
        </DiffViewportContext.Provider>
      </div>
    </div>
    {onOpenPromotedChat && <div className="shrink-0 px-3 pb-2.5 pt-1">
      {renderComposer ? renderComposer({ task, onSend, disabled }) : <ThreadComposer key={task.session_key} draftKey={`subagent:${task.session_key}`}
        onSend={onSend} disabled={disabled} variant="thread" narrow />}
    </div>}
  </>;
  const panel = { id: panelId, "data-testid": "subagent-sidebar" };
  return drawer ? <Dialog open={detailOpen} onOpenChange={next => { if (!next) dismiss(); }} modal={!sidebarHost}>
    <DialogContent {...panel} portalContainer={sidebarHost} placement="bottom" showCloseButton={false} aria-describedby={undefined} data-subagent-sheet=""
      overlayClassName={cn("context-drawer-backdrop", sidebarHost && "absolute bg-black/25 backdrop-blur-[8px] sm:bg-transparent sm:backdrop-blur-none")}
      className={cn("context-drawer-panel relative flex h-[85%] min-h-0 max-w-none flex-col gap-0 overflow-hidden p-0",
        forceDrawer ? "pb-[calc(var(--pane-composer-overlap,0px)+env(safe-area-inset-bottom))]" : "pb-[env(safe-area-inset-bottom)]")}
      onCloseAutoFocus={event => { event.preventDefault(); if (!interactedOutside.current) restoreFocus(); }}
      onInteractOutside={() => { interactedOutside.current = true; }}>
      <DialogTitle className="sr-only">{task.title}</DialogTitle>
      {panelBody}
    </DialogContent>
  </Dialog> : createPortal(
    <SidebarPanel {...panel} open={detailOpen} width={420} floating={!sidebarHost} aria-label={task.title} onKeyDown={onPanelKeyDown}>
      <div data-subagent-sheet="" className={cn(sidePanelSurfaceClassName, "relative flex h-full min-h-0 flex-1 flex-col")}>{panelBody}</div>
    </SidebarPanel>,
    sidebarHost ?? document.body,
  );
}
export function StopTask({ task, context, panel, disabled }: {
  task: SubagentTaskSnapshot; context: SubagentTasksContextValue; panel?: boolean; disabled?: boolean;
}) {
  const { t } = useTranslation("common");
  if (!canStopTask(task)) return null;
  const label = t("thread.subagents.stopTask", { label: task.title }), stopping = context.stoppingId === task.task_id;
  const action = { "aria-busy": stopping, disabled: disabled || context.stoppingId !== null, onClick: () => void context.stop(task) };
  if (panel) {
    return <PanelAction {...action} label={label} primary>
      {task.state === "running" ? <ComposerActionIcon state="stop" /> : <StopIcon className="h-3.5 w-3.5" aria-hidden />}
    </PanelAction>;
  }
  return <HoverHint content={label}>
    <Button {...action} type="button" variant="ghost" size="icon" aria-label={label}
      className="h-11 w-11 shrink-0 rounded-lg text-muted-foreground hover:bg-transparent enabled:hover:text-destructive focus-visible:ring-inset focus-visible:ring-offset-0 motion-reduce:transition-none sm:h-9 sm:w-9">
      <BlurMorph contentKey={stopping ? "stopping" : "stop"} variant="icon">
        {stopping ? <LoadingRing className="h-3.5 w-3.5" /> : <StopIcon className="h-3.5 w-3.5" fill="currentColor" aria-hidden />}
      </BlurMorph>
    </Button>
  </HoverHint>;
}
function PanelAction({ label, primary, ...props }: ComponentProps<"button"> & { label: string; primary?: boolean }) {
  const ref = useRef<HTMLButtonElement>(null);
  useLiquidGlass(ref, { rim: "along" });
  return <HoverHint content={label} side="bottom">
    <button {...props} type="button" ref={ref} aria-label={label} className={cn(
      "liquid-glass-capsule touch-target pointer-events-auto inline-flex size-8 shrink-0 items-center justify-center rounded-full transition-[color,transform] duration-150 hover:text-foreground motion-safe:active:scale-90 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
      primary ? "composer-primary-action text-foreground/80" : "text-muted-foreground",
      props.disabled !== undefined && "disabled:text-muted-foreground/50",
    )} />
  </HoverHint>;
}
function TaskTitle({ task }: { task: SubagentTaskSnapshot }) {
  const { t } = useTranslation("common");
  const ref = useRef<HTMLDivElement>(null);
  useLiquidGlass(ref, { rim: "along" });
  return <div ref={ref} className="liquid-glass-capsule pointer-events-auto inline-flex h-8 min-w-0 max-w-full items-center gap-1.5 rounded-full px-2.5 text-[13px] font-medium leading-none text-foreground/90">
    {task.state === "done"
      ? <img src="/brand/nanobot_mark.svg" alt="" draggable={false} className="h-4 w-4 shrink-0 select-none object-contain" />
      : !(task.state === "running" && canStopTask(task)) && <TaskStateIcon task={task} />}
    <span className="min-w-0 truncate">{task.title}</span>
    {task.state !== "done" && task.state !== "running" && <span className="shrink-0 text-[11.5px] font-normal text-muted-foreground">{t(`thread.subagents.states.${task.state}`)}</span>}
  </div>;
}
function TaskStateIcon({ task: { state } }: { task: SubagentTaskSnapshot }) {
  const size = "h-3.5 w-3.5 shrink-0", Icon = state === "running" || state === "done" ? null : TASK_ICONS[state];
  const tone = state === "error" || state === "incomplete" ? "text-destructive" : "text-muted-foreground";
  return <span aria-hidden className="inline-flex shrink-0 items-center justify-center">
    <BlurMorph contentKey={state} variant="icon" className="shrink-0">
      {Icon ? <Icon className={`${size} ${tone}`} aria-hidden /> : state === "running" ? <LoadingRing className={`${size} ${tone}`} /> : <span className={`${size} block`} aria-hidden />}
    </BlurMorph>
  </span>;
}
export function SubagentTaskButton({ task }: { task: ObservedSubagentTask }) {
  const context = useSubagentTasks(), { t } = useTranslation("common");
  const button = useRef<HTMLButtonElement | null>(null), completed = task.state === "done";
  return <button type="button" data-subagent-id={task.task_id} data-subagent-surface="activity"
    ref={node => { context?.register(`activity:${task.task_id}`, node, button.current); button.current = node; }}
    onClick={event => context?.open(task, event.currentTarget)}
    className="grid min-h-11 min-w-0 flex-1 grid-cols-[auto_minmax(0,1fr)_auto] items-center gap-x-2.5 gap-y-0.5 rounded-lg px-2 py-2 text-left text-[13px] leading-5 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring sm:min-h-9 sm:grid-cols-[auto_minmax(0,1fr)_auto_auto] sm:py-1.5">
    <span className="col-start-1 row-start-1 self-center"><TaskStateIcon task={task} /></span>
    <span className="col-start-2 row-start-1 flex min-w-0 items-center sm:-me-2">
      <span className="min-w-0 line-clamp-2 break-words font-medium sm:line-clamp-none sm:truncate">{task.title}</span>
      <HoverChevron />
    </span>
    <span className={completed ? "sr-only" : `col-start-2 row-start-2 text-xs leading-4 ${needsReview(task) ? "text-destructive" : "text-muted-foreground"} sm:col-start-3 sm:row-start-1`}>{t(`thread.subagents.states.${task.state}`)}</span>
    <span className={`col-start-3 sm:col-start-4 text-right text-xs tabular-nums text-muted-foreground sm:row-start-1 sm:min-w-[5ch] ${completed ? "row-start-1" : "row-start-2"}`}><TaskElapsed task={task} /></span>
  </button>;
}
