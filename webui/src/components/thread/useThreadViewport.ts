import { type ForwardedRef, type ReactNode, useContext, useEffect, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState } from "react";
import { HistoryAnchor } from "@/application/viewport/history-anchor";
import { INITIAL_HISTORY_WINDOW, MessageLayout, projectHistory } from "@/application/viewport/history-window";
import { ViewportNavigation } from "@/application/viewport/navigation";
import { ViewportScroll } from "@/application/viewport/scroll";
import type { PromptHistoryNavigation } from "@/hooks/usePromptHistory";
import type { UIMessage } from "@/lib/types";
import { useMessageEditing } from "./MessageEditing";
import { AnswerStreamContext } from "./streaming-answer";
import { ThreadCameraController } from "./thread-camera";
import { ThreadMotionCoordinator } from "./thread-motion";
import { useViewportGeometry } from "./useViewportGeometry";
import { useKeyboardInset, useViewportInput, ViewportTouch } from "./useViewportInput";

export interface ThreadViewportHandle {
  jumpToUserPrompt: (promptId: string) => void;
  cancelAutoScroll: () => void;
}

export interface ViewportSource {
  messages: UIMessage[];
  navigation?: PromptHistoryNavigation;
  isStreaming: boolean;
  composer?: ReactNode;
  onComposerLayoutChange?: () => void;
  activeTurnId?: string | null;
  submittedPromptTurnId?: string | null;
  conversationKey?: string | null;
  messagesKey?: string | null;
  fromWelcome?: boolean;
  conversationReady?: boolean;
  forkBoundaryMessageCount?: number | null;
  hasMoreBefore?: boolean | null;
  loadingOlder?: boolean;
  olderError?: string | null;
  userMessageOffset?: number;
  onLoadOlder?: () => Promise<void> | void;
}

