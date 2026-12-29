import {
  ArrowUpRight, CancelledTaskIcon, ErrorTaskIcon, IncompleteTaskIcon, InterruptedTaskIcon,
  QueuedTaskIcon, StopIcon, StoppingTaskIcon, X,
} from "@/icons";
import {
  useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore,
  type ComponentProps, type ReactNode,
} from "react";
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
import { SubagentThread } from "./SubagentThread";
import { ThreadComposer } from "./ThreadComposer";
import { ComposerActionIcon } from "./ComposerActionIcon";
import { usePanelEscape } from "./useThreadPaneLayout";
import { watchComposerSize } from "./useComposerSizing";
import { useToast } from "@/components/ui/toast";
import { usePageVisibility } from "@/hooks/usePageVisibility";
import { useThreadVisibility } from "@/hooks/useThreadVisibility";
import { promoteSubagentTask } from "@/lib/api";
import { hasKeyboardFocusIntent } from "@/lib/focus-modality";
import { useLiquidGlass } from "@/lib/liquid-glass";
import type { NanobotClient } from "@/lib/nanobot-client";
import { isActiveSubagentTask, type ObservedSubagentTask } from "@/lib/subagent-tasks";
import type { SubagentTaskSnapshot, WebuiThreadPersistedPayload } from "@/lib/types";
import { cn } from "@/lib/utils";

export { useSubagentTasks };
export type SubagentHandoffMessage = Message;

export interface SubagentComposerSlotProps {
  task: SubagentTaskSnapshot;
  onSend: (...args: Parameters<SendMessage>) => Promise<boolean>;
  disabled: boolean;
  placeholder: string;
  inputAriaLabel: string;
}

export type OpenSubagentChat = (
  sessionKey: string, initialMessage?: SubagentHandoffMessage, beforeNavigate?: () => void,
) => Promise<void> | void;

type ControllerProps = Pick<ComponentProps<typeof SubagentThread>, "token" | "cliApps" | "mcpPresets" | "onOpenFilePreview"> & {
  client: Pick<NanobotClient, "requestMutation" | "subagentTasks" | "threadCache">;
  sessionKey: string | null;
  enabled: boolean;
  historyEnabled?: boolean;
  windowReady?: boolean;
  active?: boolean;
  sidebarHost?: HTMLElement | null;
  forceDrawer?: boolean;
  dismissToken?: number;
  onDetailOpenChange?: (open: boolean) => void;
  onOpenPromotedChat?: OpenSubagentChat;
  renderComposer?: (props: SubagentComposerSlotProps) => ReactNode;
};

