import {
  ArrowUpRight,
  CancelledTaskIcon,
  ErrorTaskIcon,
  HelpIcon,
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
  useSyncExternalStore,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
} from "react";
import { createPortal } from "react-dom";
import { useTranslation } from "react-i18next";

import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog";
import { HoverChevron } from "@/components/ui/control-chevron";
import { LoadingRing } from "@/components/ui/loading-ring";
import { BlurMorph } from "@/components/ui/motion-primitives";
import { HoverHint } from "@/components/ui/hover-hint";
import { sidePanelSurfaceClassName } from "@/components/ui/floating-surface";
import { SidebarPanel } from "@/components/ui/sidebar-panel";
import { DiffViewportContext } from "@/components/thread/activity/DiffViewportContext";
import { TaskElapsed } from "@/components/thread/SubagentTaskElapsed";
import {
  SubagentTasksContext,
  useSubagentTasks,
  type SubagentTasksContextValue,
} from "@/components/thread/subagent-tasks-context";
import { SubagentDecisionContent } from "@/components/thread/SubagentDecisionCard";
import { SubagentThread } from "@/components/thread/SubagentThread";
import { ThreadComposer } from "@/components/thread/ThreadComposer";
import { ComposerActionIcon } from "@/components/thread/ComposerActionIcon";
import { useToast } from "@/components/ui/toast";
import type { SendAttachment, SendOptions } from "@/hooks/useNanobotStream";
import { usePageVisibility } from "@/hooks/usePageVisibility";
import { useThreadVisibility } from "@/hooks/useThreadVisibility";
import { ApiError, promoteSubagentTask } from "@/lib/api";
import { hasAnyOverlayMounted } from "@/lib/dom-overlays";
import { hasKeyboardFocusIntent } from "@/lib/focus-modality";
import { useLiquidGlass } from "@/lib/liquid-glass";
import type { NanobotClient } from "@/lib/nanobot-client";
import { isActiveSubagentTask, isWaitingSubagentTask, type ObservedSubagentTask } from "@/lib/subagent-tasks";
import type { CliAppInfo, McpPresetInfo, SubagentTaskSnapshot, WebuiThreadPersistedPayload } from "@/lib/types";
import { cn } from "@/lib/utils";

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
  client: Pick<NanobotClient, "requestMutation" | "subagentTasks" | "threadCache">;
  sessionKey: string | null;
  token: string;
  enabled: boolean;
  historyEnabled?: boolean;
  windowReady?: boolean;
  active?: boolean;
  composerTyping?: boolean;
  sidebarHost?: HTMLElement | null;
  forceDrawer?: boolean;
  dismissToken?: number;
  cliApps?: CliAppInfo[];
  mcpPresets?: McpPresetInfo[];
  onOpenFilePreview?: (path: string) => void;
  onDetailOpenChange?: (open: boolean) => void;
  onOpenPromotedChat?: (
    sessionKey: string,
    initialMessage?: SubagentHandoffMessage,
    beforeNavigate?: () => void,
  ) => Promise<void> | void;
  renderComposer?: (props: SubagentComposerSlotProps) => ReactNode;
  children: ReactNode;
}

type SubagentTasksControllerProps = Omit<SubagentTasksProviderProps, "children">;

