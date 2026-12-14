import {
  ArrowUpRight,
  CancelledTaskIcon,
  ErrorTaskIcon,
  IncompleteTaskIcon,
  InterruptedTaskIcon,
  QueuedTaskIcon,
  StopIcon,
  StoppingTaskIcon,
  X,
} from "@/icons";
import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
} from "react";
import { createPortal } from "react-dom";
import { useTranslation } from "react-i18next";

import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog";
import { LoadingRing } from "@/components/ui/loading-ring";
import { BlurMorph } from "@/components/ui/motion-primitives";
import { HoverHint } from "@/components/ui/hover-hint";
import { SidebarPanel } from "@/components/ui/sidebar-panel";
import { TaskElapsed } from "@/components/thread/SubagentTaskElapsed";
import {
  SubagentTasksContext,
  useSubagentTasks,
  type SubagentTasksContextValue,
} from "@/components/thread/subagent-tasks-context";
import { SubagentThread } from "@/components/thread/SubagentThread";
import { ThreadComposer } from "@/components/thread/ThreadComposer";
import { ComposerActionIcon } from "@/components/thread/ComposerActionIcon";
import { useToast } from "@/components/ui/toast";
import type { SendAttachment, SendOptions } from "@/hooks/useNanobotStream";
import { usePageVisibility } from "@/hooks/usePageVisibility";
import { useThreadVisibility } from "@/hooks/useThreadVisibility";
import { cancelSubagentTask, fetchSubagentTasks, promoteSubagentTask } from "@/lib/api";
import { hasAnyOverlayMounted } from "@/lib/dom-overlays";
import { hasKeyboardFocusIntent } from "@/lib/focus-modality";
import { useLiquidGlass } from "@/lib/liquid-glass";
import type { NanobotClient } from "@/lib/nanobot-client";
import { isActiveSubagentTask, mergeSubagentTasks, type ObservedSubagentTask } from "@/lib/subagent-tasks";
import type { SubagentTaskSnapshot, WebuiThreadPersistedPayload } from "@/lib/types";
import { cn } from "@/lib/utils";
import { webuiThreadCache } from "@/lib/webui-thread-cache";

export { useSubagentTasks };

const SUBAGENT_SIDEBAR_WIDTH = 420;
const SUBAGENT_DRAWER_BREAKPOINT = 780;

export interface SubagentHandoffMessage {
  content: string;
  images?: SendAttachment[];
  options?: SendOptions;
}

export interface SubagentComposerSlotProps {
  task: SubagentTaskSnapshot;
  onSend: (
    content: string,
    images?: SendAttachment[],
    options?: SendOptions,
  ) => Promise<boolean>;
  disabled: boolean;
}

interface SubagentTasksProviderProps {
  client: Pick<NanobotClient, "requestMutation" | "onSessionUpdate" | "onStatus">;
  sessionKey: string | null;
  token: string;
  enabled: boolean;
  historyEnabled?: boolean;
  windowReady?: boolean;
  active?: boolean;
  sidebarHost?: HTMLElement | null;
  forceDrawer?: boolean;
  dismissToken?: number;
  onDetailOpenChange?: (open: boolean) => void;
  onOpenPromotedChat?: (
    sessionKey: string,
    initialMessage?: SubagentHandoffMessage,
    beforeNavigate?: () => void,
  ) => Promise<void> | void;
  renderComposer?: (props: SubagentComposerSlotProps) => ReactNode;
  children: ReactNode;
}

