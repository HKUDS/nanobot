import { memo, useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Scrollbar } from "@/components/ui/scrollbar";

import { MarkdownText } from "@/components/MarkdownText";
import { Check, Eye, HelpIcon, PromptNavigationIcon, StopIcon } from "@/icons";
import { SubagentTaskButton, useSubagentTasks } from "@/components/thread/SubagentTasks";
import { Button } from "@/components/ui/button";
import { HoverHint } from "@/components/ui/hover-hint";
import { LoadingRing } from "@/components/ui/loading-ring";
import { AnimatedPresencePanel, BlurMorph } from "@/components/ui/motion-primitives";
import { useToast } from "@/components/ui/toast";
import { isActiveSubagentTask, isWaitingSubagentTask, type ObservedSubagentTask } from "@/lib/subagent-tasks";
import { useSubagentActivity } from "@/components/thread/useSubagentActivity";

function needsReview(task: ObservedSubagentTask) {
  return task.state === "error" || task.state === "incomplete" || task.state === "interrupted";
}

function releaseEasing(from: number, to: number, maxHeight: number, velocity: number) {
  const controlHeight = Math.max(0, Math.min(maxHeight, from + velocity * 200 / 3));
  return `cubic-bezier(${1 / 3}, ${(controlHeight - from) / (to - from)}, ${2 / 3}, 1)`;
}

export const SubagentTaskDock = memo(function SubagentTaskDock({
  inputKey = null,
  onJumpToTurn,
}: {
  inputKey?: string | null;
  onJumpToTurn?: (turnId: string) => void;
}) {
  const context = useSubagentTasks();
  if (!context?.available || !context.tasks.length) return null;
  return <TaskDock key={context.sessionKey} allTasks={context.tasks} inputKey={inputKey} onJumpToTurn={onJumpToTurn} />;
});