function useSubagentTasksController({
  client, sessionKey, enabled, historyEnabled = false, windowReady = true, active = true,
  sidebarHost, forceDrawer, dismissToken = 0, onDetailOpenChange, onOpenPromotedChat, renderComposer, ...thread
}: ControllerProps) {
  const { t } = useTranslation("common");
  const showToast = useToast();
  const panelId = useId();
  const visible = useThreadVisibility() && active;
  const available = enabled && visible;
  const watching = usePageVisibility() && available;
  const { token } = thread;
  const source = watching && token ? sessionKey : null;
  const view = useMemo(() => client.subagentTasks.view(source, token, watching), [client, source, token, watching]);
  const { tasks, stoppingId } = useSyncExternalStore(view.subscribe, view.getSnapshot, view.getSnapshot);
  const [selectedId, setSelectedId] = useState<string | null>();
  const [promotingId, setPromotingId] = useState<string | null>(null);
  const [narrow, setNarrow] = useState(false);
  const visit = useRef<{
    selected?: ObservedSubagentTask;
    thread?: { taskId: string; payload: WebuiThreadPersistedPayload };
  }>({});
  const trigger = useRef<HTMLButtonElement | null>(null);
  const buttons = useRef(new Map<string, HTMLButtonElement>());
  const interactedOutside = useRef(false);
  const [scroller, setScroller] = useState<HTMLDivElement | null>(null);
  const content = useRef<HTMLDivElement>(null);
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
  useLayoutEffect(() => {
    setPromotingId(null);
    dismiss(true);
    return () => { visit.current = {}; };
  }, [client, dismiss, sessionKey]);
  const lastDismissToken = useRef(dismissToken);
  useEffect(() => {
    if (!visible || lastDismissToken.current !== dismissToken) dismiss();
    lastDismissToken.current = dismissToken;
  }, [visible, dismiss, dismissToken]);

  const open = useCallback((task: SubagentTaskSnapshot, target: HTMLButtonElement | null) => {
    trigger.current = target;
    interactedOutside.current = false;
    setSelectedId(task.task_id);
    onDetailOpenChange?.(true);
  }, [onDetailOpenChange]);
  const register = useCallback<SubagentTasksContextValue["register"]>((key, button, previous) => {
    if (button) buttons.current.set(key, button);
    else if (buttons.current.get(key) === previous) buttons.current.delete(key);
  }, []);
  const restoreFocus = useCallback(() => {
    const saved = trigger.current;
    if (!visible || !saved) return;
    const { subagentSurface: surface, subagentId: id } = saved.dataset;
    const registered = buttons.current;
    const button = saved.isConnected ? saved : !id ? null
      : (surface ? registered.get(`${surface}:${id}`) : undefined)
        ?? registered.get(`trajectory:${id}`) ?? registered.get(`activity:${id}`);
    const focusable = (node?: HTMLElement | null) => node?.isConnected && !node.closest("[hidden], [inert]");
    const dock = "[data-testid='subagent-task-dock-trigger']";
    const activity = ".activity-shell-trigger";
    const fallback = surface === "activity" ? dock : surface === "trajectory" ? activity : null;
    const focus = focusable(button) ? button
      : button?.closest(".subagent-task-dock")?.querySelector<HTMLElement>(dock)
        ?? button?.closest(".activity-shell")?.querySelector<HTMLElement>(`${activity}, [data-thread-disclosure]`)
        ?? (fallback && (sidebarHost ?? document).querySelector<HTMLElement>(fallback));
    if (focusable(focus)) focus?.focus({ preventScroll: true });
  }, [visible, sidebarHost]);

  const selected = available ? tasks.find(task => task.task_id === selectedId) : undefined;
  if (selected) visit.current.selected = selected;
  const detailOpen = !!selected;
  const drawer = forceDrawer || narrow;
  const close = useCallback((restore = true) => {
    dismiss();
    if (restore) requestAnimationFrame(restoreFocus);
  }, [dismiss, restoreFocus]);
  const onPanelKeyDown = usePanelEscape(detailOpen && !drawer, close);
  const taskId = selected?.task_id;
  const rememberThread = useCallback((payload: WebuiThreadPersistedPayload | null) => {
    if (taskId && payload) visit.current.thread = { taskId, payload };
  }, [taskId]);

  const reportFailure = useCallback((source: typeof visit.current, operation: "stopFailed" | "openAsChatFailed", reason: unknown) => {
    if (source !== visit.current) return;
    showToast?.({ tone: "error", message: t(`thread.subagents.${operation}`), detail: reason instanceof Error ? reason.message : undefined });
  }, [showToast, t]);
  const stop = useCallback(async (task: SubagentTaskSnapshot) => {
    if (!sessionKey || task.promoted) return;
    const source = visit.current;
    try { await view.stop(task.task_id); }
    catch (reason) { reportFailure(source, "stopFailed", reason); }
  }, [sessionKey, reportFailure, view]);
  const promote = useCallback(async (task: SubagentTaskSnapshot, message?: Message) => {
    if (!sessionKey || !onOpenPromotedChat) return false;
    const source = visit.current;
    setPromotingId(task.task_id);
    try {
      let key = task.session_key;
      if (!task.promoted) {
        const promoted = await promoteSubagentTask(client, sessionKey, task.task_id);
        if (source !== visit.current) return false;
        view.observe(promoted.task);
        key = promoted.session_key;
      }
      const cached = source.thread;
      if (cached?.taskId === task.task_id && cached.payload.revision) client.threadCache.set(key, cached.payload);
      await onOpenPromotedChat(key, message, () => dismiss(true));
      return true;
    } catch (reason) {
      reportFailure(source, "openAsChatFailed", reason);
      return false;
    } finally {
      if (source === visit.current) setPromotingId(null);
    }
  }, [client, dismiss, onOpenPromotedChat, sessionKey, reportFailure, view]);
  const onSend = useCallback<SubagentComposerSlotProps["onSend"]>(async (content, images, options) => {
    if (!selected) return false;
    return promote(selected, {
      content, images, options: isActiveSubagentTask(selected) ? { ...options, continueActiveTurn: true } : options,
    });
  }, [promote, selected]);

  const value = useMemo<SubagentTasksContextValue>(() => ({
    sessionKey, available, detailOpen, tasks: enabled ? tasks : [], stoppingId, open, stop, register,
  }), [sessionKey, available, detailOpen, enabled, tasks, stoppingId, open, stop, register]);
  const task = visit.current.selected;
  if (!task || !sessionKey) return { value, detailSurface: null };

  const disabled = promotingId !== null;
  const promoting = promotingId === task.task_id;
  const replyPlaceholder = task.promoted
    ? t("thread.subagents.replyInTopicPlaceholder", { defaultValue: "Reply in this topic" })
    : t("thread.subagents.replyAndPromotePlaceholder", { defaultValue: "Reply and open as topic" });
  const replyHint = task.promoted
    ? t("thread.subagents.replyOpensTopicHint", { defaultValue: "Sending a reply switches to this topic." })
    : t("thread.subagents.replyPromotesHint", { defaultValue: "Sending a reply opens this subtask as its own topic." });
  const panelBody = <>
    <div className="pointer-events-none absolute inset-x-0 top-0 z-20 flex items-center justify-between gap-2 px-2 pt-2">
      <TaskTitle task={task} />
      <div className="flex shrink-0 items-center gap-1.5">
        {onOpenPromotedChat && (
          <PanelAction label={t("thread.subagents.openAsChat")} data-testid="subagent-open-as-chat"
            aria-busy={promoting} disabled={disabled || stoppingId !== null} onClick={() => void promote(task)}>
            {promoting ? <LoadingRing className="h-3.5 w-3.5" /> : <ArrowUpRight className="h-4 w-4" aria-hidden />}
          </PanelAction>
        )}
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
    {onOpenPromotedChat && (
      <div className="shrink-0 px-3 pb-2.5 pt-1">
        <p
          data-testid="subagent-promote-hint"
          className="mb-1.5 flex items-center gap-1.5 px-1 text-[11.5px] leading-4 text-muted-foreground"
        >
          <ArrowUpRight className="h-3 w-3 shrink-0" aria-hidden />
          <span>{replyHint}</span>
        </p>
        {renderComposer ? renderComposer({
          task,
          onSend,
          disabled,
          placeholder: replyPlaceholder,
          inputAriaLabel: replyPlaceholder,
        }) : (
          <ThreadComposer
            key={task.session_key}
            draftKey={`subagent:${task.session_key}`}
            onSend={onSend}
            disabled={disabled}
            placeholder={replyPlaceholder}
            inputAriaLabel={replyPlaceholder}
            variant="thread"
            narrow
          />
        )}
      </div>
    )}
  </>;

  const panel = { id: panelId, "data-testid": "subagent-sidebar" };
  const detailSurface = drawer ? (
    <Dialog open={detailOpen} onOpenChange={next => { if (!next) dismiss(); }} modal={!sidebarHost}>
      <DialogContent {...panel} portalContainer={sidebarHost} placement="bottom" showCloseButton={false}
        aria-describedby={undefined} data-subagent-sheet=""
        overlayClassName={cn("context-drawer-backdrop", sidebarHost && "absolute bg-black/25 backdrop-blur-[8px] sm:bg-transparent sm:backdrop-blur-none")}
        className={cn(
          "context-drawer-panel relative flex h-[85%] min-h-0 max-w-none flex-col gap-0 overflow-hidden p-0",
          forceDrawer ? "pb-[calc(var(--pane-composer-overlap,0px)+env(safe-area-inset-bottom))]" : "pb-[env(safe-area-inset-bottom)]",
        )}
        onCloseAutoFocus={event => {
          event.preventDefault();
          if (!interactedOutside.current) restoreFocus();
        }}
        onInteractOutside={() => { interactedOutside.current = true; }}
      >
        <DialogTitle className="sr-only">{task.title}</DialogTitle>
        {panelBody}
      </DialogContent>
    </Dialog>
  ) : createPortal(
    <SidebarPanel {...panel} open={detailOpen} width={420} floating={!sidebarHost} aria-label={task.title} onKeyDown={onPanelKeyDown}>
      <div data-subagent-sheet="" className={cn(sidePanelSurfaceClassName, "relative flex h-full min-h-0 flex-1 flex-col")}>
        {panelBody}
      </div>
    </SidebarPanel>,
    sidebarHost ?? document.body,
  );
  return { value, detailSurface };
}