export function SubagentTasksProvider({
  client,
  sessionKey,
  token,
  enabled,
  historyEnabled = false,
  windowReady = true,
  active = true,
  sidebarHost,
  forceDrawer = false,
  dismissToken = 0,
  onDetailOpenChange,
  onOpenPromotedChat,
  renderComposer,
  children,
}: SubagentTasksProviderProps) {
  const { t } = useTranslation("common");
  const showToast = useToast();
  const pageVisible = usePageVisibility();
  const paneVisible = useThreadVisibility();
  const panelId = useId();
  const [tasks, setTasks] = useState<ObservedSubagentTask[]>([]);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [suppressCloseAnimation, setSuppressCloseAnimation] = useState(false);
  const [stoppingId, setStoppingId] = useState<string | null>(null);
  const [promotingId, setPromotingId] = useState<string | null>(null);
  const [narrow, setNarrow] = useState(false);
  const scopeGeneration = useRef(0);
  const mounted = useRef(true);
  const trigger = useRef<HTMLButtonElement | null>(null);
  const buttons = useRef(new Map<string, HTMLButtonElement>());
  const latestThreadRef = useRef<{ taskId: string; payload: WebuiThreadPersistedPayload } | null>(null);
  const lastSelectedRef = useRef<ObservedSubagentTask | undefined>(undefined);
  const interactedOutsideDrawer = useRef(false);
  const taskRef = useRef(tasks);
  taskRef.current = tasks;
  const readState = useMemo(() => ({ inFlight: false, pending: false }), [client, sessionKey]);
  const readStateRef = useRef(readState);
  readStateRef.current = readState;
  const refreshRef = useRef<(() => void) | null>(null);

  useEffect(() => {
    const measure = () => setNarrow((sidebarHost?.clientWidth ?? window.innerWidth) < SUBAGENT_DRAWER_BREAKPOINT);
    measure();
    const observer = typeof ResizeObserver !== "undefined" ? new ResizeObserver(measure) : null;
    if (sidebarHost && observer) observer.observe(sidebarHost);
    window.addEventListener("resize", measure);
    return () => {
      observer?.disconnect();
      window.removeEventListener("resize", measure);
    };
  }, [sidebarHost]);

  const mergeTasks = useCallback((incoming: SubagentTaskSnapshot[]) => {
    const next = mergeSubagentTasks(taskRef.current, incoming);
    taskRef.current = next;
    setTasks(next);
  }, []);

  const notifyDetailOpen = useCallback((nextOpen: boolean) => {
    onDetailOpenChange?.(nextOpen);
  }, [onDetailOpenChange]);

  useLayoutEffect(() => {
    scopeGeneration.current += 1;
    taskRef.current = [];
    latestThreadRef.current = null;
    lastSelectedRef.current = undefined;
    setTasks([]);
    setSelectedId(null);
    setSuppressCloseAnimation(false);
    setStoppingId(null);
    setPromotingId(null);
    notifyDetailOpen(false);
    return () => { scopeGeneration.current += 1; };
  }, [client, notifyDetailOpen, sessionKey]);

  const lastDismissToken = useRef(dismissToken);
  useEffect(() => {
    if (dismissToken !== lastDismissToken.current) {
      lastDismissToken.current = dismissToken;
      setSelectedId(null);
      notifyDetailOpen(false);
    }
  }, [dismissToken, notifyDetailOpen]);

  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  useEffect(() => {
    if (!active || !paneVisible) {
      setSelectedId(null);
      notifyDetailOpen(false);
    }
  }, [active, notifyDetailOpen, paneVisible]);

  useEffect(() => {
    if (!enabled || !active || !pageVisible || !paneVisible || !sessionKey || !token) return;
    const chatId = sessionKey.startsWith("websocket:")
      ? sessionKey.slice("websocket:".length)
      : null;
    if (!chatId) return;
    let subscribing = true;
    const unsubscribeUpdate = client.onSessionUpdate((updatedChatId, scope) => {
      if (updatedChatId === chatId && scope === "subagents") {
        refreshRef.current?.();
      }
    });
    const unsubscribeStatus = client.onStatus((status) => {
      if (!subscribing && status === "open") refreshRef.current?.();
    });
    subscribing = false;
    return () => {
      unsubscribeUpdate();
      unsubscribeStatus();
    };
  }, [client, enabled, active, sessionKey, token, pageVisible, paneVisible]);

  useEffect(() => {
    if (!enabled || !active || !pageVisible || !paneVisible || !sessionKey || !token || !windowReady) return;
    let cancelled = false;
    let scheduled = false;
    const controller = new AbortController();
    const read = () => {
      if (readState.inFlight) {
        readState.pending = true;
        return;
      }
      readState.inFlight = true;
      readState.pending = false;
      void fetchSubagentTasks(token, sessionKey, controller.signal).then((payload) => {
        if (!mounted.current || cancelled || readStateRef.current !== readState) return;
        mergeTasks(payload.tasks);
      }).catch(() => {
        // Background read failures retain the last task snapshot and remain retryable.
      }).finally(() => {
        readState.inFlight = false;
        if (!cancelled && readStateRef.current === readState && readState.pending) {
          readState.pending = false;
          refreshRef.current?.();
        }
      });
    };
    const refresh = () => {
      if (cancelled) return;
      if (scheduled) return;
      scheduled = true;
      queueMicrotask(() => {
        scheduled = false;
        if (!cancelled) read();
      });
    };
    refreshRef.current = refresh;
    refresh();
    const focus = () => refresh();
    window.addEventListener("focus", focus);
    return () => {
      cancelled = true;
      controller.abort();
      refreshRef.current = null;
      window.removeEventListener("focus", focus);
    };
  }, [client, enabled, active, sessionKey, token, pageVisible, paneVisible, windowReady, readState, mergeTasks]);

  const stop = useCallback(async (task: SubagentTaskSnapshot) => {
    if (!sessionKey || task.promoted) return;
    const generation = scopeGeneration.current;
    setStoppingId(task.task_id);
    try {
      const next = await cancelSubagentTask(client, sessionKey, task.task_id);
      if (!mounted.current || generation !== scopeGeneration.current) return;
      mergeTasks([next]);
    } catch (reason) {
      if (mounted.current && generation === scopeGeneration.current) {
        showToast?.({
          message: t("thread.subagents.stopFailed"),
          detail: reason instanceof Error ? reason.message : undefined,
          tone: "error",
        });
      }
    } finally {
      if (mounted.current && generation === scopeGeneration.current) setStoppingId(null);
    }
  }, [client, mergeTasks, sessionKey, showToast, t]);

  const restoreTriggerFocus = useCallback(() => {
    if (!active || !paneVisible) return;
    const target = trigger.current?.isConnected ? trigger.current
      : buttons.current.get(`${trigger.current?.dataset.subagentSurface}:${trigger.current?.dataset.subagentId}`);
    const focusTarget = target?.closest("[hidden], [inert]")
      ? target.closest("[data-subagent-results]")?.querySelector<HTMLButtonElement>("[aria-expanded]") : target;
    focusTarget?.focus({ preventScroll: true });
  }, [active, paneVisible]);

  const openTask = useCallback((task: SubagentTaskSnapshot, target: HTMLButtonElement | null) => {
    trigger.current = target;
    interactedOutsideDrawer.current = false;
    setSuppressCloseAnimation(false);
    setSelectedId(task.task_id);
    notifyDetailOpen(true);
  }, [notifyDetailOpen]);

  const closeDetail = useCallback((restoreFocus = false) => {
    setSuppressCloseAnimation(false);
    setSelectedId(null);
    notifyDetailOpen(false);
    if (restoreFocus && hasKeyboardFocusIntent(document)) {
      requestAnimationFrame(() => restoreTriggerFocus());
    }
  }, [notifyDetailOpen, restoreTriggerFocus]);

  const registerButton = useCallback((key: string, button: HTMLButtonElement | null, previous?: HTMLButtonElement | null) => {
    if (button) buttons.current.set(key, button);
    else if (buttons.current.get(key) === previous) buttons.current.delete(key);
  }, []);

  const selected = enabled && active && paneVisible ? tasks.find((task) => task.task_id === selectedId) : undefined;
  if (selected) lastSelectedRef.current = selected;
  const displayTask = selected ?? (suppressCloseAnimation ? undefined : lastSelectedRef.current);
  const available = enabled && active && paneVisible;
  const detailOpen = !!selected;
  const useDrawer = forceDrawer || narrow;

  useEffect(() => {
    if (!detailOpen || useDrawer) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented || event.isComposing) return;
      if (hasAnyOverlayMounted()) return;
      event.preventDefault();
      closeDetail(true);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [closeDetail, detailOpen, useDrawer]);

  const canStopDisplay = Boolean(
    displayTask && !displayTask.promoted && (displayTask.state === "queued" || displayTask.state === "running"),
  );
  const selectedTaskId = selected?.task_id ?? null;
  const handleThreadPayload = useCallback((payload: WebuiThreadPersistedPayload | null) => {
    if (selectedTaskId && payload) {
      latestThreadRef.current = { taskId: selectedTaskId, payload };
    }
  }, [selectedTaskId]);

  const openTaskAsChat = useCallback(async (
    task: SubagentTaskSnapshot,
    initialMessage?: SubagentHandoffMessage,
  ): Promise<boolean> => {
    if (!sessionKey || !onOpenPromotedChat) return false;
    const generation = scopeGeneration.current;
    setPromotingId(task.task_id);
    try {
      let targetSessionKey = task.session_key;
      if (!task.promoted) {
        const promoted = await promoteSubagentTask(client, sessionKey, task.task_id);
        if (!mounted.current || generation !== scopeGeneration.current) return false;
        mergeTasks([promoted.task]);
        targetSessionKey = promoted.session_key;
      }
      const cached = latestThreadRef.current;
      if (cached && cached.taskId === task.task_id && cached.payload.revision) {
        webuiThreadCache.set(targetSessionKey, cached.payload);
      }
      await onOpenPromotedChat(
        targetSessionKey,
        initialMessage,
        () => {
          lastSelectedRef.current = undefined;
          setSuppressCloseAnimation(true);
          setSelectedId(null);
          notifyDetailOpen(false);
        },
      );
      return true;
    } catch (reason) {
      if (mounted.current && generation === scopeGeneration.current) {
        showToast?.({
          message: t("thread.subagents.openAsChatFailed"),
          detail: reason instanceof Error ? reason.message : undefined,
          tone: "error",
        });
      }
      return false;
    } finally {
      if (mounted.current && generation === scopeGeneration.current) setPromotingId(null);
    }
  }, [client, mergeTasks, notifyDetailOpen, onOpenPromotedChat, sessionKey, showToast, t]);

  const sendInSubagentSheet = useCallback(async (
    content: string,
    images?: SendAttachment[],
    options?: SendOptions,
  ): Promise<boolean> => {
    if (!selected) return false;
    return openTaskAsChat(selected, {
      content,
      images,
      options: isActiveSubagentTask(selected)
        ? { ...options, continueActiveTurn: true }
        : options,
    });
  }, [openTaskAsChat, selected]);

  const onPanelKeyDown = useCallback((event: ReactKeyboardEvent<HTMLElement>) => {
    if (event.key === "Escape" && !event.defaultPrevented && !hasAnyOverlayMounted()) {
      event.preventDefault();
      closeDetail(true);
    }
  }, [closeDetail]);

  const visibleTasks = useMemo(() => (enabled ? tasks : []), [enabled, tasks]);
  const value = useMemo<SubagentTasksContextValue>(() => ({
    sessionKey,
    available,
    detailOpen,
    tasks: visibleTasks,
    stopError: null,
    stoppingId,
    open: openTask,
    stop,
    register: registerButton,
  }), [sessionKey, available, detailOpen, visibleTasks, stoppingId, openTask, stop, registerButton]);

  const panelBody = displayTask && sessionKey ? (
    <>
      <SubagentPanelHeader
        task={displayTask}
        canStop={canStopDisplay}
        canOpenAsChat={Boolean(onOpenPromotedChat)}
        stopDisabled={stoppingId !== null || promotingId !== null}
        stopping={stoppingId === displayTask.task_id}
        promoting={promotingId === displayTask.task_id}
        onStop={() => void stop(displayTask)}
        onOpenAsChat={() => void openTaskAsChat(displayTask)}
        onClose={() => closeDetail(true)}
      />
      <div className="subagent-panel-scroll min-h-0 flex-1 overflow-y-auto overscroll-contain pt-[52px] pb-3">
        {displayTask.error ? (
          <p role="alert" className="whitespace-pre-wrap break-words px-4 pb-3 text-sm text-destructive">
            {displayTask.error}
          </p>
        ) : null}
        <SubagentThread
          key={`${sessionKey}:${displayTask.task_id}`}
          token={token}
          sessionKey={sessionKey}
          task={displayTask}
          historyEnabled={historyEnabled}
          isStreaming={isActiveSubagentTask(displayTask)}
          onThreadPayload={handleThreadPayload}
        />
      </div>
      {onOpenPromotedChat ? (
        <div className="shrink-0 px-3 pb-2.5 pt-1">
          {renderComposer ? renderComposer({
            task: displayTask,
            onSend: sendInSubagentSheet,
            disabled: promotingId !== null,
          }) : (
            <ThreadComposer
              key={displayTask.session_key}
              draftKey={`subagent:${displayTask.session_key}`}
              onSend={sendInSubagentSheet}
              disabled={promotingId !== null}
              variant="thread"
              narrow
            />
          )}
        </div>
      ) : null}
    </>
  ) : null;

  const detailSurface = displayTask && sessionKey ? (
    useDrawer ? (
      <Dialog
        open={detailOpen}
        onOpenChange={(open) => {
          if (!open) closeDetail(false);
        }}
        modal={!sidebarHost}
      >
        <DialogContent
          portalContainer={sidebarHost}
          placement="bottom"
          id={panelId}
          showCloseButton={false}
          aria-describedby={undefined}
          data-subagent-sheet=""
          data-testid="subagent-sidebar"
          overlayClassName={cn(
            "context-drawer-backdrop",
            sidebarHost && "absolute bg-black/25 backdrop-blur-[8px] sm:bg-transparent sm:backdrop-blur-none",
          )}
          className={cn(
            "context-drawer-panel relative flex h-[85%] min-h-0 max-w-none flex-col gap-0 overflow-hidden p-0",
            forceDrawer
              ? "pb-[calc(var(--pane-composer-overlap,0px)+env(safe-area-inset-bottom))]"
              : "pb-[env(safe-area-inset-bottom)]",
          )}
          onCloseAutoFocus={(event) => {
            event.preventDefault();
            if (!interactedOutsideDrawer.current) restoreTriggerFocus();
          }}
          onInteractOutside={() => {
            interactedOutsideDrawer.current = true;
          }}
        >
          <DialogTitle className="sr-only">{displayTask.label}</DialogTitle>
          {panelBody}
        </DialogContent>
      </Dialog>
    ) : !suppressCloseAnimation ? createPortal(
      <SidebarPanel
        open={detailOpen}
        width={SUBAGENT_SIDEBAR_WIDTH}
        floating={!sidebarHost}
        id={panelId}
        aria-label={displayTask.label}
        data-testid="subagent-sidebar"
        onKeyDown={onPanelKeyDown}
      >
        <div
          data-subagent-sheet=""
          className="context-inspector-surface relative flex h-full min-h-0 flex-1 flex-col overflow-hidden rounded-[24px] bg-card"
        >
          {panelBody}
        </div>
      </SidebarPanel>,
      sidebarHost ?? document.body,
    ) : null
  ) : null;

  return <SubagentTasksContext.Provider value={value}>
    {children}
    {detailSurface}
  </SubagentTasksContext.Provider>;
}