function TaskDock({
  allTasks,
  inputKey,
  onJumpToTurn,
}: {
  allTasks: readonly ObservedSubagentTask[];
  inputKey: string | null;
  onJumpToTurn?: (turnId: string) => void;
}) {
  const { t } = useTranslation("common");
  const showToast = useToast();
  const context = useSubagentTasks()!;
  const prevTaskStatesRef = useRef<Map<string, ObservedSubagentTask["state"]> | null>(null);
  const panelId = useId();
  const progressId = useId();
  const root = useRef<HTMLDivElement>(null);
  const ownedPointerDown = useRef<PointerEvent | null>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const surface = useRef<HTMLDivElement>(null);
  const content = useRef<HTMLDivElement>(null);
  const gesture = useRef<{
    pointerId: number; x: number; y: number; height: number; wasOpen: boolean; dragged: boolean;
    lastHeight: number; lastTime: number; velocity: number;
  } | null>(null);
  const suppressClick = useRef(false);
  const [focused, setFocused] = useState(false);
  const [hovered, setHovered] = useState(false);
  const [treeMounted, setTreeMounted] = useState(false);
  const [listMaxHeight, setListMaxHeight] = useState(400);
  const [expandedHeight, setExpandedHeight] = useState(0);
  const [release, setRelease] = useState<{ target: number; easing: string } | null>(null);
  const [dragHeight, setDragHeight] = useState<number | null>(null);
  const [animating, setAnimating] = useState(false);
  const { open, setOpen, tasks } = useSubagentActivity(allTasks, inputKey, context.detailOpen || focused || hovered || dragHeight !== null);
  const coveredByDecisionCard = context.decisionCardOpen && !open && dragHeight === null && tasks.every(isWaitingSubagentTask);
  const visible = tasks.length > 0 && !coveredByDecisionCard;
  const running = allTasks.filter(isActiveSubagentTask).length;
  const waiting = allTasks.filter(isWaitingSubagentTask).length;
  const composerInput = () => root.current?.closest(".thread-composer-stack")?.querySelector("textarea");
  const changeOpen = (next: boolean, returnFocus = false, preserveFeedback = false) => {
    if (next === open) return;
    setRelease(null);
    setAnimating(true);
    if (next) setTreeMounted(true);
    setOpen(next, { preserveFeedback });
    if (!next && returnFocus) (running ? trigger.current : composerInput())?.focus({ preventScroll: true });
  };
  const finishExit = useCallback(() => setTreeMounted(false), []);
  const cancelGesture = () => {
    const start = gesture.current;
    if (!start) return;
    gesture.current = null;
    suppressClick.current = true;
    if (trigger.current?.hasPointerCapture(start.pointerId)) trigger.current.releasePointerCapture(start.pointerId);
    if (start.wasOpen === open && start.lastHeight !== (open ? expandedHeight : 0)) setAnimating(true);
    setDragHeight(null);
    changeOpen(start.wasOpen, false, true);
  };

  useEffect(() => {
    if (visible) return;
    setFocused(false);
    setHovered(false);
  }, [visible]);

  useLayoutEffect(() => {
    const node = trigger.current;
    if (!node) return;
    const preventNativeDrag = (event: TouchEvent) => {
      if (gesture.current && suppressClick.current) event.preventDefault();
    };
    // React's passive touchmove listener cannot cancel native scrolling once the drag starts.
    node.addEventListener("touchmove", preventNativeDrag, { passive: false });
    return () => node.removeEventListener("touchmove", preventNativeDrag);
  }, [visible]);

  useLayoutEffect(() => {
    if (!treeMounted || !root.current) return;
    const anchor = root.current;
    const doc = anchor.ownerDocument;
    const composer = anchor.closest<HTMLElement>(".thread-composer-stack");
    const pane = anchor.closest<HTMLElement>(".thread-conversation");
    const activePane = pane ?? doc.querySelector<HTMLElement>(".thread-conversation[data-active-thread]");
    const headerEl = activePane?.querySelector<HTMLElement>(".thread-header-container") ?? null;
    const topbarEl = doc.querySelector<HTMLElement>("[data-workspace-topbar]");
    const viewport = window.visualViewport;
    const measure = () => {
      const anchorBottom = anchor.getBoundingClientRect().bottom;
      const viewportTop = viewport?.offsetTop ?? 0;
      const paneTop = pane?.getBoundingClientRect().top ?? 0;
      let topBoundary = Math.max(viewportTop, paneTop);
      const currentHeader = activePane?.querySelector<HTMLElement>(".thread-header-container") ?? headerEl;
      if (currentHeader) {
        const rect = currentHeader.getBoundingClientRect();
        if (rect.height > 0 && rect.bottom < anchorBottom && rect.bottom > topBoundary) {
          topBoundary = rect.bottom;
        }
      }
      const currentTopbar = doc.querySelector<HTMLElement>("[data-workspace-topbar]") ?? topbarEl;
      if (currentTopbar) {
        const rect = currentTopbar.getBoundingClientRect();
        if (rect.height > 0 && rect.bottom < anchorBottom && rect.bottom > topBoundary) {
          topBoundary = rect.bottom;
        }
      }
      const topbarInsetRaw = getComputedStyle(activePane ?? anchor).getPropertyValue("--pane-topbar-inset").trim();
      const topbarInsetPx = Number.parseFloat(topbarInsetRaw);
      if (Number.isFinite(topbarInsetPx) && topbarInsetPx > 0) {
        topBoundary = Math.max(topBoundary, paneTop + topbarInsetPx);
      }
      const height = Math.min(448, Math.max(0, anchorBottom - topBoundary - 12));
      setListMaxHeight(Math.max(0, height - (trigger.current?.offsetHeight || 44) - 2));
    };
    measure();
    const observer = typeof ResizeObserver !== "undefined" ? new ResizeObserver(measure) : null;
    if (composer) observer?.observe(composer);
    if (pane) observer?.observe(pane);
    if (headerEl) observer?.observe(headerEl);
    if (topbarEl) observer?.observe(topbarEl);
    viewport?.addEventListener("resize", measure);
    viewport?.addEventListener("scroll", measure);
    window.addEventListener("resize", measure);
    return () => {
      observer?.disconnect();
      viewport?.removeEventListener("resize", measure);
      viewport?.removeEventListener("scroll", measure);
      window.removeEventListener("resize", measure);
    };
  }, [treeMounted]);

  useLayoutEffect(() => {
    if (!treeMounted || !content.current) return;
    const node = content.current;
    const measure = () => setExpandedHeight(node.getBoundingClientRect().height);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(node);
    return () => observer.disconnect();
  }, [treeMounted]);

  useEffect(() => {
    if (!animating || dragHeight !== null) return;
    if (open && expandedHeight === 0) return;
    const animations = surface.current?.getAnimations?.() ?? [];
    if (!animations.length) {
      setAnimating(false);
      return;
    }
    let cancelled = false;
    void Promise.allSettled(animations.map(animation => animation.finished)).then(() => {
      if (!cancelled) setAnimating(false);
    });
    return () => { cancelled = true; };
  }, [animating, open, expandedHeight, dragHeight]);

  useEffect(() => {
    if (open || dragHeight !== null || !treeMounted) return;
    const animations = surface.current?.getAnimations?.() ?? [];
    if (!animations.length) { finishExit(); return; }
    let cancelled = false;
    void Promise.allSettled(animations.map(animation => animation.finished)).then(() => {
      if (!cancelled) finishExit();
    });
    return () => { cancelled = true; };
  }, [open, dragHeight, treeMounted, finishExit]);

  useEffect(() => {
    if ((!open && dragHeight === null) || context.detailOpen) return;
    const outside = (event: PointerEvent) => {
      const target = event.target;
      if (gesture.current || ownedPointerDown.current === event || !(target instanceof Element) || root.current?.closest(".thread-composer-stack")?.contains(target)) return;
      const focusable = target.closest("button, a[href], input, textarea, select, [tabindex], [contenteditable=true]");
      const returnFocus = !running && !focusable;
      if (returnFocus) event.preventDefault();
      changeOpen(false, returnFocus);
    };
    const escape = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.isComposing || event.defaultPrevented) return;
      event.preventDefault();
      if (gesture.current) cancelGesture();
      else changeOpen(false, !!root.current?.contains(document.activeElement) || (!running && document.activeElement === document.body));
    };
    document.addEventListener("pointerdown", outside);
    window.addEventListener("keydown", escape);
    return () => {
      document.removeEventListener("pointerdown", outside);
      window.removeEventListener("keydown", escape);
    };
  });

  useEffect(() => {
    const previous = prevTaskStatesRef.current;
    const next = new Map(allTasks.map(task => [task.task_id, task.state]));
    prevTaskStatesRef.current = next;
    if (!previous || open || context.detailOpen) return;
    for (const task of allTasks) {
      const prevState = previous.get(task.task_id);
      const wasActive = prevState === "queued" || prevState === "running" || prevState === "stopping";
      if (wasActive && needsReview(task)) {
        showToast?.({
          tone: "error",
          dedupeKey: `subagent-attention:${task.task_id}`,
          message: task.title,
          detail: t(`thread.subagents.states.${task.state}`),
        });
      }
    }
  }, [allTasks, context.detailOpen, open, showToast, t]);

  const completed = tasks.filter(task => task.state === "done").length;
  const attention = tasks.filter(needsReview).length;
  const progress = t("thread.subagents.progress", { completed, total: tasks.length });
  const summary = running ? t("thread.subagents.running", { count: running })
    : waiting ? t("thread.subagents.needsDecision", { count: waiting })
      : completed === tasks.length ? t("thread.subagents.completed", { count: completed })
        : t("thread.subagents.finished", { count: tasks.length });
  const title = t("thread.subagents.workTitle");
  const needsDecisionLabel = waiting ? t("thread.subagents.needsDecision", { count: waiting }) : "";
  const needsReviewLabel = attention ? t("thread.subagents.needsReview", { count: attention }) : "";
  const statusDetails = [
    running ? t("thread.subagents.running", { count: running }) : "",
    needsDecisionLabel,
    needsReviewLabel,
  ].filter(Boolean);
  const collapsedLabel = statusDetails.length
    ? `${title}: ${statusDetails.join(", ")}`
    : `${title}: ${summary}`;

  const reveal = dragHeight === null ? open ? expandedHeight : 0 : Math.min(dragHeight, expandedHeight);
  if (!visible) return null;
  const drawer = (
    <div ref={surface} className="subagent-task-dock-surface pointer-events-auto relative -top-px overflow-hidden rounded-t-2xl border border-b-0 transition-transform duration-200 ease-out motion-reduce:transition-none"
      style={{ transform: `translateY(${-reveal}px)`, transitionProperty: dragHeight === null && animating ? undefined : "none",
        transitionTimingFunction: release?.target === (open ? expandedHeight : 0) ? release.easing : undefined }}
      onTransitionEnd={event => {
        if (event.target === event.currentTarget && event.propertyName === "transform") {
          setRelease(null);
          setAnimating(false);
        }
      }}>
      <HoverHint enabled={!open && dragHeight === null} content={collapsedLabel}>
        <button ref={trigger} type="button" data-testid="subagent-task-dock-trigger"
          aria-expanded={open} aria-controls={panelId}
          onFocus={() => setFocused(true)} onBlur={() => setFocused(false)}
          onPointerEnter={event => { if (event.pointerType === "mouse") setHovered(true); }} onPointerLeave={() => setHovered(false)}
          onPointerDown={event => {
            if (event.button !== 0 || !event.isPrimary || gesture.current) return;
            event.currentTarget.setPointerCapture(event.pointerId);
            const height = root.current!.getBoundingClientRect().bottom - event.currentTarget.getBoundingClientRect().bottom;
            gesture.current = { pointerId: event.pointerId, x: event.clientX, y: event.clientY, height, wasOpen: open, dragged: false,
              lastHeight: height, lastTime: event.timeStamp, velocity: 0 };
            setRelease(null);
            suppressClick.current = false;
            setTreeMounted(true);
            setDragHeight(height);
          }}
          onPointerMove={event => {
            const start = gesture.current;
            if (!start || start.pointerId !== event.pointerId) return;
            const dy = event.clientY - start.y;
            const dx = Math.abs(event.clientX - start.x);
            suppressClick.current ||= Math.hypot(dx, dy) > 6;
            if (!start.dragged && (Math.abs(dy) <= 6 || Math.abs(dy) <= dx)) return;
            start.dragged = true;
            const height = Math.max(0, Math.min(content.current!.getBoundingClientRect().height, start.height - dy));
            const elapsed = event.timeStamp - start.lastTime;
            if (elapsed > 0) start.velocity = (height - start.lastHeight) / elapsed;
            start.lastHeight = height;
            start.lastTime = event.timeStamp;
            if (height > 0) changeOpen(true);
            setDragHeight(height);
          }}
          onPointerUp={event => {
            const start = gesture.current;
            if (!start || start.pointerId !== event.pointerId) return;
            gesture.current = null;
            const dy = event.clientY - start.y;
            const dx = Math.abs(event.clientX - start.x);
            suppressClick.current ||= Math.hypot(dx, dy) > 6;
            event.currentTarget.releasePointerCapture(event.pointerId);
            setDragHeight(null);
            const next = start.dragged && Math.abs(dy) >= 24 ? dy < 0 : start.wasOpen;
            changeOpen(next, start.dragged && !next, !start.wasOpen && !next);
            const target = next ? expandedHeight : 0;
            if (start.dragged && target !== start.lastHeight) {
              const freshness = Math.max(0, 1 - (event.timeStamp - start.lastTime) / 80);
              setAnimating(true);
              setRelease({ target, easing: releaseEasing(start.lastHeight, target, expandedHeight, start.velocity * freshness) });
            }
          }}
          onPointerCancel={event => { if (gesture.current?.pointerId === event.pointerId) cancelGesture(); }}
          onLostPointerCapture={event => { if (gesture.current?.pointerId === event.pointerId) cancelGesture(); }}
          onClick={event => {
            if (suppressClick.current && event.detail !== 0) { suppressClick.current = false; return; }
            changeOpen(!open, open);
          }}
          className="group relative flex h-6 w-full touch-none select-none items-center justify-center text-muted-foreground outline-none transition-colors before:absolute before:inset-x-0 before:-top-2.5 before:bottom-0 hover:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring active:cursor-grabbing motion-reduce:transition-none sm:h-7 sm:cursor-grab sm:before:hidden">
          {!open && waiting > 0 && !context.decisionCardOpen ? (
            <span
              aria-hidden
              data-testid="subagent-dock-waiting"
              className="inline-flex min-w-0 max-w-full items-center gap-1.5 px-3 text-[11px] font-medium leading-4 text-amber-700 dark:text-amber-300"
            >
              <HelpIcon className="h-3 w-3 shrink-0 text-amber-600 dark:text-amber-400" />
              <span className="truncate tabular-nums">{needsDecisionLabel}</span>
            </span>
          ) : !open && attention > 0 ? (
            <span
              aria-hidden
              data-testid="subagent-dock-attention"
              className="inline-flex min-w-0 max-w-full items-center gap-1.5 px-3 text-[11px] font-medium leading-4 text-destructive"
            >
              <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-destructive" />
              <span className="truncate">{needsReviewLabel}</span>
            </span>
          ) : !open && running > 0 ? (
            <span
              aria-hidden
              data-testid="subagent-dock-live"
              className="inline-flex min-w-0 max-w-full items-center gap-1.5 px-3 text-[11px] font-medium leading-4 text-muted-foreground group-hover:text-foreground"
            >
              <span className="h-1.5 w-1.5 shrink-0 animate-pulse rounded-full bg-[var(--usage-series-first)] motion-reduce:animate-none" />
              <span className="truncate tabular-nums">{t("thread.subagents.running", { count: running })}</span>
            </span>
          ) : !open && completed > 0 && tasks.some(task => task.delivery_mode === "inline_turn" && task.state === "done" && Boolean(task.origin_turn_id)) ? (
            <span
              aria-hidden
              data-testid="subagent-dock-completed"
              className="inline-flex min-w-0 max-w-full items-center gap-1.5 px-3 text-[11px] font-medium leading-4 text-muted-foreground group-hover:text-foreground"
            >
              <Check className="h-3 w-3 shrink-0" />
              <span className="truncate tabular-nums">{t("thread.subagents.completed", { count: completed })}</span>
            </span>
          ) : (
            <span aria-hidden className="h-1 w-8 rounded-full bg-current opacity-30 transition-opacity group-hover:opacity-60 motion-reduce:transition-none" />
          )}
          <span className="sr-only">{collapsedLabel}</span>
        </button>
      </HoverHint>
      <div id={panelId} role="region" aria-label={title} aria-describedby={progressId}
        hidden={!treeMounted} aria-hidden={open ? undefined : true} {...(!open ? { inert: "" } : {})}
        className="overflow-hidden">
        <p id={progressId} className="sr-only">{progress}</p>
        <div ref={content}>
          {treeMounted ? (
            <TaskTree
              tasks={tasks}
              maxHeight={listMaxHeight}
              onCloseDock={() => changeOpen(false)}
              onJumpToTurn={onJumpToTurn}
            />
          ) : null}
        </div>
      </div>
    </div>
  );
  return <div ref={root} data-testid="subagent-task-dock" className="subagent-task-dock relative z-30 mx-auto h-6 sm:h-7"
    onPointerDownCapture={event => { ownedPointerDown.current = event.nativeEvent; }}>
    <div className="subagent-task-dock-viewport">{drawer}</div>
  </div>;
}

