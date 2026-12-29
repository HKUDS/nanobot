import { memo, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Check, X } from "@/icons";
import { Scrollbar } from "@/components/ui/scrollbar";

import { MarkdownText } from "@/components/MarkdownText";
import { needsReview, StopTask, SubagentTaskButton, useSubagentTasks } from "@/components/thread/SubagentTasks";
import { watchComposerSize } from "./useComposerSizing";
import { cn } from "@/lib/utils";
import { HoverHint } from "@/components/ui/hover-hint";
import { AnimatedPresencePanel } from "@/components/ui/motion-primitives";
import { useToast } from "@/components/ui/toast";
import { isActiveSubagentTask, type ObservedSubagentTask } from "@/lib/subagent-tasks";
import { useSubagentActivity } from "@/components/thread/useSubagentActivity";

function releaseEasing(from: number, to: number, maxHeight: number, velocity: number) {
  const controlHeight = Math.max(0, Math.min(maxHeight, from + velocity * 200 / 3));
  return `cubic-bezier(${1 / 3}, ${(controlHeight - from) / (to - from)}, ${2 / 3}, 1)`;
}

export const SubagentTaskDock = memo(function SubagentTaskDock({ inputKey = null }: { inputKey?: string | null }) {
  const context = useSubagentTasks();
  if (!context?.available || !context.tasks.length) return null;
  return <TaskDock key={context.sessionKey} inputKey={inputKey} />;
});