export function SubagentTasksHost({ onContextChange, ...props }: ControllerProps & {
  onContextChange: (value: SubagentTasksContextValue | null) => void;
}) {
  const { value, detailSurface } = useSubagentTasksController(props);
  useEffect(() => { onContextChange(value); }, [onContextChange, value]);
  useEffect(() => () => onContextChange(null), [onContextChange]);
  return detailSurface;
}

function canStopTask(task: SubagentTaskSnapshot) {
  return !task.promoted && (task.state === "queued" || task.state === "running");
}

export function StopTask({ task, context, panel, disabled }: {
  task: SubagentTaskSnapshot; context: SubagentTasksContextValue; panel?: boolean; disabled?: boolean;
}) {
  const { t } = useTranslation("common");
  if (!canStopTask(task)) return null;
  const label = t("thread.subagents.stopTask", { label: task.title });
  const stopping = context.stoppingId === task.task_id;
  const action = { "aria-busy": stopping, disabled: disabled || context.stoppingId !== null, onClick: () => void context.stop(task) };
  if (panel) return <PanelAction {...action} label={label} primary>
    {task.state === "running" ? <ComposerActionIcon state="stop" /> : <StopIcon className="h-3.5 w-3.5" aria-hidden />}
  </PanelAction>;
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
  const hasStopRing = task.state === "running" && canStopTask(task);
  const ref = useRef<HTMLDivElement>(null);
  useLiquidGlass(ref, { rim: "along" });
  return <div ref={ref} className="liquid-glass-capsule pointer-events-auto inline-flex h-8 min-w-0 max-w-full items-center gap-1.5 rounded-full px-2.5 text-[13px] font-medium leading-none text-foreground/90">
    {task.state === "done"
      ? <img src="/brand/nanobot_mark.svg" alt="" draggable={false} className="h-4 w-4 shrink-0 select-none object-contain" />
      : !hasStopRing && <TaskStateIcon task={task} />}
    <span className="min-w-0 truncate">{task.title}</span>
    {task.state !== "done" && task.state !== "running" && (
      <span className="shrink-0 text-[11.5px] font-normal text-muted-foreground">{t(`thread.subagents.states.${task.state}`)}</span>
    )}
  </div>;
}