export function useThreadViewport({
  messages: latestMessages, navigation, composer, onComposerLayoutChange,
  conversationKey = null, messagesKey = conversationKey, conversationReady = true, fromWelcome = false,
  activeTurnId: liveTurnId = null, isStreaming: liveStreaming, submittedPromptTurnId = null,
  loadingOlder: liveLoading = false, olderError: liveError = null, hasMoreBefore: liveMore = false,
  userMessageOffset = 0, forkBoundaryMessageCount = null, onLoadOlder: loadLatest,
}: ViewportSource, ref: ForwardedRef<ThreadViewportHandle>) {
  const history = navigation?.window;
  const messages = history?.messages ?? latestMessages;
  const isStreaming = !history && liveStreaming;
  const activeTurnId = history ? null : liveTurnId;
  const loadingOlder = history ? navigation?.operation === "older" && navigation.loading : liveLoading;
  const olderError = history ? navigation?.operation === "older" ? navigation.error : null : liveError;
  const hasMoreBefore = history?.hasMoreBefore ?? liveMore;
  const onLoadOlder = history ? navigation?.older : loadLatest;
  const identity = conversationKey ?? messagesKey;
  const { dom, historyPhase, historySlotKey, showHistoryExhausted, setShowHistoryExhausted } = useViewportGeometry();
  const { scrollRef, messageRegionRef, viewportFrameRef, composerDockRef, resetHeader } = dom;
  const [count, setCount] = useState(INITIAL_HISTORY_WINDOW);
  const [canJumpToBottom, setCanJumpToBottom] = useState(false);
  const [composerDockHeight, setComposerDockHeight] = useState(0);
  const [hasVerticalOverflow, setHasVerticalOverflow] = useState(false);
  const [atHistoryTop, setAtHistoryTop] = useState(false);
  const editing = useMessageEditing(messagesKey);
  const hasMessages = messages.length > 0 || !!editing?.message;
  useLayoutEffect(() => {
    scrollRef.current = hasMessages ? messageRegionRef.current : viewportFrameRef.current;
  }, [hasMessages, messageRegionRef, scrollRef, viewportFrameRef]);

  const { visibleMessages, hiddenMessageCount, hiddenUsers, latestPromptId, railUserIds } = useMemo(
    () => projectHistory(messages, count), [messages, count],
  );
  const historyExhausted = hasMoreBefore === false && !hiddenMessageCount;
  const boundary = history ? history.forkBoundaryMessageCount : forkBoundaryMessageCount;
  const wasLoading = useRef(loadingOlder);
  const historySlotCompleted = wasLoading.current && !loadingOlder && !olderError && historySlotKey !== null;
  const retainedHistorySlotKey = historySlotCompleted ? null : historySlotKey;
  const context = {
    navigation, latestMessages, onComposerLayoutChange, conversationReady, hasMessages, hasMoreBefore,
    loadingOlder, olderError, onLoadOlder, hiddenMessageCount, historySlotKey, messageCount: messages.length,
  };
  const current = useRef(context);
  current.current = context;

  const [controllers] = useState(() => {
    let visibility: "observing" | "after-jump" | null = null;
    const updateVisibility = () => setCanJumpToBottom(dom.contentBelow(motion.isNavigatingToBottom()));
    const camera = new ThreadCameraController(() => scrollRef.current, {
      onSettled: () => motion.cameraSettled(),
      onJump() {
        if (visibility !== "after-jump") return;
        visibility = null;
        updateVisibility();
      },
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
        setComposerDockHeight((prev) => Math.abs(prev - composerHeight) >= 1 ? composerHeight : prev);
        setHasVerticalOverflow(scrollHeight > clientHeight + 1);
      },
    });
    const anchor = new HistoryAnchor({ visibleRow: dom.visibleRow, offsetTop: dom.offsetTop, jumpTo: (top) => motion.jumpTo(top) });
    const clearAnchor = () => anchor.capture(null);
    const scrollToEnd = (smooth: boolean) => {
      if (!smooth) motion.resumeAutoFollow();
      clearAnchor();
      resetHeader();
      if (!scrollRef.current) dom.bottomRef.current?.scrollIntoView({ block: "end", behavior: smooth ? "smooth" : "auto" });
      else if (smooth) {
        motion.navigateLatestTo(dom.endTop());
        updateVisibility();
      } else motion.jumpTo(dom.endTop());
    };
    const destinations = new ViewportNavigation(identity, motion, {
      findPrompt: (id) => !!dom.findPrompt(id), resetHeader, clearAnchor, clearPrepend: () => anchor.reset(), setCount, scrollToEnd,
      oversized() {
        const frame = viewportFrameRef.current?.clientHeight ?? 0;
        return frame > 0 && (scrollRef.current?.clientHeight ?? 0) > frame;
      },
    });
    const jumpToBottom = () => {
      scroll.setAutoFollowSuppressed(false);
      destinations.returnToLive(current.current.navigation);
    };
    const scroll = new ViewportScroll({
      current: () => current.current, destinations, endTop: dom.endTop, firstKey: dom.firstKey, setAtTop: setAtHistoryTop,
      resetHeader, holdHeader: dom.holdHeader, clearAnchor, expand: setCount, updateVisibility,
      capture: (id) => anchor.capture(dom.visibleRow(id === undefined ? null : dom.findPrompt(id))),
      observeAnchor: (top) => anchor.observe(top),
      beforePrepend: () => { if (scrollRef.current) anchor.beforePrepend(scrollRef.current); },
      returnToLive: jumpToBottom,
    }, motion, dom.spring);
    return {
      motion, anchor, destinations, scroll, layout: new MessageLayout(), touch: new ViewportTouch(),
      jumpToUserPrompt: (id: string) => destinations.jump(id, current.current.latestMessages, current.current.navigation),
      jumpToBottom,
      disclosure: (target: Element) => anchor.capture(dom.disclosure(target)),
      resize() {
        dom.refreshTail();
        motion.invalidateGeometry();
        updateVisibility();
      },
      reconcile() {
        visibility = "observing";
        try {
          anchor.reconcile(scrollRef.current);
          motion.reconcileObservedGeometry();
        } finally { visibility = null; }
        updateVisibility();
      },
    };
  });
  const { destinations, motion, scroll, touch, anchor, layout, jumpToUserPrompt, jumpToBottom } = controllers;

  useLayoutEffect(() => {
    if (retainedHistorySlotKey && !dom.slot) resetHeader();
  }, [dom, retainedHistorySlotKey, resetHeader, visibleMessages]);
  useLayoutEffect(() => {
    if (navigation?.target) return destinations.target(navigation.target, messages);
  }, [destinations, navigation?.target]);
  useEffect(() => {
    if (submittedPromptTurnId) navigation?.latest();
  }, [submittedPromptTurnId, navigation?.latest]);
  useImperativeHandle(ref, () => ({ jumpToUserPrompt, cancelAutoScroll: scroll.yieldToUser }), [jumpToUserPrompt, scroll]);
  const keyboardInsetBottom = useKeyboardInset(composerDockRef);

  useLayoutEffect(() => {
    if (!destinations.changeConversation(identity, fromWelcome)) return;
    touch.clear();
    scroll.reset();
    resetHeader();
    dom.setLatest(null);
    dom.promptSpaceRef.current?.style.removeProperty("height");
    motion.reset();
    setCanJumpToBottom(false);
    setShowHistoryExhausted(false);
    setCount(INITIAL_HISTORY_WINDOW);
    dom.transition.exit();
  }, [destinations, dom, fromWelcome, hasMessages, identity, motion, resetHeader, scroll, setShowHistoryExhausted, touch]);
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
  }, [anchor, dom, loadingOlder, historySlotCompleted, historyExhausted, resetHeader, setShowHistoryExhausted]);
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
  useLayoutEffect(() => {
    if (conversationReady) dom.transition.enter();
  }, [conversationReady, dom, hasMessages]);
  useLayoutEffect(() => {
    dom.invalidateTail();
    if (layout.commit(visibleMessages, isStreaming, composer) || !hasMessages || typeof ResizeObserver === "undefined") {
      motion.invalidateGeometry();
    }
  }, [composer, dom, hasMessages, isStreaming, layout, motion, visibleMessages]);
  useEffect(() => () => {
    dom.transition.cancel();
    dom.spring.reset();
    motion.dispose();
  }, [dom, motion]);
  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(controllers.reconcile);
    if (observer) {
      for (const node of [el, dom.contentRef.current, messageRegionRef.current ?? dom.emptyStateRef.current,
        dom.messageContentRef.current, dom.endGapRef.current, composerDockRef.current]) {
        if (node) observer.observe(node);
      }
      motion.invalidateGeometry();
    } else controllers.reconcile();
    window.addEventListener("resize", controllers.resize);
    return () => {
      observer?.disconnect();
      window.removeEventListener("resize", controllers.resize);
    };
  }, [composerDockRef, controllers, dom, hasMessages, messageRegionRef, messagesKey, motion, scrollRef]);
  useViewportInput(scrollRef, hasMessages, scroll, touch, controllers.disclosure);

  return {
    dom, motion, scroll, jumpToUserPrompt, jumpToBottom, hasMessages, messages, visibleMessages, isStreaming, activeTurnId,
    canJumpToBottom, composerDockHeight, keyboardInsetBottom, hasVerticalOverflow, atHistoryTop, historyPhase,
    retainedHistorySlotKey, historySlotCompleted, historyExhausted, showHistoryExhausted, loadingOlder, olderError,
    historyUnknown: hasMoreBefore === null, railUserIds,
    hiddenUserMessageCount: (history?.userMessageOffset ?? userMessageOffset) + hiddenUsers,
    visibleForkBoundaryMessageCount: boundary !== null && boundary > hiddenMessageCount ? boundary - hiddenMessageCount : null,
  };
}