function TaskDock({ inputKey }: { inputKey: string | null }) {
  const { t } = useTranslation("common");
  const showToast = useToast();
  const { tasks: allTasks, detailOpen } = useSubagentTasks()!;
  const active = useMemo(() => allTasks.filter(isActiveSubagentTask), [allTasks]);
  const previousActive = useRef(new Set<string>());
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
  const [treeMounted, setTreeMounted] = useState(false);
  const [listMaxHeight, setListMaxHeight] = useState(400);
  const [expandedHeight, setExpandedHeight] = useState(0);
  const [motion, setMotion] = useState<"idle" | "toggle" | { target: number; easing: string }>("idle");
  const [dragHeight, setDragHeight] = useState<number | null>(null);
  const dragging = dragHeight !== null;
  const animating = motion !== "idle";
  const { open, setOpen, dismiss, tasks } = useSubagentActivity(allTasks, inputKey);
  const visible = tasks.length > 0;
  const running = active.length;
  const target = open ? expandedHeight : 0;
  const composerInput = () => root.current?.closest(".thread-composer-stack")?.querySelector("textarea");
  const changeOpen = (next: boolean, returnFocus = false) => {
    if (next === open) return;
    setMotion("toggle");
    if (next) setTreeMounted(true);
    setOpen(next);
    if (!next && returnFocus) (trigger.current ?? composerInput())?.focus({ preventScroll: true });
  };
  const handleDismiss = () => {
    const returnFocus = !!root.current?.contains(document.activeElement);
    const input = returnFocus ? composerInput() : null;
    setTreeMounted(false);
    setMotion("idle");
    dismiss();
    input?.focus({ preventScroll: true });
  };
  const finishGesture = (event?: React.PointerEvent<HTMLButtonElement>) => {
    const start = gesture.current;
    if (!start || (event && start.pointerId !== event.pointerId)) return;
    gesture.current = null;
    setDragHeight(null);
    if (event?.type !== "pointerup") {
      suppressClick.current = true;
      if (trigger.current?.hasPointerCapture(start.pointerId)) trigger.current.releasePointerCapture(start.pointerId);
      if (start.lastHeight !== target) setMotion("toggle");
      return changeOpen(start.wasOpen, false);
    }
    const dy = event.clientY - start.y;
    suppressClick.current ||= Math.hypot(event.clientX - start.x, dy) > 6;
    event.currentTarget.releasePointerCapture(event.pointerId);
    const next = start.dragged && Math.abs(dy) >= 24 ? dy < 0 : start.wasOpen;
    changeOpen(next, start.dragged && !next);
    const end = next ? expandedHeight : 0;
    if (start.dragged && end !== start.lastHeight) {
      const freshness = Math.max(0, 1 - (event.timeStamp - start.lastTime) / 80);
      setMotion({ target: end, easing: releaseEasing(start.lastHeight, end, expandedHeight, start.velocity * freshness) });
    }
  };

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
      const paneTop = pane?.getBoundingClientRect().top ?? 0;
      const inset = Number.parseFloat(getComputedStyle(activePane ?? anchor).getPropertyValue("--pane-topbar-inset"));
      let topBoundary = Math.max(viewport?.offsetTop ?? 0, paneTop + (Number.isFinite(inset) ? Math.max(0, inset) : 0));
      for (const bar of [activePane?.querySelector(".thread-header-container") ?? headerEl,
        doc.querySelector("[data-workspace-topbar]") ?? topbarEl]) {
        const rect = bar?.getBoundingClientRect();
        if (rect && rect.height > 0 && rect.bottom < anchorBottom) topBoundary = Math.max(topBoundary, rect.bottom);
      }
      const height = Math.min(448, Math.max(0, anchorBottom - topBoundary - 12));
      setListMaxHeight(Math.max(0, height - (trigger.current?.offsetHeight || 44) - 2));
    };
    const stop = watchComposerSize(measure, composer, pane, headerEl, topbarEl);
    viewport?.addEventListener("resize", measure);
    viewport?.addEventListener("scroll", measure);
    const node = content.current!;
    const size = () => setExpandedHeight(node.getBoundingClientRect().height);
    size();
    const observer = new ResizeObserver(size);
    observer.observe(node);
    return () => {
      stop();
      observer.disconnect();
      viewport?.removeEventListener("resize", measure);
      viewport?.removeEventListener("scroll", measure);
    };
  }, [treeMounted]);

  useEffect(() => {
    if (dragHeight !== null || (open && !expandedHeight) || (!animating && (open || !treeMounted))) return;
    let cancelled = false;
    const finish = () => {
      if (cancelled) return;
      setMotion("idle");
      if (!open) setTreeMounted(false);
    };
    const animations = surface.current?.getAnimations?.() ?? [];
    if (animations.length) void Promise.allSettled(animations.map(animation => animation.finished)).then(finish);
    else finish();
    return () => { cancelled = true; };
  }, [animating, open, expandedHeight, dragHeight, treeMounted]);

  useEffect(() => {
    if ((!open && !dragging) || detailOpen) return;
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
      if (gesture.current) finishGesture();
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
    const previous = previousActive.current;
    previousActive.current = new Set(active.map(task => task.task_id));
    if (open || detailOpen) return;
    for (const task of allTasks) {
      if (!previous.has(task.task_id) || !needsReview(task)) continue;
      showToast?.({
        tone: "error", dedupeKey: `subagent-attention:${task.task_id}`,
        message: task.title, detail: t(`thread.subagents.states.${task.state}`),
      });
    }
  }, [active, allTasks, detailOpen, open, showToast, t]);

  if (!visible) return null;

  const completed = tasks.filter(task => task.state === "done").length;
  const attention = tasks.filter(needsReview).length;
  const progress = t("thread.subagents.progress", { completed, total: tasks.length });
  const summary = running ? t("thread.subagents.running", { count: running })
    : completed === tasks.length ? t("thread.subagents.completed", { count: completed })
      : t("thread.subagents.finished", { count: tasks.length });
  const title = t("thread.subagents.workTitle");
  const dismissLabel = t("thread.subagents.dismissDock", { defaultValue: "Dismiss subtasks" });
  const needsReviewLabel = attention ? t("thread.subagents.needsReview", { count: attention }) : "";
  const collapsedLabel = needsReviewLabel ? `${title}: ${summary}, ${needsReviewLabel}` : `${title}: ${summary}`;

  const reveal = dragging ? Math.min(dragHeight, expandedHeight) : target;
  const drawer = (
    <div ref={surface} className="subagent-task-dock-surface pointer-events-auto relative -top-px overflow-hidden rounded-t-2xl border border-b-0 transition-transform duration-200 ease-out motion-reduce:transition-none"
      style={{ transform: `translateY(${-reveal}px)`, transitionProperty: !dragging && animating ? undefined : "none",
        transitionTimingFunction: typeof motion === "object" && motion.target === target ? motion.easing : undefined }}
      onTransitionEnd={event => {
        if (event.target === event.currentTarget && event.propertyName === "transform") setMotion("idle");
      }}>
      <div className="relative flex items-center">
        <HoverHint enabled={!open && !dragging} content={collapsedLabel}>
          <button ref={trigger} type="button" data-testid="subagent-task-dock-trigger"
            aria-expanded={open} aria-controls={panelId}
            onPointerDown={event => {
              if (event.button !== 0 || !event.isPrimary || gesture.current) return;
              event.currentTarget.setPointerCapture(event.pointerId);
              const height = root.current!.getBoundingClientRect().bottom - event.currentTarget.getBoundingClientRect().bottom;
              gesture.current = { pointerId: event.pointerId, x: event.clientX, y: event.clientY, height, wasOpen: open, dragged: false,
                lastHeight: height, lastTime: event.timeStamp, velocity: 0 };
              if (animating) setMotion("toggle");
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
            onPointerUp={finishGesture} onPointerCancel={finishGesture} onLostPointerCapture={finishGesture}
            onClick={event => {
              if (suppressClick.current && event.detail !== 0) { suppressClick.current = false; return; }
              changeOpen(!open, open);
            }}
            className={cn(
              "group relative flex h-6 min-w-0 flex-1 touch-none select-none items-center justify-center text-muted-foreground outline-none transition-colors before:absolute before:inset-x-0 before:-top-2.5 before:bottom-0 hover:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring active:cursor-grabbing motion-reduce:transition-none sm:h-7 sm:cursor-grab sm:before:hidden",
              running === 0 && "px-7",
            )}>
            {!open ? (
              <span aria-hidden data-testid={attention ? "subagent-dock-attention" : running ? "subagent-dock-live" : "subagent-dock-completed"}
                className={cn("inline-flex min-w-0 max-w-full items-center gap-1.5 px-3 text-[11px] font-medium leading-4",
                  attention ? "text-destructive" : "text-muted-foreground group-hover:text-foreground")}>
                {attention || running ? (
                  <span className={cn("h-1.5 w-1.5 shrink-0 rounded-full", attention
                    ? "bg-destructive" : "animate-pulse bg-[var(--usage-series-first)] motion-reduce:animate-none")} />
                ) : (
                  <Check className="h-3 w-3 shrink-0 text-diff-added-foreground" aria-hidden />
                )}
                <span className={attention ? "truncate" : "truncate tabular-nums"}>{attention ? needsReviewLabel : summary}</span>
              </span>
            ) : (
              <span aria-hidden className="h-1 w-8 rounded-full bg-current opacity-30 transition-opacity group-hover:opacity-60 motion-reduce:transition-none" />
            )}
            <span className="sr-only">{collapsedLabel}</span>
          </button>
        </HoverHint>
        {running === 0 && (
          <HoverHint content={dismissLabel}>
            <button
              type="button"
              data-testid="subagent-dock-dismiss"
              aria-label={dismissLabel}
              onClick={handleDismiss}
              className="touch-target absolute end-1 top-1/2 z-10 inline-flex h-5 w-5 -translate-y-1/2 items-center justify-center rounded-full text-muted-foreground/70 transition-colors hover:bg-foreground/[0.08] hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            >
              <X className="h-3 w-3" aria-hidden />
            </button>
          </HoverHint>
        )}
      </div>
      <div id={panelId} role="region" aria-label={title} aria-describedby={progressId}
        hidden={!treeMounted} aria-hidden={open ? undefined : true} {...(!open ? { inert: "" } : {})}
        className="overflow-hidden">
        <p id={progressId} className="sr-only">{progress}</p>
        <div ref={content}>{treeMounted ? <TaskTree tasks={tasks} maxHeight={listMaxHeight} /> : null}</div>
      </div>
    </div>
  );
  return <div ref={root} data-testid="subagent-task-dock" className="subagent-task-dock relative z-30 mx-auto h-6 sm:h-7"
    onPointerDownCapture={event => { ownedPointerDown.current = event.nativeEvent; }}>
    <div className="subagent-task-dock-viewport">{drawer}</div>
  </div>;
}

function TaskTree({ tasks, maxHeight }: { tasks: readonly ObservedSubagentTask[]; maxHeight: number }) {
  const context = useSubagentTasks()!;
  return <div data-testid="subagent-task-tree" style={{ maxHeight }} className="min-h-0 overflow-y-auto overscroll-contain p-1.5 pt-0">
    <Scrollbar compact />
    <ol className="space-y-0.5">
      {tasks.map(task => <li key={task.task_id} data-task-state={task.state}
        onClick={event => {
          const target = event.target;
          if (event.defaultPrevented || !(target instanceof Element) || !event.currentTarget.contains(target)
            || target.closest("button, a[href], input, textarea, select, summary, [role=button], [role=link], [contenteditable=true], [data-scrollbar]")) return;
          const selection = window.getSelection();
          if (selection && !selection.isCollapsed && selection.containsNode(event.currentTarget, true)) return;
          context.open(task, event.currentTarget.querySelector<HTMLButtonElement>("[data-subagent-id]")!);
        }}
        className="subagent-task-row cursor-pointer">
        <div className="flex min-w-0 items-center gap-0.5">
          <SubagentTaskButton task={task} />
          <StopTask task={task} context={context} />
        </div>
        <AnimatedPresencePanel open={Boolean(task.error || (task.state === "done" && task.result))}>
          {task.error ? <p className="ms-[38px] line-clamp-2 break-words pb-2 pe-3 text-xs leading-5 text-destructive">{task.error}</p>
            : task.state === "done" && task.result ? <div className="ms-[38px] min-w-0 pb-2 pe-2">
              <div data-testid="subagent-task-result-preview" className="max-h-24 overflow-y-auto pe-3.5">
                <Scrollbar compact />
                <MarkdownText className="text-muted-foreground [--text-reading-size:0.75rem]">{task.result}</MarkdownText>
              </div>
            </div> : null}
        </AnimatedPresencePanel>
      </li>)}
    </ol>
  </div>;
}