function TaskTree({
  tasks,
  maxHeight,
  onCloseDock,
  onJumpToTurn,
}: {
  tasks: readonly ObservedSubagentTask[];
  maxHeight: number;
  onCloseDock: () => void;
  onJumpToTurn?: (turnId: string) => void;
}) {
  const { t } = useTranslation("common");
  const context = useSubagentTasks()!;
  const activateTask = (task: ObservedSubagentTask, triggerEl: HTMLButtonElement | null) => {
    if (isWaitingSubagentTask(task)) {
      context.focusDecision(task.task_id);
      onCloseDock();
      return;
    }
    if (task.delivery_mode === "inline_turn" && task.origin_turn_id && onJumpToTurn) {
      onJumpToTurn(task.origin_turn_id);
      onCloseDock();
      return;
    }
    context.open(task, triggerEl);
  };
  return <div data-testid="subagent-task-tree" style={{ maxHeight }} className="min-h-0 overflow-y-auto overscroll-contain p-1.5 pt-0">
    <Scrollbar compact />
    <ol className="space-y-0.5">
      {tasks.map(task => {
        const waitingTask = isWaitingSubagentTask(task);
        const inlineTurnJumpable = Boolean(
          task.delivery_mode === "inline_turn" && task.origin_turn_id && onJumpToTurn,
        );
        const stoppable = !task.promoted && (task.state === "queued" || task.state === "running" || task.state === "waiting_input");
        return <li key={task.task_id} data-task-state={task.state}
          onClick={event => {
            const target = event.target;
            if (event.defaultPrevented || !(target instanceof Element) || !event.currentTarget.contains(target)
              || target.closest("button, a[href], input, textarea, select, summary, [role=button], [role=link], [contenteditable=true], [data-scrollbar]")) return;
            const selection = window.getSelection();
            if (selection && !selection.isCollapsed && selection.containsNode(event.currentTarget, true)) return;
            activateTask(task, event.currentTarget.querySelector<HTMLButtonElement>("[data-subagent-id]"));
          }}
          className="subagent-task-row cursor-pointer">
          <div className="flex min-w-0 items-center gap-0.5">
            <SubagentTaskButton task={task} onSelect={activateTask} />
            {waitingTask && inlineTurnJumpable ? (
              <HoverHint content={t("thread.subagents.inline.jumpToQuestion")}>
                <Button
                  type="button"
                  variant="ghost"
                  size="icon"
                  data-testid="subagent-task-jump-question"
                  className="h-11 w-11 shrink-0 rounded-lg text-muted-foreground hover:bg-transparent hover:text-foreground focus-visible:ring-inset focus-visible:ring-offset-0 motion-reduce:transition-none sm:h-9 sm:w-9"
                  aria-label={`${t("thread.subagents.inline.jumpToQuestion")}: ${task.title}`}
                  onClick={() => {
                    onJumpToTurn!(task.origin_turn_id!);
                    onCloseDock();
                  }}
                >
                  <PromptNavigationIcon className="h-3.5 w-3.5" aria-hidden />
                </Button>
              </HoverHint>
            ) : null}
            {waitingTask || inlineTurnJumpable ? (
              <HoverHint content={t(waitingTask ? "thread.subagents.decision.inspect" : "thread.subagents.inline.viewSteps")}>
                <Button
                  type="button"
                  variant="ghost"
                  size="icon"
                  data-testid={waitingTask ? "subagent-task-inspect" : "subagent-task-view-steps"}
                  className="h-11 w-11 shrink-0 rounded-lg text-muted-foreground hover:bg-transparent hover:text-foreground focus-visible:ring-inset focus-visible:ring-offset-0 motion-reduce:transition-none sm:h-9 sm:w-9"
                  aria-label={`${t(waitingTask ? "thread.subagents.decision.inspect" : "thread.subagents.inline.viewSteps")}: ${task.title}`}
                  onClick={(event) => context.open(task, event.currentTarget)}
                >
                  <Eye className="h-3.5 w-3.5" aria-hidden />
                </Button>
              </HoverHint>
            ) : null}
            {stoppable ? <HoverHint content={t("thread.subagents.stopTask", { label: task.title })}>
              <Button type="button" variant="ghost" size="icon"
                className="h-11 w-11 shrink-0 rounded-lg text-muted-foreground hover:bg-transparent enabled:hover:text-destructive focus-visible:ring-inset focus-visible:ring-offset-0 motion-reduce:transition-none sm:h-9 sm:w-9"
                aria-label={t("thread.subagents.stopTask", { label: task.title })} aria-busy={context.stoppingId === task.task_id}
                disabled={context.stoppingId !== null} onClick={() => void context.stop(task)}>
                <BlurMorph contentKey={context.stoppingId === task.task_id ? "stopping" : "stop"} variant="icon">
                  {context.stoppingId === task.task_id ? <LoadingRing className="h-3.5 w-3.5" /> : <StopIcon className="h-3.5 w-3.5" fill="currentColor" aria-hidden />}
                </BlurMorph>
              </Button>
            </HoverHint> : null}
          </div>
          <AnimatedPresencePanel open={Boolean(task.error || (task.state === "done" && task.result) || waitingTask)}>
            {task.error ? <p className="ms-[38px] line-clamp-2 break-words pb-2 pe-3 text-xs leading-5 text-destructive">{task.error}</p>
              : waitingTask ? <p className="ms-[38px] line-clamp-2 break-words pb-2 pe-3 text-xs leading-5 text-muted-foreground">{task.pending_question.question}</p>
                : task.state === "done" && task.result ? <div className="ms-[38px] min-w-0 pb-2 pe-2">
                  <div data-testid="subagent-task-result-preview" className="max-h-24 overflow-y-auto pe-3.5">
                    <Scrollbar compact />
                    <MarkdownText className="text-muted-foreground [--text-reading-size:0.75rem]">{task.result}</MarkdownText>
                  </div>
                </div> : null}
          </AnimatedPresencePanel>
        </li>;
      })}
    </ol>
  </div>;
}
