import { memo, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Scrollbar } from "@/components/ui/scrollbar";
import { MarkdownText } from "@/components/MarkdownText";
import { needsReview, StopTask, SubagentTaskButton, useSubagentTasks } from "@/components/thread/SubagentTasks";
import { watchComposerSize } from "./useComposerSizing";
import { cn } from "@/lib/utils";
import { HoverHint } from "@/components/ui/hover-hint";
import { AnimatedPresencePanel } from "@/components/ui/motion-primitives";
import { useToast } from "@/components/ui/toast";
import { isActiveSubagentTask, type ObservedSubagentTask } from "@/lib/subagent-tasks";
const SUBAGENT_COMPLETION_FEEDBACK_MS = 4000;
const hasAttention = (ids: string[], byId: Map<string, ObservedSubagentTask>) => ids.some(id => { const task = byId.get(id); return task ? needsReview(task) : false; });
const releaseEasing = (from: number, to: number, maxHeight: number, velocity: number) =>
  `cubic-bezier(${1 / 3}, ${(Math.max(0, Math.min(maxHeight, from + velocity * 200 / 3)) - from) / (to - from)}, ${2 / 3}, 1)`;
export const SubagentTaskDock = memo(function SubagentTaskDock({ inputKey = null }: { inputKey?: string | null }) {
  const context = useSubagentTasks();
  return context?.available && context.tasks.length ? <TaskDock key={context.sessionKey} inputKey={inputKey} /> : null;
});
function TaskDock({ inputKey }: { inputKey: string | null }) {
  const { t } = useTranslation("common");
  const showToast = useToast(), { tasks: allTasks, detailOpen } = useSubagentTasks()!;
  const active = useMemo(() => allTasks.filter(isActiveSubagentTask), [allTasks]);
  const previousActive = useRef(new Set<string>()), panelId = useId(), progressId = useId();
  const root = useRef<HTMLDivElement>(null), ownedPointerDown = useRef<PointerEvent | null>(null);
  const trigger = useRef<HTMLButtonElement>(null), surface = useRef<HTMLDivElement>(null), content = useRef<HTMLDivElement>(null);
  const gesture = useRef<{
    pointerId: number; x: number; y: number; height: number; wasOpen: boolean; dragged: boolean;
    lastHeight: number; lastTime: number; velocity: number;
  } | null>(null);
  const suppressClick = useRef(false);
  const [focused, setFocused] = useState(false), [hovered, setHovered] = useState(false), [treeMounted, setTreeMounted] = useState(false);
  const [listMaxHeight, setListMaxHeight] = useState(400), [expandedHeight, setExpandedHeight] = useState(0);
  const [motion, setMotion] = useState<"idle" | "toggle" | { target: number; easing: string }>("idle");
  const [dragHeight, setDragHeight] = useState<number | null>(null);
  const dragging = dragHeight !== null, animating = motion !== "idle";
  // Track active and recently completed task cycle visibility
  const [activityView, setActivityView] = useState(() => ({
    observed: allTasks, inputKey, cycleIds: allTasks.filter(isActiveSubagentTask).map(task => task.task_id), retainedIds: [] as string[], open: false,
  }));
  const activeIds = active.map(task => task.task_id);
  if (activityView.observed !== allTasks || activityView.inputKey !== inputKey) {
    const startsWork = activeIds.length > 0 && !activityView.observed.some(isActiveSubagentTask);
    setActivityView({
      ...activityView, observed: allTasks, inputKey,
      cycleIds: startsWork || activityView.inputKey !== inputKey ? activeIds : [...new Set([...activityView.cycleIds, ...activeIds])],
      retainedIds: activityView.open ? [...new Set([...activityView.retainedIds, ...activeIds])] : [],
    });
  }
  const byId = new Map(allTasks.map(task => [task.task_id, task])), receiptKey = activityView.cycleIds.join("\0");
  const interacting = detailOpen || focused || hovered || dragging;
  const cycleHasAttention = hasAttention(activityView.cycleIds, byId);
  useEffect(() => {
    if (activeIds.length > 0 || cycleHasAttention || activityView.open || interacting || !receiptKey) return;
    const timer = window.setTimeout(() => setActivityView(cur => {
      const curById = new Map(cur.observed.map(task => [task.task_id, task]));
      return cur.open || cur.observed.some(isActiveSubagentTask) || hasAttention(cur.cycleIds, curById) ? cur : { ...cur, cycleIds: [] };
    }), SUBAGENT_COMPLETION_FEEDBACK_MS);
    return () => window.clearTimeout(timer);
  }, [activeIds.length, cycleHasAttention, activityView.open, interacting, receiptKey]);
  const open = activityView.open;
  const visibleIds = open ? activityView.retainedIds : activeIds.length > 0 ? activeIds : activityView.cycleIds;
  const tasks = visibleIds.map(id => byId.get(id)).filter((task): task is ObservedSubagentTask => task !== undefined);
  const visible = tasks.length > 0, running = active.length, target = open ? expandedHeight : 0;
  const composerInput = () => root.current?.closest(".thread-composer-stack")?.querySelector("textarea");
  const changeOpen = (next: boolean, returnFocus = false, preserveFeedback = false) => {
    if (next === open) return;
    setMotion("toggle");
    if (next) setTreeMounted(true);
    setActivityView(cur => {
      const curActive = cur.observed.filter(isActiveSubagentTask).map(task => task.task_id);
      return { ...cur, open: next, cycleIds: next || preserveFeedback ? cur.cycleIds : curActive, retainedIds: next ? (curActive.length ? curActive : cur.cycleIds) : [] };
    });
    if (!next && returnFocus) (running ? trigger.current : composerInput())?.focus({ preventScroll: true });
  };
  const finishGesture = (event?: React.PointerEvent<HTMLButtonElement>) => {
    const start = gesture.current;
    if (!start || (event && start.pointerId !== event.pointerId)) return;
    gesture.current = null; setDragHeight(null);
    if (event?.type !== "pointerup") {
      suppressClick.current = true;
      if (trigger.current?.hasPointerCapture(start.pointerId)) trigger.current.releasePointerCapture(start.pointerId);
      if (start.lastHeight !== target) setMotion("toggle");
      return changeOpen(start.wasOpen, false, true);
    }
    const dy = event.clientY - start.y;
    suppressClick.current ||= Math.hypot(event.clientX - start.x, dy) > 6;
    event.currentTarget.releasePointerCapture(event.pointerId);
    const next = start.dragged && Math.abs(dy) >= 24 ? dy < 0 : start.wasOpen;
    changeOpen(next, start.dragged && !next, !start.wasOpen && !next);
    const end = next ? expandedHeight : 0;
    if (start.dragged && end !== start.lastHeight) {
      const freshness = Math.max(0, 1 - (event.timeStamp - start.lastTime) / 80);
      setMotion({ target: end, easing: releaseEasing(start.lastHeight, end, expandedHeight, start.velocity * freshness) });
    }
  };
  useLayoutEffect(() => {
    const node = trigger.current;
    if (!node) return;
    // React's passive touchmove listener cannot cancel native scrolling once the drag starts.
    const preventNativeDrag = (event: TouchEvent) => { if (gesture.current && suppressClick.current) event.preventDefault(); };
    node.addEventListener("touchmove", preventNativeDrag, { passive: false });
    return () => node.removeEventListener("touchmove", preventNativeDrag);
  }, [visible]);
  useLayoutEffect(() => {
    if (!treeMounted || !root.current) return;
    const anchor = root.current, doc = anchor.ownerDocument;
    const composer = anchor.closest<HTMLElement>(".thread-composer-stack"), pane = anchor.closest<HTMLElement>(".thread-conversation");
    const activePane = pane ?? doc.querySelector<HTMLElement>(".thread-conversation[data-active-thread]");
    const headerEl = activePane?.querySelector<HTMLElement>(".thread-header-container") ?? null;
    const topbarEl = doc.querySelector<HTMLElement>("[data-workspace-topbar]"), viewport = window.visualViewport;
    const measure = () => {
      const anchorBottom = anchor.getBoundingClientRect().bottom, paneTop = pane?.getBoundingClientRect().top ?? 0;
      const inset = Number.parseFloat(getComputedStyle(activePane ?? anchor).getPropertyValue("--pane-topbar-inset"));
      let topBoundary = Math.max(viewport?.offsetTop ?? 0, paneTop + (Number.isFinite(inset) ? Math.max(0, inset) : 0));
      for (const bar of [activePane?.querySelector(".thread-header-container") ?? headerEl, doc.querySelector("[data-workspace-topbar]") ?? topbarEl]) {
        const rect = bar?.getBoundingClientRect();
        if (rect && rect.height > 0 && rect.bottom < anchorBottom) topBoundary = Math.max(topBoundary, rect.bottom);
      }
      setListMaxHeight(Math.max(0, Math.min(448, Math.max(0, anchorBottom - topBoundary - 12)) - (trigger.current?.offsetHeight || 44) - 2));
    };
    const stop = watchComposerSize(measure, composer, pane, headerEl, topbarEl);
    viewport?.addEventListener("resize", measure); viewport?.addEventListener("scroll", measure);
    const node = content.current!, size = () => setExpandedHeight(node.getBoundingClientRect().height);
    size();
    const observer = new ResizeObserver(size); observer.observe(node);
    return () => { stop(); observer.disconnect(); viewport?.removeEventListener("resize", measure); viewport?.removeEventListener("scroll", measure); };
  }, [treeMounted]);
  useEffect(() => {
    if (dragHeight !== null || (open && !expandedHeight) || (!animating && (open || !treeMounted))) return;
    let cancelled = false;
    const finish = () => { if (cancelled) return; setMotion("idle"); if (!open) setTreeMounted(false); };
    const animations = surface.current?.getAnimations?.() ?? [];
    if (animations.length) void Promise.allSettled(animations.map(a => a.finished)).then(finish); else finish();
    return () => { cancelled = true; };
  }, [animating, open, expandedHeight, dragHeight, treeMounted]);
  useEffect(() => {
    if ((!open && !dragging) || detailOpen) return;
    const outside = (event: PointerEvent) => {
      const targetNode = event.target;
      if (gesture.current || ownedPointerDown.current === event || !(targetNode instanceof Element) || root.current?.closest(".thread-composer-stack")?.contains(targetNode)) return;
      const returnFocus = !running && !targetNode.closest("button, a[href], input, textarea, select, [tabindex], [contenteditable=true]");
      if (returnFocus) event.preventDefault();
      changeOpen(false, returnFocus);
    };
    const escape = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.isComposing || event.defaultPrevented) return;
      event.preventDefault();
      if (gesture.current) finishGesture();
      else changeOpen(false, !!root.current?.contains(document.activeElement) || (!running && document.activeElement === document.body));
    };
    document.addEventListener("pointerdown", outside); window.addEventListener("keydown", escape);
    return () => { document.removeEventListener("pointerdown", outside); window.removeEventListener("keydown", escape); };
  });
  useEffect(() => {
    const previous = previousActive.current;
    previousActive.current = new Set(active.map(task => task.task_id));
    if (open || detailOpen) return;
    for (const task of allTasks) {
      if (!previous.has(task.task_id) || !needsReview(task)) continue;
      showToast?.({ tone: "error", dedupeKey: `subagent-attention:${task.task_id}`, message: task.title, detail: t(`thread.subagents.states.${task.state}`) });
    }
  }, [active, allTasks, detailOpen, open, showToast, t]);
  if (!visible) return null;
  const completed = tasks.filter(task => task.state === "done").length, attention = tasks.filter(needsReview).length;
  const progress = t("thread.subagents.progress", { completed, total: tasks.length });
  const summary = running ? t("thread.subagents.running", { count: running })
    : completed === tasks.length ? t("thread.subagents.completed", { count: completed }) : t("thread.subagents.finished", { count: tasks.length });
  const title = t("thread.subagents.workTitle"), needsReviewLabel = attention ? t("thread.subagents.needsReview", { count: attention }) : "";
  const collapsedLabel = needsReviewLabel ? `${title}: ${summary}, ${needsReviewLabel}` : `${title}: ${summary}`;
  const reveal = dragging ? Math.min(dragHeight, expandedHeight) : target;
  return <div ref={root} data-testid="subagent-task-dock" className="subagent-task-dock relative z-30 mx-auto h-6 sm:h-7"
    onPointerDownCapture={event => { ownedPointerDown.current = event.nativeEvent; }}>
    <div className="subagent-task-dock-viewport">
      <div ref={surface} className="subagent-task-dock-surface pointer-events-auto relative -top-px overflow-hidden rounded-t-2xl border border-b-0 transition-transform duration-200 ease-out motion-reduce:transition-none"
        style={{
          transform: `translateY(${-reveal}px)`, transitionProperty: !dragging && animating ? undefined : "none",
          transitionTimingFunction: typeof motion === "object" && motion.target === target ? motion.easing : undefined,
        }}
        onTransitionEnd={event => { if (event.target === event.currentTarget && event.propertyName === "transform") setMotion("idle"); }}>
        <HoverHint enabled={!open && !dragging} content={collapsedLabel}>
          <button ref={trigger} type="button" data-testid="subagent-task-dock-trigger" aria-expanded={open} aria-controls={panelId}
            onFocus={() => setFocused(true)} onBlur={() => setFocused(false)}
            onPointerEnter={event => { if (event.pointerType === "mouse") setHovered(true); }} onPointerLeave={() => setHovered(false)}
            onPointerDown={event => {
              if (event.button !== 0 || !event.isPrimary || gesture.current) return;
              event.currentTarget.setPointerCapture(event.pointerId);
              const height = root.current!.getBoundingClientRect().bottom - event.currentTarget.getBoundingClientRect().bottom;
              gesture.current = { pointerId: event.pointerId, x: event.clientX, y: event.clientY, height, wasOpen: open, dragged: false, lastHeight: height, lastTime: event.timeStamp, velocity: 0 };
              if (animating) setMotion("toggle");
              suppressClick.current = false; setTreeMounted(true); setDragHeight(height);
            }}
            onPointerMove={event => {
              const start = gesture.current;
              if (!start || start.pointerId !== event.pointerId) return;
              const dy = event.clientY - start.y, dx = Math.abs(event.clientX - start.x);
              suppressClick.current ||= Math.hypot(dx, dy) > 6;
              if (!start.dragged && (Math.abs(dy) <= 6 || Math.abs(dy) <= dx)) return;
              start.dragged = true;
              const height = Math.max(0, Math.min(content.current!.getBoundingClientRect().height, start.height - dy));
              const elapsed = event.timeStamp - start.lastTime;
              if (elapsed > 0) start.velocity = (height - start.lastHeight) / elapsed;
              start.lastHeight = height; start.lastTime = event.timeStamp;
              if (height > 0) changeOpen(true);
              setDragHeight(height);
            }}
            onPointerUp={finishGesture} onPointerCancel={finishGesture} onLostPointerCapture={finishGesture}
            onClick={event => { if (suppressClick.current && event.detail !== 0) { suppressClick.current = false; return; } changeOpen(!open, open); }}
            className="group relative flex h-6 w-full touch-none select-none items-center justify-center text-muted-foreground outline-none transition-colors before:absolute before:inset-x-0 before:-top-2.5 before:bottom-0 hover:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring active:cursor-grabbing motion-reduce:transition-none sm:h-7 sm:cursor-grab sm:before:hidden">
            {!open && (attention || running) ? <span aria-hidden data-testid={attention ? "subagent-dock-attention" : "subagent-dock-live"}
              className={cn("inline-flex min-w-0 max-w-full items-center gap-1.5 px-3 text-[11px] font-medium leading-4",
                attention ? "text-destructive" : "text-muted-foreground group-hover:text-foreground")}>
              <span className={cn("h-1.5 w-1.5 shrink-0 rounded-full", attention ? "bg-destructive" : "animate-pulse bg-[var(--usage-series-first)] motion-reduce:animate-none")} />
              <span className={attention ? "truncate" : "truncate tabular-nums"}>{attention ? needsReviewLabel : summary}</span>
            </span> : <span aria-hidden className="h-1 w-8 rounded-full bg-current opacity-30 transition-opacity group-hover:opacity-60 motion-reduce:transition-none" />}
            <span className="sr-only">{collapsedLabel}</span>
          </button>
        </HoverHint>
        <div id={panelId} role="region" aria-label={title} aria-describedby={progressId} hidden={!treeMounted}
          aria-hidden={open ? undefined : true} {...(!open ? { inert: "" } : {})} className="overflow-hidden">
          <p id={progressId} className="sr-only">{progress}</p>
          <div ref={content}>{treeMounted ? <TaskTree tasks={tasks} maxHeight={listMaxHeight} /> : null}</div>
        </div>
      </div>
    </div>
  </div>;
}
function TaskTree({ tasks, maxHeight }: { tasks: readonly ObservedSubagentTask[]; maxHeight: number }) {
  const context = useSubagentTasks()!;
  return <div data-testid="subagent-task-tree" style={{ maxHeight }} className="min-h-0 overflow-y-auto overscroll-contain p-1.5 pt-0">
    <Scrollbar compact />
    <ol className="space-y-0.5">
      {tasks.map(task => <li key={task.task_id} data-task-state={task.state} className="subagent-task-row cursor-pointer"
        onClick={event => {
          const target = event.target;
          if (event.defaultPrevented || !(target instanceof Element) || !event.currentTarget.contains(target)
            || target.closest("button, a[href], input, textarea, select, summary, [role=button], [role=link], [contenteditable=true], [data-scrollbar]")) return;
          const selection = window.getSelection();
          if (selection && !selection.isCollapsed && selection.containsNode(event.currentTarget, true)) return;
          context.open(task, event.currentTarget.querySelector<HTMLButtonElement>("[data-subagent-id]")!);
        }}>
        <div className="flex min-w-0 items-center gap-0.5"><SubagentTaskButton task={task} /><StopTask task={task} context={context} /></div>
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