function useSubagentTasksController({
  client,
  sessionKey,
  token,
  enabled,
  historyEnabled = false,
  windowReady = true,
  active = true,
  composerTyping = false,
  sidebarHost,
  forceDrawer = false,
  dismissToken = 0,
  cliApps,
  mcpPresets,
  onOpenFilePreview,
  onDetailOpenChange,
  onOpenPromotedChat,
  renderComposer,
}: SubagentTasksControllerProps) {
  const { t } = useTranslation("common");
  const showToast = useToast();
  const pageVisible = usePageVisibility();
  const paneVisible = useThreadVisibility();
  const panelId = useId();
  const available = enabled && active && paneVisible;
  const view = useMemo(
    () => client.subagentTasks.view(available && pageVisible && token ? sessionKey : null, token, available && pageVisible),
    [client, available, pageVisible, sessionKey, token],
  );
  const { tasks, stoppingId, answeringId } = useSyncExternalStore(view.subscribe, view.getSnapshot, view.getSnapshot);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [suppressCloseAnimation, setSuppressCloseAnimation] = useState(false);
  const [promotingId, setPromotingId] = useState<string | null>(null);
  const [decisionCardOpen, setDecisionCardOpen] = useState(false);
  const [focusedDecisionTaskId, setFocusedDecisionTaskId] = useState<string | null>(null);
  const [decisionFocusSignal, setDecisionFocusSignal] = useState(0);
  const [narrow, setNarrow] = useState(false);
  const scopeGeneration = useRef(0);
  const mounted = useRef(true);
  const trigger = useRef<HTMLButtonElement | null>(null);
  const buttons = useRef(new Map<string, HTMLButtonElement>());
  const latestThreadRef = useRef<{ taskId: string; payload: WebuiThreadPersistedPayload } | null>(null);
  const lastSelectedRef = useRef<ObservedSubagentTask | undefined>(undefined);
  const interactedOutsideDrawer = useRef(false);
  const knownQuestionKeysRef = useRef<Set<string>>(new Set());
  const deferredQuestionKeysRef = useRef<Set<string>>(new Set());
  const minimizedQuestionKeysRef = useRef<Set<string>>(new Set());
  const decisionCardOpenRef = useRef(false);
  const [panelScrollNode, setPanelScrollNode] = useState<HTMLDivElement | null>(null);
  const panelScrollRef = useRef<HTMLDivElement | null>(null);
  const panelContentRef = useRef<HTMLDivElement | null>(null);
  const setPanelScrollContainer = useCallback((node: HTMLDivElement | null) => {
    panelScrollRef.current = node;
    setPanelScrollNode(node);
  }, []);
  const panelDiffViewport = useMemo(
    () => (panelScrollNode ? { scroller: panelScrollRef, content: panelContentRef } : null),
    [panelScrollNode],
  );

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

  const notifyDetailOpen = useCallback((nextOpen: boolean) => {
    onDetailOpenChange?.(nextOpen);
  }, [onDetailOpenChange]);

  useLayoutEffect(() => {
    scopeGeneration.current += 1;
    latestThreadRef.current = null;
    lastSelectedRef.current = undefined;
    knownQuestionKeysRef.current = new Set();
    deferredQuestionKeysRef.current = new Set();
    minimizedQuestionKeysRef.current = new Set();
    decisionCardOpenRef.current = false;
    setSelectedId(null);
    setSuppressCloseAnimation(false);
    setPromotingId(null);
    setDecisionCardOpen(false);
    setFocusedDecisionTaskId(null);
    setDecisionFocusSignal(0);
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
    view.setReady(available && pageVisible && Boolean(sessionKey) && Boolean(token) && windowReady);
  }, [view, available, pageVisible, sessionKey, token, windowReady]);

  const stop = useCallback(async (task: SubagentTaskSnapshot) => {
    if (!sessionKey || task.promoted) return;
    const generation = scopeGeneration.current;
    try {
      await view.stop(task.task_id);
    } catch (reason) {
      if (mounted.current && generation === scopeGeneration.current) {
        showToast?.({
          message: t("thread.subagents.stopFailed"),
          detail: reason instanceof Error ? reason.message : undefined,
          tone: "error",
        });
      }
    }
  }, [sessionKey, showToast, t, view]);

  const answer = useCallback(async (
    task: SubagentTaskSnapshot,
    questionId: string,
    reply: string,
  ): Promise<boolean> => {
    if (!sessionKey || task.promoted) return false;
    const trimmed = reply.trim();
    if (!trimmed) return false;
    const generation = scopeGeneration.current;
    try {
      const updated = await view.answer(task.task_id, questionId, trimmed);
      return updated !== null;
    } catch (reason) {
      if (mounted.current && generation === scopeGeneration.current) {
        if (reason instanceof ApiError && reason.status === 409) {
          showToast?.({
            message: t("thread.subagents.decision.alreadyAnswered"),
            tone: "info",
            dedupeKey: `subagent-answer-409:${task.task_id}:${questionId}`,
          });
          view.refresh();
        } else {
          showToast?.({
            message: t("thread.subagents.decision.answerFailed"),
            detail: reason instanceof Error ? reason.message : undefined,
            tone: "error",
          });
        }
      }
      return false;
    }
  }, [sessionKey, showToast, t, view]);

  const observe = useCallback((task: SubagentTaskSnapshot) => {
    view.observe(task);
  }, [view]);

  const restoreTriggerFocus = useCallback(() => {
    if (!active || !paneVisible) return;
    const saved = trigger.current;
    const surface = saved?.dataset.subagentSurface;
    const id = saved?.dataset.subagentId;
    const target = saved?.isConnected
      ? saved
      : (surface && id ? buttons.current.get(`${surface}:${id}`) : undefined)
        ?? (id
          ? buttons.current.get(`trajectory:${id}`)
            ?? buttons.current.get(`activity:${id}`)
          : undefined);
    const isHiddenOrInert = (el: HTMLElement | null | undefined) =>
      !el || !el.isConnected || Boolean(el.closest("[hidden], [inert]"));
    let focusTarget: HTMLElement | null | undefined = target;
    if (isHiddenOrInert(focusTarget)) {
      const scope = sidebarHost ?? document;
      focusTarget = target?.closest(".subagent-task-dock")?.querySelector<HTMLButtonElement>("[data-testid='subagent-task-dock-trigger']")
        ?? target?.closest(".activity-shell")?.querySelector<HTMLButtonElement>(".activity-shell-trigger, [data-thread-disclosure]")
        ?? (surface === "activity"
          ? scope.querySelector<HTMLButtonElement>("[data-testid='subagent-task-dock-trigger']")
          : surface === "trajectory"
            ? scope.querySelector<HTMLButtonElement>(".activity-shell-trigger")
            : null);
    }
    if (!isHiddenOrInert(focusTarget)) {
      focusTarget?.focus({ preventScroll: true });
    }
  }, [active, paneVisible, sidebarHost]);

  const openTask = useCallback((task: SubagentTaskSnapshot, target: HTMLButtonElement | null) => {
    trigger.current = target;
    interactedOutsideDrawer.current = false;
    setSuppressCloseAnimation(false);
    setSelectedId(task.task_id);
    notifyDetailOpen(true);
  }, [notifyDetailOpen]);

  const closeDetail = useCallback((restoreFocus: boolean | "always" = false) => {
    const shouldRestore = restoreFocus === "always"
      || (restoreFocus === true
        && (hasKeyboardFocusIntent(document) || Boolean(document.activeElement?.closest("[data-subagent-sheet]"))));
    setSuppressCloseAnimation(false);
    setSelectedId(null);
    notifyDetailOpen(false);
    if (shouldRestore) {
      requestAnimationFrame(() => restoreTriggerFocus());
    }
  }, [notifyDetailOpen, restoreTriggerFocus]);

  const registerButton = useCallback((key: string, button: HTMLButtonElement | null, previous?: HTMLButtonElement | null) => {
    if (button) buttons.current.set(key, button);
    else if (buttons.current.get(key) === previous) buttons.current.delete(key);
  }, []);

  const selected = available ? tasks.find((task) => task.task_id === selectedId) : undefined;
  if (selected) lastSelectedRef.current = selected;
  const displayTask = selected ?? (suppressCloseAnimation ? undefined : lastSelectedRef.current);
  const detailOpen = !!selected;
  const useDrawer = forceDrawer || narrow;

  useEffect(() => {
    if (!detailOpen || useDrawer) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented || event.isComposing) return;
      if (hasAnyOverlayMounted()) return;
      event.preventDefault();
      closeDetail("always");
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [closeDetail, detailOpen, useDrawer]);

  const canStopDisplay = Boolean(
    displayTask
    && !displayTask.promoted
    && (displayTask.state === "queued" || displayTask.state === "running" || displayTask.state === "waiting_input"),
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
        view.observe(promoted.task);
        targetSessionKey = promoted.session_key;
      }
      const cached = latestThreadRef.current;
      if (cached && cached.taskId === task.task_id && cached.payload.revision) {
        client.threadCache.set(targetSessionKey, cached.payload);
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
  }, [client, notifyDetailOpen, onOpenPromotedChat, sessionKey, showToast, t, view]);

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
      closeDetail("always");
    }
  }, [closeDetail]);

  const visibleTasks = useMemo(() => (enabled ? tasks : []), [enabled, tasks]);
  const waitingTasks = useMemo(() => visibleTasks.filter(isWaitingSubagentTask), [visibleTasks]);

  useEffect(() => {
    if (!available) {
      decisionCardOpenRef.current = false;
      setDecisionCardOpen(false);
      return;
    }
    const currentKeys = new Set(waitingTasks.map((task) => `${task.task_id}:${task.pending_question.id}`));
    const newTasks = waitingTasks.filter(
      (task) => !knownQuestionKeysRef.current.has(`${task.task_id}:${task.pending_question.id}`),
    );
    knownQuestionKeysRef.current = currentKeys;

    for (const key of [...deferredQuestionKeysRef.current]) {
      if (!currentKeys.has(key)) deferredQuestionKeysRef.current.delete(key);
    }
    for (const key of [...minimizedQuestionKeysRef.current]) {
      if (!currentKeys.has(key)) minimizedQuestionKeysRef.current.delete(key);
    }

    if (waitingTasks.length === 0) {
      decisionCardOpenRef.current = false;
      setDecisionCardOpen(false);
      setFocusedDecisionTaskId(null);
      return;
    }

    setFocusedDecisionTaskId((current) => (
      current && waitingTasks.some((task) => task.task_id === current)
        ? current
        : waitingTasks[0].task_id
    ));

    if (newTasks.length > 0) {
      if (decisionCardOpenRef.current) {
        // Card is already open; stay calm and avoid shifting selection unexpectedly.
      } else if (composerTyping) {
        for (const task of newTasks) {
          deferredQuestionKeysRef.current.add(`${task.task_id}:${task.pending_question.id}`);
        }
      } else {
        const firstNew = newTasks[0];
        decisionCardOpenRef.current = true;
        setFocusedDecisionTaskId(firstNew.task_id);
        setDecisionCardOpen(true);
      }
    }

    if (!composerTyping && !decisionCardOpenRef.current && deferredQuestionKeysRef.current.size > 0) {
      const readyTask = waitingTasks.find((task) => {
        const qKey = `${task.task_id}:${task.pending_question.id}`;
        return deferredQuestionKeysRef.current.has(qKey) && !minimizedQuestionKeysRef.current.has(qKey);
      });
      deferredQuestionKeysRef.current.clear();
      if (readyTask) {
        decisionCardOpenRef.current = true;
        setFocusedDecisionTaskId(readyTask.task_id);
        setDecisionCardOpen(true);
      }
    }
  }, [available, composerTyping, waitingTasks]);

  const focusDecision = useCallback((taskId: string) => {
    const target = waitingTasks.find((task) => task.task_id === taskId);
    if (!target) return;
    const qKey = `${target.task_id}:${target.pending_question.id}`;
    minimizedQuestionKeysRef.current.delete(qKey);
    deferredQuestionKeysRef.current.delete(qKey);
    decisionCardOpenRef.current = true;
    setFocusedDecisionTaskId(taskId);
    setDecisionCardOpen(true);
    setDecisionFocusSignal((signal) => signal + 1);
  }, [waitingTasks]);

  const selectDecision = useCallback((taskId: string) => {
    if (waitingTasks.some((task) => task.task_id === taskId)) {
      setFocusedDecisionTaskId(taskId);
    }
  }, [waitingTasks]);

  const collapseDecision = useCallback(() => {
    for (const task of waitingTasks) {
      const qKey = `${task.task_id}:${task.pending_question.id}`;
      minimizedQuestionKeysRef.current.add(qKey);
      deferredQuestionKeysRef.current.delete(qKey);
    }
    decisionCardOpenRef.current = false;
    setDecisionCardOpen(false);
  }, [waitingTasks]);

  const openAsChatAction = useMemo(
    () => (onOpenPromotedChat ? (task: SubagentTaskSnapshot) => openTaskAsChat(task) : null),
    [onOpenPromotedChat, openTaskAsChat],
  );

  const value = useMemo<SubagentTasksContextValue>(() => ({
    sessionKey,
    available,
    detailOpen,
    tasks: visibleTasks,
    stoppingId,
    answeringId,
    promotingId,
    decisionCardOpen,
    focusedDecisionTaskId,
    decisionFocusSignal,
    open: openTask,
    openAsChat: openAsChatAction,
    stop,
    answer,
    observe,
    focusDecision,
    selectDecision,
    collapseDecision,
    register: registerButton,
  }), [
    sessionKey,
    available,
    detailOpen,
    visibleTasks,
    stoppingId,
    answeringId,
    promotingId,
    decisionCardOpen,
    focusedDecisionTaskId,
    decisionFocusSignal,
    openTask,
    openAsChatAction,
    stop,
    answer,
    observe,
    focusDecision,
    selectDecision,
    collapseDecision,
    registerButton,
  ]);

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
      <div
        ref={setPanelScrollContainer}
        className="subagent-panel-scroll min-h-0 flex-1 overflow-y-auto overscroll-contain pt-[52px] pb-3"
      >
        <div ref={panelContentRef}>
          <DiffViewportContext.Provider value={panelDiffViewport}>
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
              cliApps={cliApps}
              mcpPresets={mcpPresets}
              onOpenFilePreview={onOpenFilePreview}
              onThreadPayload={handleThreadPayload}
            />
          </DiffViewportContext.Provider>
        </div>
      </div>
      {isWaitingSubagentTask(displayTask) ? (
        <div
          data-testid="subagent-drawer-decision"
          className="mx-3 mb-2 shrink-0 rounded-2xl border border-foreground/[0.08] bg-foreground/[0.03] px-3 py-2.5 dark:border-white/[0.09] dark:bg-white/[0.04]"
        >
          <div className="mb-1.5 flex items-center gap-1.5">
            <HelpIcon className="h-3.5 w-3.5 shrink-0 text-amber-600 dark:text-amber-400" aria-hidden />
            <span className="text-[11.5px] font-semibold text-amber-700 dark:text-amber-300">
              {t("thread.subagents.decision.title")}
            </span>
          </div>
          <SubagentDecisionContent
            task={displayTask}
            question={displayTask.pending_question}
            answering={answeringId === displayTask.task_id}
            onAnswer={answer}
            compact
          />
        </div>
      ) : null}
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
          <DialogTitle className="sr-only">{displayTask.title}</DialogTitle>
          {panelBody}
        </DialogContent>
      </Dialog>
    ) : !suppressCloseAnimation ? createPortal(
      <SidebarPanel
        open={detailOpen}
        width={SUBAGENT_SIDEBAR_WIDTH}
        floating={!sidebarHost}
        id={panelId}
        aria-label={displayTask.title}
        data-testid="subagent-sidebar"
        onKeyDown={onPanelKeyDown}
      >
        <div
          data-subagent-sheet=""
          className={cn(sidePanelSurfaceClassName, "relative flex h-full min-h-0 flex-1 flex-col")}
        >
          {panelBody}
        </div>
      </SidebarPanel>,
      sidebarHost ?? document.body,
    ) : null
  ) : null;

  return { value, detailSurface };
}