const taskIcons = {
  queued: QueuedTaskIcon, stopping: StoppingTaskIcon, cancelled: CancelledTaskIcon,
  incomplete: IncompleteTaskIcon, interrupted: InterruptedTaskIcon, error: ErrorTaskIcon,
};

function TaskStateIcon({ task: { state } }: { task: SubagentTaskSnapshot }) {
  const size = "h-3.5 w-3.5 shrink-0";
  const Icon = state === "running" || state === "done" ? null : taskIcons[state];
  const tone = state === "error" || state === "incomplete" ? "text-destructive" : "text-muted-foreground";
  return <span aria-hidden className="inline-flex shrink-0 items-center justify-center">
    <BlurMorph contentKey={state} variant="icon" className="shrink-0">
      {Icon ? <Icon className={`${size} ${tone}`} aria-hidden />
        : state === "running" ? <LoadingRing className={`${size} ${tone}`} /> : <span className={`${size} block`} aria-hidden />}
    </BlurMorph>
  </span>;
}

export function needsReview(task: ObservedSubagentTask) {
  return task.state === "error" || task.state === "incomplete" || task.state === "interrupted";
}

export function SubagentTaskButton({ task }: { task: ObservedSubagentTask }) {
  const context = useSubagentTasks();
  const { t } = useTranslation("common");
  const button = useRef<HTMLButtonElement | null>(null);
  const completed = task.state === "done";
  return <button type="button" data-subagent-id={task.task_id} data-subagent-surface="activity" ref={node => {
    context?.register(`activity:${task.task_id}`, node, button.current);
    button.current = node;
  }}
    onClick={(event) => context?.open(task, event.currentTarget)}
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