function SubagentPanelHeader({
  task,
  canStop,
  canOpenAsChat,
  stopDisabled,
  stopping,
  promoting,
  onStop,
  onOpenAsChat,
  onClose,
}: {
  task: SubagentTaskSnapshot;
  canStop: boolean;
  canOpenAsChat: boolean;
  stopDisabled: boolean;
  stopping: boolean;
  promoting: boolean;
  onStop: () => void;
  onOpenAsChat: () => void;
  onClose: () => void;
}) {
  const { t } = useTranslation("common");
  const titlePillRef = useRef<HTMLDivElement>(null);
  const openBtnRef = useRef<HTMLButtonElement>(null);
  const stopBtnRef = useRef<HTMLButtonElement>(null);
  const closeBtnRef = useRef<HTMLButtonElement>(null);
  useLiquidGlass(titlePillRef, { rim: "along", refract: false });
  useLiquidGlass(openBtnRef, { rim: "along", refract: false, enabled: canOpenAsChat });
  useLiquidGlass(stopBtnRef, { rim: "along", refract: false, enabled: canStop });
  useLiquidGlass(closeBtnRef, { rim: "along", refract: false });
  const showStateText = task.state !== "done" && task.state !== "running";

  return (
    <div className="pointer-events-none absolute inset-x-0 top-0 z-20 flex items-center justify-between gap-2 px-2 pt-2">
      <div
        ref={titlePillRef}
        className="liquid-glass-capsule pointer-events-auto inline-flex h-8 min-w-0 max-w-full items-center gap-1.5 rounded-full px-2.5 text-[13px] font-medium leading-none text-foreground/90"
      >
        {task.state === "done" ? (
          <img
            src="/brand/nanobot_mark.svg"
            alt=""
            draggable={false}
            className="h-4 w-4 shrink-0 select-none object-contain"
          />
        ) : (
          <TaskStateIcon task={task} />
        )}
        <span className="min-w-0 truncate">{task.label}</span>
        {showStateText ? (
          <span className="shrink-0 text-[11.5px] font-normal text-muted-foreground">
            {t(`thread.subagents.states.${task.state}`)}
          </span>
        ) : null}
      </div>

      <div className="flex shrink-0 items-center gap-1.5">
        {canOpenAsChat ? (
          <HoverHint content={t("thread.subagents.openAsChat")} side="bottom">
            <button
              ref={openBtnRef}
              type="button"
              data-testid="subagent-open-as-chat"
              className="liquid-glass-capsule touch-target pointer-events-auto inline-flex size-8 shrink-0 items-center justify-center rounded-full text-muted-foreground transition-[color,transform] duration-150 hover:text-foreground disabled:text-muted-foreground/50 motion-safe:active:scale-90 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              aria-label={t("thread.subagents.openAsChat")}
              aria-busy={promoting}
              disabled={stopDisabled}
              onClick={onOpenAsChat}
            >
              {promoting ? <LoadingRing className="h-3.5 w-3.5" /> : <ArrowUpRight className="h-4 w-4" aria-hidden />}
            </button>
          </HoverHint>
        ) : null}
        {canStop ? (
          <HoverHint content={t("thread.subagents.stopTask", { label: task.label })} side="bottom">
            <button
              ref={stopBtnRef}
              type="button"
              className="liquid-glass-capsule composer-primary-action touch-target pointer-events-auto inline-flex size-8 shrink-0 items-center justify-center rounded-full text-foreground/80 transition-[color,transform] duration-150 hover:text-foreground disabled:text-muted-foreground/50 motion-safe:active:scale-90 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              aria-label={t("thread.subagents.stopTask", { label: task.label })}
              aria-busy={stopping}
              disabled={stopDisabled}
              onClick={onStop}
            >
              {task.state === "running" ? <ComposerActionIcon state="stop" /> : <StopIcon className="h-3.5 w-3.5" aria-hidden />}
            </button>
          </HoverHint>
        ) : null}
        <HoverHint content={t("common.close")} side="bottom">
          <button
            ref={closeBtnRef}
            type="button"
            className="liquid-glass-capsule touch-target pointer-events-auto inline-flex size-8 shrink-0 items-center justify-center rounded-full text-muted-foreground transition-[color,transform] duration-150 hover:text-foreground motion-safe:active:scale-90 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            aria-label={t("common.close")}
            onClick={onClose}
          >
            <X className="h-4 w-4" aria-hidden />
          </button>
        </HoverHint>
      </div>
    </div>
  );
}

