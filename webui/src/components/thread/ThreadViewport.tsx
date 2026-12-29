import { forwardRef, useContext, useEffect, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState, type ComponentProps, type CSSProperties, type ReactNode } from "react";
import { ArrowDown } from "@/icons";
import { m } from "motion/react";
import { useTranslation } from "react-i18next";
import { useMediaQuery } from "@/hooks/useMediaQuery";
import { PromptRail } from "./PromptRail";
import { ThreadMessages } from "./ThreadMessages";
import { DiagramScope } from "@/components/markdown-diagrams/context";
import { DiffViewportContext } from "./activity/DiffViewportContext";
import { ThreadHistoryStatus } from "./ThreadHistoryStatus";
import { HISTORY_HOLD_PX, ThreadHistorySpring, type HistoryRevealPhase } from "./thread-history-spring";
import { Button } from "@/components/ui/button";
import { MOTION_SPRINGS } from "@/components/ui/motion-presets";
import { useMotionAllowed } from "@/components/ui/motion-primitives";
import { cachedUserPromptAnchors, findPromptElement, promptTop, type PromptAnchorCache } from "./promptNavigation";
import { useLiquidGlass } from "@/lib/liquid-glass";
import { cn } from "@/lib/utils";
import { Scrollbar } from "@/components/ui/scrollbar";
import { HistoryAnchor } from "@/application/viewport/history-anchor";
import { INITIAL_HISTORY_WINDOW, MessageLayout, projectHistory } from "@/application/viewport/history-window";
import { ViewportNavigation } from "@/application/viewport/navigation";
import { ViewportScroll } from "@/application/viewport/scroll";
import type { PromptHistoryNavigation } from "@/hooks/usePromptHistory";
import type { UIMessage } from "@/lib/types";
import { useMessageEditing } from "./MessageEditing";
import { AnswerStreamContext } from "./streaming-answer";
import { reducedMotionQuery, ThreadCameraController } from "./thread-camera";
import { ThreadMotionCoordinator, type ThreadMotionGeometry } from "./thread-motion";
import { matchHistoryRow, type HistoryRowIdentity } from "./history-row-identity";
import { isSessionTransitionActive } from "./session-transition";
export { INITIAL_HISTORY_WINDOW, HISTORY_WINDOW_INCREMENT, windowMessages } from "@/application/viewport/history-window";
export interface ThreadViewportHandle {
  jumpToUserPrompt: (promptId: string) => void; cancelAutoScroll: () => void;
}
const UNIT = "[data-thread-display-unit]";
const KEY_DELTA: Record<string, number> = { ArrowUp: -1, PageUp: -1, Home: -1, ArrowDown: 1, PageDown: 1, End: 1 };
const HIDDEN_BUTTON = { scale: 0.85, y: 8, opacity: 0 };
function editable(target: EventTarget | null) {
  return target instanceof HTMLElement && (target.isContentEditable || target instanceof HTMLTextAreaElement
    || (target instanceof HTMLInputElement && !/^(button|checkbox|color|file|hidden|image|radio|range|reset|submit)$/.test(target.type)));
}
function keyboardInset(container: HTMLElement | null) {
  const viewport = window.visualViewport;
  const active = document.activeElement;
  if (!viewport || container?.closest("#root.visual-viewport") || !editable(active) || !container?.contains(active)) return 0;
  const inset = (window.innerHeight || document.documentElement.clientHeight) - viewport.height - viewport.offsetTop;
  return inset >= 80 ? Math.ceil(inset) : 0;
}
function nestedScroller(target: EventTarget | null, boundary: HTMLElement, delta: number) {
  if (!delta) return false;
  let node = target instanceof Element ? target : target instanceof Node ? target.parentElement : null;
  for (; node && node !== boundary && boundary.contains(node); node = node.parentElement) {
    if (!(node instanceof HTMLElement)) continue;
    const style = getComputedStyle(node);
    if (!/(auto|scroll|overlay)/.test(style.overflowY)) continue;
    const overscroll = style.overscrollBehaviorY || style.overscrollBehavior?.trim().split(/\s+/).at(-1);
    if (overscroll === "contain" || overscroll === "none") return true;
    const max = node.scrollHeight - node.clientHeight;
    if (max > 1 && (delta < 0 ? node.scrollTop > 0.5 : max - node.scrollTop > 1)) return true;
  }
  return false;
}
class ViewportTouch {
  gesture: { target: Node; lastY: number; startX: number; startY: number; horizontal: boolean } | null = null;
  detach?: () => void;
  clear() { this.detach?.(); this.detach = undefined; this.gesture = null; }
}
function bindInput(el: HTMLElement, scroll: ViewportScroll, touch: ViewportTouch, anchor: (target: Element) => void) {
  scroll.scroll(el, false);
  const listeners = new AbortController();
  const { signal } = listeners;
  const disclosure = (target: EventTarget | null) => {
    if (!(target instanceof Element) || !target.closest("[data-thread-disclosure]")) return false;
    scroll.yieldToUser();
    anchor(target);
    return true;
  };
  el.addEventListener("scroll", () => scroll.scroll(el), { signal, passive: true });
  el.addEventListener("wheel", event => {
    if (event.defaultPrevented || event.ctrlKey || Math.abs(event.deltaY) <= Math.abs(event.deltaX)
      || nestedScroller(event.target, el, event.deltaY)) return;
    const unit = event.deltaMode === WheelEvent.DOM_DELTA_LINE ? 16 : event.deltaMode === WheelEvent.DOM_DELTA_PAGE ? el.clientHeight : 1;
    scroll.intent(el, event.deltaY * unit, "wheel");
  }, { signal, passive: true });
  el.addEventListener("pointerdown", ({ button, target }) => {
    if (button === 0 && !disclosure(target) && target === el) scroll.yieldToUser();
  }, { signal });
  el.addEventListener("keydown", event => {
    const { target } = event;
    if (event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey || editable(target)) return;
    if ((event.key === "Enter" || event.key === " ") && disclosure(target)) return;
    if (target instanceof HTMLElement && target.closest("button, a[href], select, [role='button'], [role='menuitem'], [role='option']")) return;
    const delta = event.key === " " ? (event.shiftKey ? -1 : 1) : KEY_DELTA[event.key] ?? 0;
    if (!nestedScroller(target, el, delta)) scroll.intent(el, delta, "keyboard");
  }, { signal });
  const finish = (cancelled: boolean) => { touch.clear(); scroll.endTouch(el, cancelled); };
  // A detached target keeps receiving touches but no longer bubbles them to the scrollport.
  const gestureEvent = (event: Event) => {
    if (event.currentTarget !== el && (event.currentTarget !== touch.gesture?.target || event.composedPath().includes(el))) return;
    if (event.type !== "touchmove") return finish(event.type === "touchcancel");
    const { touches } = event as TouchEvent;
    const { gesture } = touch;
    const point = touches[0];
    if (touches.length !== 1) return finish(true);
    if (!gesture || !point || event.defaultPrevented) return;
    const delta = gesture.lastY - point.clientY;
    gesture.lastY = point.clientY;
    gesture.horizontal ||= !scroll.isPulling && Math.abs(point.clientX - gesture.startX) > Math.abs(point.clientY - gesture.startY);
    if (gesture.horizontal || (!scroll.isPulling && nestedScroller(gesture.target, el, delta))) return;
    scroll.intent(el, delta, "touch", () => { if (event.cancelable) event.preventDefault(); });
  };
  const watch = (node: Node) => {
    const group = node === el ? listeners : new AbortController();
    for (const type of ["touchmove", "touchend", "touchcancel"]) {
      node.addEventListener(type, gestureEvent, { signal: group.signal, passive: type !== "touchmove" });
    }
    if (node !== el) touch.detach = () => group.abort();
  };
  watch(el);
  if (touch.gesture && touch.gesture.target !== el) watch(touch.gesture.target);
  el.addEventListener("touchstart", event => {
    const point = event.touches[0];
    scroll.startTouch();
    if (event.touches.length !== 1 || !point) return finish(true);
    touch.clear();
    const target = event.target as Node;
    touch.gesture = { target, lastY: point.clientY, startX: point.clientX, startY: point.clientY, horizontal: false };
    if (target !== el) watch(target);
  }, { signal, passive: true });
  return () => { touch.detach?.(); touch.detach = undefined; listeners.abort(); };
}
function visibleUnit(content: HTMLElement, viewport: DOMRect) {
  if (typeof document.elementsFromPoint === "function" && viewport.height > 0) {
    const bounds = content.getBoundingClientRect();
    const left = Math.max(viewport.left, bounds.left);
    const x = left + Math.max(0, Math.min(viewport.right, bounds.right) - left) / 2;
    for (const offset of [1, Math.min(32, viewport.height / 3), viewport.height / 2]) {
      for (const target of document.elementsFromPoint(x, viewport.top + offset)) {
        const unit = target instanceof Element ? target.closest<HTMLElement>(UNIT) : null;
        if (unit && content.contains(unit)) return unit;
      }
    }
  }
  const units = content.querySelectorAll<HTMLElement>(UNIT);
  for (const unit of units) {
    const bounds = unit.getBoundingClientRect();
    if (bounds.bottom > viewport.top && bounds.top < viewport.bottom) return unit;
  }
  return units[0] ?? null;
}
function lastRow(parent: Element): HTMLElement | null {
  for (let child = parent.lastElementChild; child; child = child.previousElementSibling) {
    if (child instanceof HTMLElement && child.classList.contains("thread-message-row")) {
      if (child.getBoundingClientRect().height > 0) return child;
      continue;
    }
    const nested = lastRow(child);
    if (nested) return nested;
  }
  return null;
}
function handoff(surface: () => HTMLElement | null) {
  let pending = false;
  let animation: Animation | null = null;
  const animate = (enter: boolean) => {
    animation?.cancel();
    animation = null;
    const el = surface();
    if (!el || typeof el.animate !== "function" || isSessionTransitionActive() || reducedMotionQuery()?.matches) return;
    const next = el.animate(enter ? [{ opacity: 0.82 }, { opacity: 1 }] : [{ opacity: 1 }, { opacity: 0.82 }], {
      easing: "cubic-bezier(0.2, 0, 0, 1)", ...(enter ? { duration: 140 } : { duration: 80, fill: "forwards" as const }),
    });
    animation = next;
    if (enter) next.onfinish = next.oncancel = () => { if (animation === next) animation = null; };
  };
  return {
    exit() { pending = !isSessionTransitionActive(); animate(false); },
    enter() { if (pending) { pending = false; animate(true); } }, cancel() { animation?.cancel(); }
  };
}
const divRef = () => ({ current: null as HTMLDivElement | null });
function viewportElements(
  setPhase: (phase: HistoryRevealPhase) => void, setSlot: (key: string | null) => void, setExhausted: (show: boolean) => void,
) {
  const scrollRef = divRef(), viewportFrameRef = divRef(), contentRef = divRef(), messageRegionRef = divRef(),
    messageContentRef = divRef(), emptyStateRef = divRef(), composerDockRef = divRef(), bottomRef = divRef(),
    promptSpaceRef = divRef(), endGapRef = divRef();
  const diffViewport = { scroller: messageRegionRef, content: messageContentRef };
  const historyRows = new WeakMap<HTMLElement, HistoryRowIdentity>();
  let latest: HTMLElement | null = null, tail: HTMLElement | null = null, slot: HTMLElement | null = null,
    status: HTMLElement | null = null, distance = 0, previous: HistoryRevealPhase = "hidden";
  const present = (value = distance) => {
    distance = value;
    const travel = distance - (slot ? HISTORY_HOLD_PX : 0);
    if (messageRegionRef.current) messageRegionRef.current.style.transform = travel ? `translateY(${travel}px)` : "";
    status?.style.setProperty("--history-pull", `${distance}px`);
  };
  const findPrompt = (id: string) => {
    const el = scrollRef.current;
    if (!el) return null;
    const hit = el.querySelector<HTMLElement>("[data-search-hit-id]");
    return hit?.dataset.searchHitId === id ? hit : findPromptElement(el, id);
  };
  const visibleRow = (preferred?: HTMLElement | null) => {
    const el = scrollRef.current, content = messageContentRef.current;
    if (!el || !content) return null;
    const viewport = el.getBoundingClientRect();
    const element = preferred && content.contains(preferred) ? preferred : visibleUnit(content, viewport);
    const identity = element && historyRows.get(element);
    if (!element || !identity || (!identity.sources.length && !identity.fallback)) return null;
    return { identity, scrollTop: el.scrollTop, offsetTop: element.getBoundingClientRect().top - viewport.top - (slot ? HISTORY_HOLD_PX : 0) };
  };
  const offsetTop = (identity: HistoryRowIdentity) => {
    const el = scrollRef.current, content = messageContentRef.current;
    if (!el || !content) return null;
    const unit = matchHistoryRow(identity, content.querySelectorAll<HTMLElement>(UNIT), historyRows);
    return unit ? unit.getBoundingClientRect().top - el.getBoundingClientRect().top - (slot ? HISTORY_HOLD_PX : 0) : null;
  };
  const endHeight = (el: HTMLElement) => bottomRef.current?.offsetParent === el ? bottomRef.current.offsetTop + bottomRef.current.offsetHeight : null;
  const measure = (id: string | null, submitted = false): ThreadMotionGeometry | null => {
    const el = scrollRef.current;
    if (!el) return null;
    const dock = composerDockRef.current;
    const composerHeight = dock ? dock.getBoundingClientRect().height || dock.offsetHeight : 0;
    const padding = Number.parseFloat(el.style.scrollPaddingTop || getComputedStyle(el).scrollPaddingTop);
    const inset = Number.isFinite(padding) ? padding : 0;
    const latestTop = latest ? Math.floor(Math.max(0, promptTop(el, latest) - inset)) : null;
    const row = id && (submitted ? findPromptElement(el, id) : findPrompt(id));
    // Scroll to the words, but keep the message row as the stable history anchor.
    const target = row && !submitted ? row.querySelector('[data-ink="search"] rect') ?? row : row;
    const targetTop = target === latest ? latestTop : target ? promptTop(el, target) - inset : null;
    const { scrollTop, clientHeight } = el;
    const inFlow = endHeight(el);
    const height = inFlow ?? el.scrollHeight;
    const space = promptSpaceRef.current;
    const next = latestTop === null ? "" : `calc(100% + ${latestTop}px)`;
    if (space && space.style.height !== next) space.style.height = next;
    const scrollHeight = inFlow !== null ? Math.max(height, clientHeight + (latestTop ?? 0)) : el.scrollHeight;
    return {
      scrollTop, clientHeight, scrollHeight, composerHeight, contentEndTop: Math.max(0, height - clientHeight),
      promptTop: targetTop === null ? null : Math.max(0, Math.min(scrollHeight - clientHeight, targetTop)),
    };
  };
  const refreshTail = () => { tail = messageContentRef.current && lastRow(messageContentRef.current); };
  const firstKey = () => messageContentRef.current?.querySelector<HTMLElement>(UNIT)?.dataset.threadDisplayUnit;
  const spring = new ThreadHistorySpring({
    onUpdate: present,
    onPhaseChange(phase) {
      setPhase(phase);
      if (phase === "hidden" && previous === "feedback") setExhausted(false);
      previous = phase;
    },
  });
  return {
    scrollRef, viewportFrameRef, contentRef, messageRegionRef, messageContentRef, emptyStateRef,
    composerDockRef, bottomRef, promptSpaceRef, endGapRef, diffViewport, historyRows,
    findPrompt, measure, visibleRow, offsetTop, refreshTail, present, firstKey, spring,
    transition: handoff(() => messageRegionRef.current ?? emptyStateRef.current),
    contentBelow(navigating: boolean) {
      const viewport = messageRegionRef.current;
      if (!tail?.isConnected || tail.nextElementSibling !== null) refreshTail();
      return Boolean(!navigating && viewport && tail
        && tail.getBoundingClientRect().bottom > viewport.getBoundingClientRect().bottom - (endGapRef.current?.getBoundingClientRect().height ?? 0));
    },
    holdHeader() {
      if (!slot || (scrollRef.current && scrollRef.current.scrollTop <= 1)) { const key = firstKey(); if (key) setSlot(key); }
      spring.hold();
    },
    resetHeader() { setSlot(null); spring.reset(); },
    endTop() { const el = scrollRef.current; return el ? Math.max(0, (endHeight(el) ?? el.scrollHeight) - el.clientHeight) : 0; },
    disclosure(target: Element) { const unit = target.closest<HTMLElement>(UNIT); return unit ? visibleRow(unit) : null; },
    get slot() { return slot; },
    get distance() { return distance; },
    invalidateTail() { tail = null; },
    setMessageRegion(el: HTMLDivElement | null) { messageRegionRef.current?.style.removeProperty("transform"); messageRegionRef.current = el; present(); },
    setHistorySlot(el: HTMLDivElement | null) { slot = el; present(); },
    setHistoryStatus(el: HTMLDivElement | null) { status = el; present(); },
    setLatest(id: string | null) {
      const region = messageRegionRef.current;
      if (!id || !region) latest = null;
      else if (!latest?.isConnected || latest.dataset.userPromptId !== id) latest = findPromptElement(region, id);
    },
  };
}
type MessageOptions = Pick<ComponentProps<typeof ThreadMessages>,
  | "temporary" | "runStartedAt" | "retryStatus" | "cliApps" | "mcpPresets" | "slashCommands" | "traceDetailScope"
  | "onLoadTraceDetails" | "onOpenFilePreview" | "onForkFromMessage" | "quotedUnits" | "onQuoteSelection">;