export function SubagentTasksProvider({ children, ...props }: SubagentTasksProviderProps) {
  const { value, detailSurface } = useSubagentTasksController(props);
  return <SubagentTasksContext.Provider value={value}>
    {children}
    {detailSurface}
  </SubagentTasksContext.Provider>;
}

export function SubagentTasksHost({
  onContextChange,
  ...props
}: SubagentTasksControllerProps & {
  onContextChange: (value: SubagentTasksContextValue | null) => void;
}) {
  const { value, detailSurface } = useSubagentTasksController(props);
  useEffect(() => {
    onContextChange(value);
  }, [onContextChange, value]);
  useEffect(() => () => onContextChange(null), [onContextChange]);
  return detailSurface;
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
        <span className="min-w-0 truncate">{task.title}</span>
        {showStateText ? (
          <span
            className={cn(
              "shrink-0 text-[11.5px]",
              task.state === "waiting_input"
                ? "font-medium text-amber-700 dark:text-amber-300"
                : "font-normal text-muted-foreground",
            )}
          >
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
          <HoverHint content={t("thread.subagents.stopTask", { label: task.title })} side="bottom">
            <button
              ref={stopBtnRef}
              type="button"
              className="liquid-glass-capsule composer-primary-action touch-target pointer-events-auto inline-flex size-8 shrink-0 items-center justify-center rounded-full text-foreground/80 transition-[color,transform] duration-150 hover:text-foreground disabled:text-muted-foreground/50 motion-safe:active:scale-90 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              aria-label={t("thread.subagents.stopTask", { label: task.title })}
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
      queued: QueuedTaskIcon,
      waiting_input: HelpIcon,
      stopping: StoppingTaskIcon,
      cancelled: CancelledTaskIcon,
      incomplete: IncompleteTaskIcon,
      interrupted: InterruptedTaskIcon,
      error: ErrorTaskIcon,
    }[task.state];
    const tone = task.state === "waiting_input"
      ? "text-amber-600 dark:text-amber-400"
      : task.state === "error" || task.state === "incomplete"
        ? "text-destructive"
        : "text-muted-foreground";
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

export function SubagentTaskButton({
  task,
  onSelect,
}: {
  task: ObservedSubagentTask;
  onSelect?: (task: ObservedSubagentTask, trigger: HTMLButtonElement) => void;
}) {
  const context = useSubagentTasks();
  const { t } = useTranslation("common");
  const button = useRef<HTMLButtonElement | null>(null);
  const completed = task.state === "done";
  const stateTone = task.state === "waiting_input"
    ? "font-medium text-amber-700 dark:text-amber-300"
    : task.state === "error" || task.state === "incomplete" || task.state === "interrupted"
      ? "text-destructive"
      : "text-muted-foreground";
  return <button type="button" data-subagent-id={task.task_id} data-subagent-surface="activity" ref={node => {
    context?.register(`activity:${task.task_id}`, node, button.current);
    button.current = node;
  }}
    onClick={(event) => {
      if (onSelect) onSelect(task, event.currentTarget);
      else context?.open(task, event.currentTarget);
    }}
    className="grid min-h-11 min-w-0 flex-1 grid-cols-[auto_minmax(0,1fr)_auto] items-center gap-x-2.5 gap-y-0.5 rounded-lg px-2 py-2 text-left text-[13px] leading-5 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring sm:min-h-9 sm:grid-cols-[auto_minmax(0,1fr)_auto_auto] sm:py-1.5">
    <span className="col-start-1 row-start-1 self-center"><TaskStateIcon task={task} /></span>
    <span className="col-start-2 row-start-1 flex min-w-0 items-center sm:-me-2">
      <span className="min-w-0 line-clamp-2 break-words font-medium sm:line-clamp-none sm:truncate">{task.title}</span>
      <HoverChevron />
    </span>
    <span className={completed ? "sr-only" : `col-start-2 row-start-2 text-xs leading-4 ${stateTone} sm:col-start-3 sm:row-start-1`}>{t(`thread.subagents.states.${task.state}`)}</span>
    <span className={`col-start-3 sm:col-start-4 text-right text-xs tabular-nums text-muted-foreground sm:row-start-1 sm:min-w-[5ch] ${completed ? "row-start-1" : "row-start-2"}`}><TaskElapsed task={task} /></span>
  </button>;
}