function TaskStateIcon({ task }: { task: SubagentTaskSnapshot }) {
  const className = "h-3.5 w-3.5 shrink-0";
  let icon: ReactNode;
  if (task.state === "running") {
    icon = <LoadingRing className={`${className} text-muted-foreground`} />;
  } else if (task.state === "done") {
    icon = <span className={`${className} block`} aria-hidden />;
  } else {
    const Icon = {
      queued: QueuedTaskIcon, stopping: StoppingTaskIcon,
      cancelled: CancelledTaskIcon, incomplete: IncompleteTaskIcon,
      interrupted: InterruptedTaskIcon, error: ErrorTaskIcon,
    }[task.state];
    const tone = task.state === "error" || task.state === "incomplete" ? "text-destructive" : "text-muted-foreground";
    icon = <Icon className={`${className} ${tone}`} aria-hidden />;
  }
  return (
    <span aria-hidden className="inline-flex shrink-0 items-center justify-center">
      <BlurMorph contentKey={task.state} variant="icon" className="shrink-0">
        {icon}
      </BlurMorph>
    </span>
  );
}

export function SubagentTaskButton({ task, surface = "archive" }: { task: ObservedSubagentTask; surface?: "activity" | "archive" }) {
  const context = useSubagentTasks();
  const { t } = useTranslation("common");
  const button = useRef<HTMLButtonElement | null>(null);
  const activity = surface === "activity";
  const completed = task.state === "done";
  return <button type="button" data-subagent-id={task.task_id} data-subagent-surface={surface} ref={node => {
    context?.register(`${surface}:${task.task_id}`, node, button.current);
    button.current = node;
  }}
    onClick={(event) => context?.open(task, event.currentTarget)}
    className={activity
      ? "grid min-h-11 min-w-0 flex-1 grid-cols-[auto_minmax(0,1fr)_auto] items-center gap-x-2.5 gap-y-0.5 rounded-lg px-2 py-2 text-left text-[13px] leading-5 transition-colors duration-150 hover:bg-muted/70 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring motion-reduce:transition-none sm:min-h-9 sm:grid-cols-[auto_minmax(0,1fr)_auto_auto] sm:py-1.5"
      : "col-span-full grid min-h-11 min-w-0 grid-cols-subgrid items-center gap-y-0.5 rounded-control py-2 text-left text-[13px] leading-5 hover:bg-muted/70 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring sm:min-h-9 sm:py-1.5"}>
    <span className="col-start-1 row-start-1 self-center"><TaskStateIcon task={task} /></span>
    <span className={`col-start-2 row-start-1 min-w-0 line-clamp-2 break-words font-medium sm:line-clamp-none sm:truncate ${activity ? "" : "col-span-2 sm:col-span-1"}`}>{task.label}</span>
    <span className={completed ? "sr-only" : `col-start-2 row-start-2 text-xs leading-4 text-muted-foreground sm:col-start-3 sm:row-start-1 ${activity ? "" : "col-span-2 sm:col-span-1"}`}>{t(`thread.subagents.states.${task.state}`)}</span>
    <span className={`${activity ? "col-start-3 sm:col-start-4" : "col-start-4"} text-right text-xs tabular-nums text-muted-foreground sm:row-start-1 sm:min-w-[5ch] ${completed ? "row-start-1" : "row-start-2"}`}><TaskElapsed task={task} /></span>
  </button>;
}