interface ThreadViewportProps extends MessageOptions {
  messages: UIMessage[]; navigation?: PromptHistoryNavigation; isStreaming: boolean; composer?: ReactNode;
  onComposerLayoutChange?: () => void; activeTurnId?: string | null; submittedPromptTurnId?: string | null;
  conversationKey?: string | null; messagesKey?: string | null; fromWelcome?: boolean; conversationReady?: boolean;
  forkBoundaryMessageCount?: number | null; hasMoreBefore?: boolean | null; loadingOlder?: boolean;
  olderError?: string | null; userMessageOffset?: number; onLoadOlder?: () => Promise<void> | void;
  toastViewport?: ReactNode; navigationFrame?: HTMLElement | null; emptyState?: ReactNode;
  initialLoading?: boolean; initialError?: string | null; onRetryInitial?: () => void; showScrollToBottomButton?: boolean;
}
export const ThreadViewport = forwardRef<ThreadViewportHandle, ThreadViewportProps>(function ThreadViewport({
  toastViewport, navigationFrame, emptyState, initialLoading = false, initialError = null, onRetryInitial,
  showScrollToBottomButton = true, conversationKey = null, messagesKey = conversationKey, fromWelcome = false,
  conversationReady = true, composer, navigation, messages: latestMessages, isStreaming: liveStreaming,
  activeTurnId: liveTurnId = null, submittedPromptTurnId = null, onComposerLayoutChange, forkBoundaryMessageCount = null,
  hasMoreBefore: liveMore = false, loadingOlder: liveLoading = false, olderError: liveError = null,
  userMessageOffset = 0, onLoadOlder: loadLatest, ...messageOptions
}, ref) {
  const { t, i18n } = useTranslation();
  const smallScreen = useMediaQuery("(max-width: 767px)");
  const history = navigation?.window;
  const messages = history?.messages ?? latestMessages;
  const isStreaming = !history && liveStreaming;
  const activeTurnId = history ? null : liveTurnId;
  const loadingOlder = history ? navigation?.operation === "older" && navigation.loading : liveLoading;
  const olderError = history ? navigation?.operation === "older" ? navigation.error : null : liveError;
  const hasMoreBefore = history?.hasMoreBefore ?? liveMore;
  const onLoadOlder = history ? navigation?.older : loadLatest;
  const identity = conversationKey ?? messagesKey;
  const [historyPhase, setHistoryPhase] = useState<HistoryRevealPhase>("hidden");
  const [historySlotKey, setHistorySlotKey] = useState<string | null>(null);
  const [showHistoryExhausted, setShowHistoryExhausted] = useState(false);
  const [dom] = useState(() => viewportElements(setHistoryPhase, setHistorySlotKey, setShowHistoryExhausted));
  const { scrollRef, messageRegionRef, viewportFrameRef, composerDockRef, resetHeader } = dom;
  const [count, setCount] = useState(INITIAL_HISTORY_WINDOW);
  const [canJumpToBottom, setCanJumpToBottom] = useState(false);
  const [composerDockHeight, setComposerDockHeight] = useState(0);
  const [hasVerticalOverflow, setHasVerticalOverflow] = useState(false);
  const [atHistoryTop, setAtHistoryTop] = useState(false);
  const [keyboardInsetBottom, setKeyboardInsetBottom] = useState(0);
  const editing = useMessageEditing(messagesKey);
  const hasMessages = messages.length > 0 || !!editing?.message;
  useLayoutEffect(() => { scrollRef.current = hasMessages ? messageRegionRef.current : viewportFrameRef.current; }, [hasMessages, messageRegionRef, scrollRef, viewportFrameRef]);
  const { visibleMessages, hiddenMessageCount, hiddenUsers, latestPromptId, railUserIds } = useMemo(
    () => projectHistory(messages, count), [messages, count],
  );
  const historyExhausted = hasMoreBefore === false && !hiddenMessageCount;
  const boundary = history ? history.forkBoundaryMessageCount : forkBoundaryMessageCount;
  const wasLoading = useRef(loadingOlder);
  const historySlotCompleted = wasLoading.current && !loadingOlder && !olderError && historySlotKey !== null;
  const slot = historySlotCompleted ? null : historySlotKey;
  const current = useRef({
    navigation, latestMessages, onComposerLayoutChange, conversationReady, hasMessages, hasMoreBefore,
    loadingOlder, olderError, onLoadOlder, hiddenMessageCount, historySlotKey, messageCount: messages.length,
  });
  current.current = {
    navigation, latestMessages, onComposerLayoutChange, conversationReady, hasMessages, hasMoreBefore,
    loadingOlder, olderError, onLoadOlder, hiddenMessageCount, historySlotKey, messageCount: messages.length,
  };
  const [controllers] = useState(() => {
    let visibility: "observing" | "after-jump" | null = null;
    const updateVisibility = () => setCanJumpToBottom(dom.contentBelow(motion.isNavigatingToBottom()));
    const camera = new ThreadCameraController(() => scrollRef.current, {
      onSettled: () => motion.cameraSettled(),
      onJump() { if (visibility === "after-jump") { visibility = null; updateVisibility(); } },
    });
    const motion: ThreadMotionCoordinator = new ThreadMotionCoordinator({
      camera, measure: dom.measure, onLatestNavigationSettled: updateVisibility,
      onGeometry(geometry) {
        const { clientHeight, contentEndTop, composerHeight, scrollHeight } = geometry;
        if (visibility !== "observing") visibility = null;
        destinations.finishOpening(clientHeight, viewportFrameRef.current?.clientHeight ?? 0,
          motion.snapshot().mode === "follow-latest", () => motion.jumpTo(contentEndTop));
        if (visibility !== "observing") {
          if (motion.layoutJump(geometry) !== null) visibility = "after-jump";
          else updateVisibility();
        }
        current.current.onComposerLayoutChange?.();
        setComposerDockHeight(prev => Math.abs(prev - composerHeight) >= 1 ? composerHeight : prev);
        setHasVerticalOverflow(scrollHeight > clientHeight + 1);
      },
    });
    const anchor = new HistoryAnchor({ visibleRow: dom.visibleRow, offsetTop: dom.offsetTop, jumpTo: top => motion.jumpTo(top) });
    const clearAnchor = () => anchor.capture(null);
    const scrollToEnd = (smooth: boolean) => {
      if (!smooth) motion.resumeAutoFollow();
      clearAnchor();
      resetHeader();
      if (!scrollRef.current) dom.bottomRef.current?.scrollIntoView({ block: "end", behavior: smooth ? "smooth" : "auto" });
      else if (smooth) { motion.navigateLatestTo(dom.endTop()); updateVisibility(); }
      else motion.jumpTo(dom.endTop());
    };
    const destinations = new ViewportNavigation(identity, motion, {
      findPrompt: id => !!dom.findPrompt(id), resetHeader, clearAnchor, clearPrepend: () => anchor.reset(), setCount, scrollToEnd,
      oversized() {
        const frame = viewportFrameRef.current?.clientHeight ?? 0;
        return frame > 0 && (scrollRef.current?.clientHeight ?? 0) > frame;
      },
    });
    const jumpToBottom = () => destinations.returnToLive(current.current.navigation);
    const scroll = new ViewportScroll({
      current: () => current.current, destinations, endTop: dom.endTop, firstKey: dom.firstKey, setAtTop: setAtHistoryTop,
      resetHeader, holdHeader: dom.holdHeader, clearAnchor, expand: setCount, updateVisibility,
      capture: id => anchor.capture(dom.visibleRow(id === undefined ? null : dom.findPrompt(id))),
      observeAnchor: top => anchor.observe(top),
      beforePrepend: () => { if (scrollRef.current) anchor.beforePrepend(scrollRef.current); },
      returnToLive: jumpToBottom,
    }, motion, dom.spring);
    return {
      motion, anchor, destinations, scroll, layout: new MessageLayout(), touch: new ViewportTouch(), jumpToBottom,
      jumpToUserPrompt: (id: string) => destinations.jump(id, current.current.latestMessages, current.current.navigation),
      disclosure: (target: Element) => anchor.capture(dom.disclosure(target)),
      resize() { dom.refreshTail(); motion.invalidateGeometry(); updateVisibility(); },
      reconcile() {
        visibility = "observing";
        try { anchor.reconcile(scrollRef.current); motion.reconcileObservedGeometry(); }
        finally { visibility = null; }
        updateVisibility();
      },
    };
  });
  const { destinations, motion, scroll, touch, anchor, layout, jumpToUserPrompt, jumpToBottom } = controllers;
  useLayoutEffect(() => { if (slot && !dom.slot) resetHeader(); }, [dom, slot, resetHeader, visibleMessages]);
  useLayoutEffect(() => { if (navigation?.target) return destinations.target(navigation.target, messages); }, [destinations, navigation?.target]);
  useEffect(() => { if (submittedPromptTurnId) navigation?.latest(); }, [submittedPromptTurnId, navigation?.latest]);
  useImperativeHandle(ref, () => ({ jumpToUserPrompt, cancelAutoScroll: scroll.yieldToUser }), [jumpToUserPrompt, scroll]);
  useLayoutEffect(() => {
    const update = () => setKeyboardInsetBottom(keyboardInset(composerDockRef.current));
    update();
    const listeners = new AbortController();
    const { signal } = listeners;
    window.visualViewport?.addEventListener("resize", update, { signal });
    window.visualViewport?.addEventListener("scroll", update, { signal });
    window.addEventListener("resize", update, { signal });
    document.addEventListener("focusin", update, { signal });
    document.addEventListener("focusout", update, { signal });
    return () => listeners.abort();
  }, [composerDockRef]);
  useLayoutEffect(() => {
    if (!destinations.changeConversation(identity, fromWelcome)) return;
    touch.clear(); scroll.reset(); resetHeader(); dom.setLatest(null);
    dom.promptSpaceRef.current?.style.removeProperty("height");
    motion.reset(); setCanJumpToBottom(false); setShowHistoryExhausted(false); setCount(INITIAL_HISTORY_WINDOW);
    dom.transition.exit();
  }, [destinations, dom, fromWelcome, hasMessages, identity, motion, resetHeader, scroll, touch]);
  const latestId = conversationReady && !history ? latestPromptId : null;
  useLayoutEffect(() => { dom.setLatest(latestId); }, [dom, latestId, identity, hasMessages]);
  useLayoutEffect(() => {
    if (conversationReady) destinations.updateTurn(messages, activeTurnId, isStreaming, submittedPromptTurnId);
    else motion.reset();
  }, [activeTurnId, conversationReady, destinations, isStreaming, messages, motion, submittedPromptTurnId]);
  useLayoutEffect(() => {
    wasLoading.current = loadingOlder;
    if (!historySlotCompleted) return;
    anchor.releaseHeader(dom.distance);
    setShowHistoryExhausted(historyExhausted);
    resetHeader();
  }, [anchor, dom, loadingOlder, historySlotCompleted, historyExhausted, resetHeader]);
  useLayoutEffect(() => {
    anchor.afterRender(scrollRef.current, layout.isStreamingTail(visibleMessages, isStreaming));
  }, [anchor, isStreaming, layout, scrollRef, visibleMessages, messages, loadingOlder]);
  useLayoutEffect(() => {
    const jump = destinations.promptFrame();
    if (!jump) return;
    const frame = window.requestAnimationFrame(jump);
    return () => window.cancelAnimationFrame(frame);
  }, [destinations, visibleMessages, navigation?.target]);
  const answerStream = useContext(AnswerStreamContext);
  useLayoutEffect(() => {
    if (!conversationReady) return;
    const advance = destinations.open(conversationKey, hasMessages, messages, !!activeTurnId && !submittedPromptTurnId);
    if (advance) return answerStream?.onNextAppend(advance);
  }, [activeTurnId, answerStream, conversationKey, conversationReady, destinations, hasMessages, messages, submittedPromptTurnId]);
  useLayoutEffect(() => {
    if (conversationReady && loadingOlder && scrollRef.current?.scrollTop === 0 && !dom.slot) dom.holdHeader();
  }, [conversationReady, dom, loadingOlder, scrollRef]);
  useLayoutEffect(() => { if (conversationReady) dom.transition.enter(); }, [conversationReady, dom, hasMessages]);
  useLayoutEffect(() => {
    dom.invalidateTail();
    if (layout.commit(visibleMessages, isStreaming, composer) || !hasMessages || typeof ResizeObserver === "undefined") motion.invalidateGeometry();
  }, [composer, dom, hasMessages, isStreaming, layout, motion, visibleMessages]);
  useEffect(() => () => { dom.transition.cancel(); dom.spring.reset(); motion.dispose(); }, [dom, motion]);
  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(controllers.reconcile);
    if (observer) {
      for (const node of [el, dom.contentRef.current, messageRegionRef.current ?? dom.emptyStateRef.current,
        dom.messageContentRef.current, dom.endGapRef.current, composerDockRef.current]) if (node) observer.observe(node);
      motion.invalidateGeometry();
    } else controllers.reconcile();
    window.addEventListener("resize", controllers.resize);
    return () => { observer?.disconnect(); window.removeEventListener("resize", controllers.resize); };
  }, [composerDockRef, controllers, dom, hasMessages, messageRegionRef, messagesKey, motion, scrollRef]);
  useEffect(() => { if (scrollRef.current) return bindInput(scrollRef.current, scroll, touch, controllers.disclosure); },
    [scrollRef, hasMessages, scroll, touch, controllers]);
  const threadLayout = hasMessages || initialLoading || !!initialError;
  const hasComposer = composer != null;
  const inline = hasComposer && threadLayout;
  const gap = inline && composerDockHeight > 0 ? composerDockHeight + 16 : undefined;
  const buttonBottom = keyboardInsetBottom + (composerDockHeight > 0 ? composerDockHeight + 16 : hasComposer ? 192 : 16);
  const showButton = showScrollToBottomButton && (history || canJumpToBottom);
  const detached = !!history && !history.hasMoreAfter;
  const scrollClasses = cn(
    "thread-viewport-scrollbar scroll-auto [overflow-anchor:none] [scrollbar-width:none] [&::-webkit-scrollbar]:hidden",
    hasVerticalOverflow ? "overflow-y-auto" : "overflow-hidden",
  );
  const fallbackCache = useRef<PromptAnchorCache | null>(null);
  const locale = i18n.resolvedLanguage || i18n.language;
  const railPrompts = useMemo(() => navigation?.prompts ?? cachedUserPromptAnchors(fallbackCache, messages, locale),
    [locale, messages, navigation?.prompts]);
  const navigating = navigation && navigation.operation !== "older" && (navigation.loading || (navigation.operation !== "search" && navigation.error));
  const newer = navigation?.operation === "newer";
  const navigationBottom = showButton ? buttonBottom + 44 : hasComposer ? buttonBottom : 8;
  const showHeader = !navigating && conversationReady;
  const historyUnknown = hasMoreBefore === null;
  const showInitial = showHeader && historyUnknown && hasMessages && atHistoryTop && (initialLoading || initialError);
  const showOlder = showHeader && !historyUnknown && !historySlotCompleted && messages.length > 0
    && (atHistoryTop && (!historyExhausted || showHistoryExhausted) || historyPhase !== "hidden" || loadingOlder);
  const preview = historyPhase === "feedback";
  const status = showOlder ? <ThreadHistoryStatus ref={dom.setHistoryStatus} operation="older" preview={preview} exhausted={historyExhausted}
    loading={loadingOlder} error={olderError} onRetry={scroll.loadEarlier} floating={!slot && !!(loadingOlder || olderError)}
    className={!slot && !(historyExhausted && showHistoryExhausted) ? cn("thread-history-reveal", preview && "thread-history-feedback") : undefined} /> : null;
  const beforeUnit = slot ? {
    key: slot, content: <div ref={dom.setHistorySlot} className="thread-history-slot relative" style={{ height: HISTORY_HOLD_PX }}>{status}</div>,
  } : undefined;
  const hiddenUserMessageCount = (history?.userMessageOffset ?? userMessageOffset) + hiddenUsers;
  const visibleForkBoundaryMessageCount = boundary !== null && boundary > hiddenMessageCount ? boundary - hiddenMessageCount : null;
  return <div className="thread-viewport relative flex min-h-0 flex-1 overflow-hidden">
    {toastViewport}
    <div ref={dom.viewportFrameRef}
      className={cn("thread-viewport-frame absolute inset-0", hasMessages ? "overflow-hidden" : scrollClasses)}
      style={keyboardInsetBottom > 0 ? { bottom: keyboardInsetBottom } : undefined}>
      <div ref={dom.contentRef} data-testid={threadLayout ? undefined : "thread-welcome-layout"}
        data-layout={hasComposer ? (threadLayout ? "thread" : "hero") : "external"}
        data-inline-composer={inline || undefined}
        style={inline ? { "--scrollbar-bottom": `${composerDockHeight}px` } as CSSProperties : undefined}
        className={cn("thread-layout relative mx-auto grid min-h-full w-full",
          threadLayout ? "h-full" : "max-w-[72rem] px-[var(--page-gutter)] pb-[calc(0.75rem+env(safe-area-inset-bottom))] pt-6 sm:py-12")}>
        {hasMessages ? <div ref={dom.setMessageRegion} data-testid="thread-message-region"
          style={gap ? { scrollPaddingBottom: gap } : undefined}
          className={cn(scrollClasses, inline && "row-span-2",
            "thread-message-viewport relative col-start-1 row-start-1 flex min-h-0 min-w-0 flex-col justify-start overflow-x-hidden overscroll-y-none pb-0")}>
          <div ref={dom.messageContentRef} className="w-full shrink-0">
            <DiffViewportContext.Provider value={dom.diffViewport}>
              <DiagramScope identity={conversationKey}>
                <ThreadMessages {...messageOptions} key={fromWelcome ? null : messagesKey} editScope={messagesKey}
                  messages={visibleMessages} isStreaming={isStreaming} activeTurnId={activeTurnId}
                  historyComplete={historyExhausted && !history?.hasMoreAfter} historyRows={dom.historyRows}
                  searchHit={navigation?.target?.query ? navigation.target : undefined} beforeUnit={beforeUnit} topInset
                  hiddenUserMessageCount={hiddenUserMessageCount} forkBoundaryMessageCount={visibleForkBoundaryMessageCount} />
              </DiagramScope>
            </DiffViewportContext.Provider>
          </div>
          <div ref={dom.promptSpaceRef} aria-hidden className="pointer-events-none absolute start-0 top-0 w-px" />
          <div ref={dom.endGapRef} aria-hidden className="thread-message-end-gap shrink-0" style={gap ? { height: gap } : undefined} />
          <div ref={dom.bottomRef} aria-hidden className="h-px shrink-0" />
        </div> : <div ref={dom.emptyStateRef} data-testid="thread-empty-region"
          className={cn("thread-empty-region relative row-start-1 min-h-0 min-w-0 w-full",
            initialLoading ? "overflow-hidden" : cn("flex items-center justify-center", hasComposer && "sm:items-end sm:pb-8"))}>
          {emptyState}
        </div>}
        {hasMessages && hasVerticalOverflow && <Scrollbar viewport={dom.messageRegionRef} onInteract={scroll.yieldToUser} />}
        {hasComposer && <>
          <div ref={dom.composerDockRef} data-testid="thread-composer-dock" data-theme-surface
            onInputCapture={event => { if (event.target instanceof HTMLTextAreaElement) motion.handleComposerInput(); }}
            className={cn("col-start-1 row-start-2 z-10 w-full relative",
              threadLayout ? "thread-composer-dock pointer-events-none" : "self-center")}>
            <div className={threadLayout ? "px-[var(--page-gutter)] pb-[calc(0.25rem+env(safe-area-inset-bottom))] sm:pb-[calc(0.75rem+env(safe-area-inset-bottom))]" : ""}>
              <div data-testid="thread-composer-motion" className="pointer-events-auto mx-auto w-full max-w-[58rem]">{composer}</div>
            </div>
          </div>
          <div aria-hidden className="thread-layout-spacer row-start-3 min-h-0 overflow-hidden" />
        </>}
      </div>
      {!slot && status}
      {showInitial && <ThreadHistoryStatus loading={initialLoading} error={initialError} floating onRetry={() => onRetryInitial?.()} />}
      {navigating && navigation && <ThreadHistoryStatus loading={navigation.loading} error={navigation.error} operation={navigation.operation} floating
        placement={newer ? "bottom" : "top"} onRetry={navigation.retry}
        className={newer ? "mb-[var(--pane-composer-overlap,0px)]" : undefined}
        style={newer ? { bottom: navigationBottom } : undefined} />}
      {!hasMessages && <div ref={dom.bottomRef} aria-hidden className="h-px" />}
    </div>
    {hasMessages && !smallScreen && <PromptRail prompts={railPrompts} userIds={railUserIds} scrollRef={dom.scrollRef}
      navigationFrame={navigationFrame} onJumpToPrompt={jumpToUserPrompt} />}
    {showButton && <ScrollToBottomGlassButton bottom={buttonBottom} onClick={jumpToBottom} showLabel={detached}
      label={detached ? t("thread.returnToLive") : t("thread.scrollToBottom")} />}
  </div>;
});
function ScrollToBottomGlassButton({ bottom, label, showLabel, onClick }: {
  bottom: number; label: string; showLabel: boolean; onClick: () => void;
}) {
  const buttonRef = useRef<HTMLButtonElement>(null);
  const motionAllowed = useMotionAllowed();
  useLiquidGlass(buttonRef, { rim: "along", refract: true });
  const button = <Button ref={buttonRef} variant="ghost" size={showLabel ? "sm" : "icon"} onClick={onClick}
    aria-label={showLabel ? undefined : label}
    className={cn(
      "liquid-glass-capsule h-9 rounded-full text-foreground/80 transition-[color,transform] duration-150 hover:text-foreground motion-safe:active:scale-90 motion-reduce:transition-none",
      showLabel ? "gap-1.5 px-3 text-xs font-medium" : "w-9",
    )}>
    <ArrowDown className={showLabel ? "h-3.5 w-3.5 shrink-0" : "h-4 w-4"} aria-hidden={showLabel || undefined} />
    {showLabel && <span>{label}</span>}
  </Button>;
  return <div className="absolute left-1/2 z-20 mb-[var(--pane-composer-overlap,0px)] -translate-x-1/2" style={{ bottom }}>
    {motionAllowed ? <m.div initial={HIDDEN_BUTTON} animate={{ scale: 1, y: 0, opacity: 1 }} exit={HIDDEN_BUTTON} transition={MOTION_SPRINGS.snappy}>{button}</m.div> : button}
  </div>;
}
