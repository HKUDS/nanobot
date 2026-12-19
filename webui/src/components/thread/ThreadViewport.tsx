import {
  forwardRef,
  type ReactNode,
  useCallback,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { ArrowDown } from "@/icons";
import { m } from "motion/react";
import { useTranslation } from "react-i18next";
import { useMediaQuery } from "@/hooks/useMediaQuery";

import { useMessageEditing } from "@/components/thread/MessageEditing";
import { PromptRail } from "@/components/thread/PromptRail";
import { matchHistoryRow, type HistoryRowIdentity } from "@/components/thread/history-row-identity";
import type { QuoteSelection } from "./AssistantSelectionAction";
import { ThreadMessages } from "@/components/thread/ThreadMessages";
import { DiagramScope } from "@/components/markdown-diagrams/context";
import { DiffViewportContext } from "./activity/DiffViewportContext";
import { ThreadHistoryStatus } from "@/components/thread/ThreadHistoryStatus";
import { HeroThemeScene } from "@/components/thread/HeroThemeScene";
import { isActivityWindowMember } from "@/lib/activity-timeline";
import { ThreadCameraController } from "@/components/thread/thread-camera";
import { HISTORY_HOLD_PX, ThreadHistorySpring, type HistoryRevealPhase } from "@/components/thread/thread-history-spring";
import {
  ThreadMotionCoordinator,
  type ThreadMotionGeometry,
} from "@/components/thread/thread-motion";
import { Button } from "@/components/ui/button";
import { MOTION_SPRINGS } from "@/components/ui/motion-presets";
import { useMotionAllowed } from "@/components/ui/motion-primitives";
import {
  cachedUserPromptAnchors,
  findPromptElement,
  promptTop,
  type PromptAnchor,
  type PromptAnchorCache,
} from "@/components/thread/promptNavigation";
import { useLiquidGlass } from "@/lib/liquid-glass";
import { cn } from "@/lib/utils";
import { Scrollbar } from "@/components/ui/scrollbar";
import type { PromptHistoryNavigation } from "@/hooks/usePromptHistory";
import type { CliAppInfo, McpPresetInfo, RetryStatus, SlashCommand, UIMessage } from "@/lib/types";

export interface ThreadViewportHandle {
  jumpToUserPrompt: (promptId: string) => void;
  cancelAutoScroll: () => void;
}

interface ThreadViewportProps {
  messages: UIMessage[];
  navigation?: PromptHistoryNavigation;
  temporary?: boolean;
  isStreaming: boolean;
  /** Optimistic or canonical start time for the active turn, in unix seconds. */
  runStartedAt?: number | null;
  retryStatus?: RetryStatus | null;
  composer?: ReactNode;
  toastViewport?: ReactNode;
  onComposerLayoutChange?: () => void;
  navigationFrame?: HTMLElement | null;
  emptyState?: ReactNode;
  initialLoading?: boolean;
  initialError?: string | null;
  onRetryInitial?: () => void;
  activeTurnId?: string | null;
  submittedPromptTurnId?: string | null;
  conversationKey?: string | null;
  /** Override when message ownership changes after the selected conversation. */
  messagesKey?: string | null;
  fromWelcome?: boolean;
  conversationReady?: boolean;
  showScrollToBottomButton?: boolean;
  cliApps?: CliAppInfo[];
  mcpPresets?: McpPresetInfo[];
  slashCommands?: SlashCommand[];
  forkBoundaryMessageCount?: number | null;
  hasMoreBefore?: boolean | null;
  loadingOlder?: boolean;
  olderError?: string | null;
  userMessageOffset?: number;
  onLoadOlder?: () => Promise<void> | void;
  traceDetailScope?: string | null;
  onLoadTraceDetails?: (refs: string[]) => void | Promise<void>;
  onOpenFilePreview?: (path: string) => void;
  onForkFromMessage?: (beforeUserIndex: number) => void;
  quotedUnits?: ReadonlySet<string>;
  onQuoteSelection?: QuoteSelection;
}

const NEAR_BOTTOM_PX = 48;
const HISTORY_PREFETCH_MIN_PX = 160;
const HISTORY_PREFETCH_MAX_PX = 480;
const DEFAULT_SCROLL_BUTTON_BOTTOM_PX = 192;
const EXTERNAL_COMPOSER_SCROLL_BUTTON_BOTTOM_PX = 16;
const SCROLL_BUTTON_COMPOSER_GAP_PX = 16;
const SOFT_KEYBOARD_MIN_INSET_PX = 80;
const SESSION_HANDOFF_EXIT_DURATION_MS = 80;
const SESSION_HANDOFF_ENTER_DURATION_MS = 140;
const SESSION_HANDOFF_OPACITY = 0.82;
export const INITIAL_HISTORY_WINDOW = 120;
export const HISTORY_WINDOW_INCREMENT = 120;
const EMPTY_PROMPTS: PromptAnchor[] = [];

interface HistoryScrollAnchor {
  identity: HistoryRowIdentity;
  offsetTop: number;
  scrollTop: number;
}

const THREAD_DISPLAY_UNIT_SELECTOR = "[data-thread-display-unit]";

function findNavigationElement(scroller: HTMLElement, id: string): HTMLElement | null {
  const hit = scroller.querySelector<HTMLElement>("[data-search-hit-id]");
  return hit?.dataset.searchHitId === id ? hit : findPromptElement(scroller, id);
}

function promptTopInset(scroller: HTMLElement): number {
  const raw = scroller.style.scrollPaddingTop || getComputedStyle(scroller).scrollPaddingTop;
  const padding = Number.parseFloat(raw);
  return Number.isFinite(padding) ? padding : 0;
}

// Opening or following a thread should show its answer, not scroll into the
// extra room reserved for someone who wants to align the question manually.
function contentEndTop(scroller: HTMLElement, end: HTMLElement | null): number {
  const height = end?.offsetParent === scroller ? end.offsetTop + end.offsetHeight : scroller.scrollHeight;
  return Math.max(0, height - scroller.clientHeight);
}

function historyPrefetchDistance(scroller: HTMLElement): number {
  return Math.min(
    HISTORY_PREFETCH_MAX_PX,
    Math.max(HISTORY_PREFETCH_MIN_PX, scroller.clientHeight / 2),
  );
}

function visibleHistoryUnit(
  content: HTMLElement,
  viewport: DOMRect,
): HTMLElement | null {
  // Scroll is a hot path. Hit-testing keeps the common case O(1) instead of
  // forcing layout for every mounted message while the trackpad is moving.
  if (typeof document.elementsFromPoint === "function" && viewport.height > 0) {
    const contentBounds = content.getBoundingClientRect();
    const left = Math.max(viewport.left, contentBounds.left);
    const right = Math.min(viewport.right, contentBounds.right);
    const x = left + Math.max(0, right - left) / 2;
    const offsets = [1, Math.min(32, viewport.height / 3), viewport.height / 2];
    for (const offset of offsets) {
      for (const target of document.elementsFromPoint(x, viewport.top + offset)) {
        const unit = target instanceof Element
          ? target.closest<HTMLElement>(THREAD_DISPLAY_UNIT_SELECTOR)
          : null;
        if (unit && content.contains(unit)) return unit;
      }
    }
  }

  // Deterministic fallback for pre-layout states, tests, and older browsers.
  const units = Array.from(
    content.querySelectorAll<HTMLElement>(THREAD_DISPLAY_UNIT_SELECTOR),
  );
  return units.find((unit) => {
    const bounds = unit.getBoundingClientRect();
    return bounds.bottom > viewport.top && bounds.top < viewport.bottom;
  }) ?? units[0] ?? null;
}

export function windowMessages(messages: UIMessage[], visibleCount: number): UIMessage[] {
  if (messages.length <= visibleCount) return messages;
  let start = Math.max(0, messages.length - visibleCount);
  while (
    start > 0
    && isActivityWindowMember(messages[start])
    && isActivityWindowMember(messages[start - 1])
  ) {
    start -= 1;
  }
  return messages.slice(start);
}

function isKeyboardEditableElement(element: Element | null): element is HTMLElement {
  if (!(element instanceof HTMLElement)) return false;
  if (element.isContentEditable) return true;
  if (element instanceof HTMLTextAreaElement) return true;
  if (!(element instanceof HTMLInputElement)) return false;
  return ![
    "button",
    "checkbox",
    "color",
    "file",
    "hidden",
    "image",
    "radio",
    "range",
    "reset",
    "submit",
  ].includes(element.type);
}

function isThreadDisclosureTarget(target: EventTarget | null): boolean {
  return target instanceof Element
    && target.closest("[data-thread-disclosure]") !== null;
}

function isKeyboardControl(element: Element | null): boolean {
  return element instanceof HTMLElement
    && element.closest(
      "button, a[href], select, [role='button'], [role='menuitem'], [role='option']",
    ) !== null;
}

type ThreadScrollDirection = "backward" | "forward";

const KEYBOARD_SCROLL_DIRECTIONS: Readonly<
  Partial<Record<string, ThreadScrollDirection>>
> = {
  ArrowUp: "backward",
  PageUp: "backward",
  Home: "backward",
  ArrowDown: "forward",
  PageDown: "forward",
  End: "forward",
};

function directionFromDelta(deltaY: number): ThreadScrollDirection | null {
  return deltaY < 0 ? "backward" : deltaY > 0 ? "forward" : null;
}

function keyboardScrollDirection(
  event: KeyboardEvent,
): ThreadScrollDirection | null {
  if (event.key === " ") {
    return event.shiftKey ? "backward" : "forward";
  }
  return KEYBOARD_SCROLL_DIRECTIONS[event.key] ?? null;
}

function canScrollInDirection(
  element: HTMLElement,
  direction: ThreadScrollDirection | null,
): boolean {
  switch (direction) {
    case "backward":
      return element.scrollTop > 0;
    case "forward":
      return (
        element.scrollTop
        < Math.max(0, element.scrollHeight - element.clientHeight)
      );
    default:
      return false;
  }
}

function hasNestedVerticalScroller(
  target: EventTarget | null,
  boundary: HTMLElement,
  direction: ThreadScrollDirection | null,
): boolean {
  if (!direction) return false;
  let node = target instanceof Element ? target : target instanceof Node ? target.parentElement : null;
  for (; node && node !== boundary && boundary.contains(node); node = node.parentElement) {
    if (!(node instanceof HTMLElement)) continue;
    const style = getComputedStyle(node);
    if (!/(auto|scroll|overlay)/.test(style.overflowY)) continue;
    const overscrollY = style.overscrollBehaviorY || style.overscrollBehavior?.trim().split(/\s+/).at(-1);
    if (overscrollY === "contain" || overscrollY === "none") return true;
    const maxScroll = node.scrollHeight - node.clientHeight;
    if (maxScroll > 1 && (direction === "backward" ? node.scrollTop > 0.5 : maxScroll - node.scrollTop > 1)) {
      return true;
    }
  }
  return false;
}

function readSoftKeyboardInsetBottom(container: HTMLElement | null): number {
  // The touch App shell already fits the visual viewport, including portaled
  // composers. Keep the existing local inset only for unfitted/native layouts.
  if (container?.closest("#root.visual-viewport")) return 0;
  const viewport = window.visualViewport;
  if (!viewport) return 0;
  const active = document.activeElement;
  if (!isKeyboardEditableElement(active) || !container?.contains(active)) return 0;
  const layoutHeight = window.innerHeight || document.documentElement.clientHeight;
  const inset = layoutHeight - viewport.height - viewport.offsetTop;
  return inset >= SOFT_KEYBOARD_MIN_INSET_PX ? Math.ceil(inset) : 0;
}

function setHistoryPresentation(
  scroller: HTMLDivElement | null,
  status: HTMLDivElement | null,
  slot: HTMLDivElement | null,
  distance: number,
): void {
  // A retained inline slot replaces the same amount of presentation travel.
  const travel = distance - (slot ? HISTORY_HOLD_PX : 0);
  if (scroller) scroller.style.transform = travel ? `translateY(${travel}px)` : "";
  status?.style.setProperty("--history-pull", `${distance}px`);
}

export const ThreadViewport = forwardRef<ThreadViewportHandle, ThreadViewportProps>(function ThreadViewport({
  messages: latestMessages,
  navigation,
  temporary = false,
  isStreaming: liveStreaming,
  runStartedAt = null,
  retryStatus = null,
  composer,
  toastViewport,
  onComposerLayoutChange,
  navigationFrame,
  emptyState,
  initialLoading = false,
  initialError = null,
  onRetryInitial,
  activeTurnId: liveTurnId = null,
  submittedPromptTurnId = null,
  conversationKey = null,
  messagesKey = conversationKey,
  fromWelcome = false,
  conversationReady = true,
  showScrollToBottomButton = true,
  cliApps = [],
  mcpPresets = [],
  slashCommands = [],
  forkBoundaryMessageCount: latestForkBoundary = null,
  hasMoreBefore: latestHasMoreBefore = false,
  loadingOlder: latestLoadingOlder = false,
  olderError: latestOlderError = null,
  userMessageOffset: latestUserOffset = 0,
  onLoadOlder: loadLatestOlder,
  traceDetailScope = null,
  onLoadTraceDetails,
  onOpenFilePreview,
  onForkFromMessage,
  quotedUnits,
  onQuoteSelection,
}, ref) {
  const { t, i18n } = useTranslation();
  const smallScreen = useMediaQuery("(max-width: 767px)");
  const historyWindow = navigation?.window;
  const messages = historyWindow?.messages ?? latestMessages;
  const isStreaming = !historyWindow && liveStreaming;
  const activeTurnId = historyWindow ? null : liveTurnId;
  const forkBoundaryMessageCount = historyWindow ? historyWindow.forkBoundaryMessageCount : latestForkBoundary;
  const hasMoreBefore = historyWindow?.hasMoreBefore ?? latestHasMoreBefore;
  const loadingOlder = historyWindow ? navigation!.operation === "older" && navigation!.loading : latestLoadingOlder;
  const olderError = historyWindow ? navigation!.operation === "older" ? navigation!.error : null : latestOlderError;
  const userMessageOffset = historyWindow?.userMessageOffset ?? latestUserOffset;
  const onLoadOlder = historyWindow ? navigation!.older : loadLatestOlder;
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const viewportFrameRef = useRef<HTMLDivElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  const messageRegionRef = useRef<HTMLDivElement | null>(null);
  const messageContentRef = useRef<HTMLDivElement>(null);
  const [historyRows] = useState(() => new WeakMap<HTMLElement, HistoryRowIdentity>());
  const diffViewport = useMemo(() => ({ scroller: messageRegionRef, content: messageContentRef }), []);
  const emptyStateRef = useRef<HTMLDivElement>(null);
  const composerDockRef = useRef<HTMLDivElement>(null);
  const composerLayoutChangeRef = useRef(onComposerLayoutChange);
  composerLayoutChangeRef.current = onComposerLayoutChange;
  const bottomRef = useRef<HTMLDivElement>(null);
  const promptSpaceRef = useRef<HTMLDivElement>(null);
  const endGapRef = useRef<HTMLDivElement>(null);
  const anchoredTurnIdRef = useRef<string | null>(null);
  const latestPromptRef = useRef<HTMLElement | null>(null);
  const openingMessagesRef = useRef<UIMessage[] | null>(null);
  const finishOpeningAfterLayoutRef = useRef(false);
  const conversationIdentity = conversationKey ?? messagesKey;
  const lastConversationKeyRef = useRef<string | null>(conversationIdentity);
  const conversationHandoffPendingRef = useRef(false);
  const conversationHandoffAnimationRef = useRef<Animation | null>(null);
  const pendingConversationScrollRef = useRef(true);
  const pendingPromptJumpRef = useRef<string | null>(null);
  const restoreScrollAfterPrependRef =
    useRef<{ height: number; top: number } | null>(null);
  const historyScrollAnchorRef = useRef<HistoryScrollAnchor | null>(null);
  const previousLoadingOlderRef = useRef(loadingOlder);
  const composerDockHeightRef = useRef(0);
  const [contentBelowViewport, setContentBelowViewport] = useState(false);
  const [navigatingToBottom, setNavigatingToBottom] = useState(false);
  const reconcilingObservedGeometryRef = useRef(false);
  const pendingVisibilityAfterJumpRef = useRef(false);
  const lastMessageRowRef = useRef<HTMLElement | null>(null);
  const lastMessageRowDirtyRef = useRef(true);
  const refreshLastMessageRow = useCallback(() => {
    const container = messageContentRef.current;
    lastMessageRowRef.current = null;
    lastMessageRowDirtyRef.current = false;
    if (!container) return;
    // Walk backwards through children first to avoid scanning the full DOM subtree on every tick.
    const walkBack = (parent: Element): HTMLElement | null => {
      for (let child = parent.lastElementChild; child; child = child.previousElementSibling) {
        if (child instanceof HTMLElement && child.classList.contains("thread-message-row")) {
          if (child.getBoundingClientRect().height > 0) return child;
          continue;
        }
        const nested = walkBack(child);
        if (nested) return nested;
      }
      return null;
    };
    lastMessageRowRef.current = walkBack(container);
  }, []);
  const ensureLastMessageRow = useCallback(() => {
    const current = lastMessageRowRef.current;
    if (lastMessageRowDirtyRef.current || !current?.isConnected || current.nextElementSibling !== null) {
      refreshLastMessageRow();
    }
  }, [refreshLastMessageRow]);
  const updateContentVisibility = useCallback(() => {
    const viewport = messageRegionRef.current;
    ensureLastMessageRow();
    const lastRow = lastMessageRowRef.current;
    setContentBelowViewport(Boolean(viewport && lastRow
      && lastRow.getBoundingClientRect().bottom > viewport.getBoundingClientRect().bottom
        - (endGapRef.current?.getBoundingClientRect().height ?? 0)));
  }, [ensureLastMessageRow]);
  const [atHistoryTop, setAtHistoryTop] = useState(false);
  const [historyPhase, setHistoryPhase] = useState<HistoryRevealPhase>("hidden");
  const historyPhaseRef = useRef(historyPhase);
  const [historySlotKey, setHistorySlotKey] = useState<string | null>(null);
  const historySlotCompleted = previousLoadingOlderRef.current && !loadingOlder && !olderError && historySlotKey !== null;
  const retainedHistorySlotKey = historySlotCompleted ? null : historySlotKey;
  const [showHistoryExhausted, setShowHistoryExhausted] = useState(false);
  const historySlotRef = useRef<HTMLDivElement | null>(null);
  const historyInputRef = useRef<"touch" | "other">("other");
  const historyTouchRef = useRef<{
    target: Node; lastY: number; startX: number; startY: number; pulling: boolean; horizontal: boolean;
  } | null>(null);
  const historyTouchTargetCleanupRef = useRef<(() => void) | null>(null);
  const clearHistoryTouchTarget = useCallback(() => {
    historyTouchTargetCleanupRef.current?.();
    historyTouchTargetCleanupRef.current = null;
  }, []);
  const historyDistanceRef = useRef(0);
  const historyStatusRef = useRef<HTMLDivElement | null>(null);
  const historySpringRef = useRef<ThreadHistorySpring | null>(null);
  if (historySpringRef.current === null) {
    historySpringRef.current = new ThreadHistorySpring({
      onPhaseChange: (phase) => {
        const previous = historyPhaseRef.current;
        historyPhaseRef.current = phase;
        setHistoryPhase(phase);
        if (phase === "hidden" && previous === "feedback") setShowHistoryExhausted(false);
      },
      onUpdate: (distance) => {
        historyDistanceRef.current = distance;
        setHistoryPresentation(messageRegionRef.current, historyStatusRef.current, historySlotRef.current, distance);
      },
    });
  }

  const setMessageRegion = useCallback((element: HTMLDivElement | null) => {
    // React can reuse this div for the empty state; release imperative styles with the ref.
    messageRegionRef.current?.style.removeProperty("transform");
    messageRegionRef.current = element;
    setHistoryPresentation(element, historyStatusRef.current, historySlotRef.current, historyDistanceRef.current);
  }, []);
  const setHistoryStatus = useCallback((element: HTMLDivElement | null) => {
    historyStatusRef.current = element;
    setHistoryPresentation(messageRegionRef.current, element, historySlotRef.current, historyDistanceRef.current);
  }, []);
  const setHistorySlot = useCallback((element: HTMLDivElement | null) => {
    historySlotRef.current = element;
    setHistoryPresentation(messageRegionRef.current, historyStatusRef.current, element, historyDistanceRef.current);
  }, []);
  const [composerDockHeight, setComposerDockHeight] = useState(0);
  const [keyboardInsetBottom, setKeyboardInsetBottom] = useState(0);
  const [hasVerticalOverflow, setHasVerticalOverflow] = useState(false);
  const [visibleMessageCount, setVisibleMessageCount] =
    useState(INITIAL_HISTORY_WINDOW);
  const threadMotionRef = useRef<ThreadMotionCoordinator | null>(null);
  if (threadMotionRef.current === null) {
    const camera = new ThreadCameraController(() => scrollRef.current, {
      onSettled: () => threadMotionRef.current?.cameraSettled(),
    });
    const baseJumpTo = camera.jumpTo.bind(camera);
    camera.jumpTo = (top: number) => {
      baseJumpTo(top);
      if (pendingVisibilityAfterJumpRef.current) {
        pendingVisibilityAfterJumpRef.current = false;
        updateContentVisibility();
      }
    };
    threadMotionRef.current = new ThreadMotionCoordinator({
      camera,
      measure: (promptId, submitted = false) => {
        const scrollEl = scrollRef.current;
        const composerDock = composerDockRef.current;
        if (!scrollEl) return null;
        const composerHeight = composerDock
          ? composerDock.getBoundingClientRect().height || composerDock.offsetHeight
          : 0;
        const inset = promptTopInset(scrollEl);
        // The last prompt stays reachable even when no send animation owns the camera.
        // This absolute spacer sets a minimum extent, not extra space after a long reply.
        const latest = latestPromptRef.current;
        const latestTop = latest ? Math.floor(Math.max(0, promptTop(scrollEl, latest) - inset)) : null;
        if (promptSpaceRef.current) {
          const nextPromptSpaceHeight = latestTop === null ? "" : `calc(100% + ${latestTop}px)`;
          if (promptSpaceRef.current.style.height !== nextPromptSpaceHeight) {
            promptSpaceRef.current.style.height = nextPromptSpaceHeight;
          }
        }
        const target = promptId && (submitted ? findPromptElement(scrollEl, promptId) : findNavigationElement(scrollEl, promptId));
        const targetTop = target === latest ? latestTop : target ? promptTop(scrollEl, target) - inset : null;
        const scrollHeight = scrollEl.scrollHeight;
        const clientHeight = scrollEl.clientHeight;
        const maxScrollTop = Math.max(0, scrollHeight - clientHeight);
        return {
          scrollTop: scrollEl.scrollTop,
          scrollHeight,
          clientHeight,
          contentEndTop: contentEndTop(scrollEl, bottomRef.current),
          composerHeight,
          promptTop: targetTop !== null
            ? Math.min(maxScrollTop, Math.max(0, targetTop))
            : null,
        };
      },
      onLatestNavigationSettled: () => {
        setNavigatingToBottom(false);
        updateContentVisibility();
      },
      onGeometry: (geometry: ThreadMotionGeometry) => {
        pendingVisibilityAfterJumpRef.current = false;
        const frameHeight = viewportFrameRef.current?.clientHeight ?? 0;
        if (finishOpeningAfterLayoutRef.current && geometry.clientHeight > 0
          && frameHeight > 0 && geometry.clientHeight <= frameHeight) {
          finishOpeningAfterLayoutRef.current = false;
          const motion = threadMotionRef.current;
          if (motion?.snapshot().mode === "follow-latest") {
            motion.jumpTo(geometry.contentEndTop);
            motion.finishOpeningLayout();
          }
        }
        if (!reconcilingObservedGeometryRef.current) {
          const mode = threadMotionRef.current?.snapshot().mode;
          const willJumpAfterGeometry = (
            (mode === "follow-latest" && geometry.contentEndTop - geometry.scrollTop > 0.5)
            || (mode === "reading-prompt" && geometry.promptTop !== null
              && Math.abs(geometry.promptTop - geometry.scrollTop) > 0.5)
          );
          if (willJumpAfterGeometry) {
            pendingVisibilityAfterJumpRef.current = true;
          } else {
            updateContentVisibility();
          }
        }
        composerLayoutChangeRef.current?.();
        if (Math.abs(composerDockHeightRef.current - geometry.composerHeight) >= 1) {
          composerDockHeightRef.current = geometry.composerHeight;
          setComposerDockHeight(geometry.composerHeight);
        }
        const nextOverflow = geometry.scrollHeight > geometry.clientHeight + 1;
        setHasVerticalOverflow((current) =>
          current === nextOverflow ? current : nextOverflow,
        );
      },
    });
  }
  const editing = useMessageEditing(messagesKey);
  const hasMessages = messages.length > 0 || !!editing?.message;
  const hasThreadLayout = hasMessages || initialLoading || Boolean(initialError);
  useLayoutEffect(() => {
    scrollRef.current = hasMessages
      ? messageRegionRef.current
      : viewportFrameRef.current;
  }, [hasMessages]);
  const visibleMessages = useMemo(
    () => windowMessages(messages, visibleMessageCount),
    [messages, visibleMessageCount],
  );
  const hiddenMessageCount = messages.length - visibleMessages.length;
  const historyUnknown = hasMoreBefore === null;
  const historyExhausted = hasMoreBefore === false && hiddenMessageCount === 0;
  const hiddenUserMessageCount =
    userMessageOffset
    + (hiddenMessageCount > 0
      ? messages.slice(0, hiddenMessageCount).filter(
        (message) => message.role === "user" && message.deliveryStatus !== "failed",
      ).length
      : 0);
  const visibleForkBoundaryMessageCount =
    forkBoundaryMessageCount !== null && forkBoundaryMessageCount > hiddenMessageCount
      ? forkBoundaryMessageCount - hiddenMessageCount
      : null;
  const hasComposer = composer !== null && composer !== undefined;
  const scrollButtonBottom =
    keyboardInsetBottom
    + (composerDockHeight > 0
      ? composerDockHeight + SCROLL_BUTTON_COMPOSER_GAP_PX
      : hasComposer
        ? DEFAULT_SCROLL_BUTTON_BOTTOM_PX
        : EXTERNAL_COMPOSER_SCROLL_BUTTON_BOTTOM_PX);
  const scrollViewportStyle =
    keyboardInsetBottom > 0 ? { bottom: keyboardInsetBottom } : undefined;

  const yieldCameraToUser = useCallback(() => {
    threadMotionRef.current?.takeUserControl();
    setNavigatingToBottom(false);
    updateContentVisibility();
  }, [updateContentVisibility]);

  const captureHistoryScrollAnchor = useCallback((preferredUnit?: HTMLElement | null) => {
    const scroller = scrollRef.current;
    const content = messageContentRef.current;
    if (!scroller || !content) {
      historyScrollAnchorRef.current = null;
      return false;
    }
    const viewport = scroller.getBoundingClientRect();
    const element = preferredUnit && content.contains(preferredUnit)
      ? preferredUnit
      : visibleHistoryUnit(content, viewport);
    const identity = element ? historyRows.get(element) : undefined;
    if (!element || !identity || (identity.sources.length === 0 && !identity.fallback)) {
      historyScrollAnchorRef.current = null;
      return false;
    }
    historyScrollAnchorRef.current = {
      identity,
      scrollTop: scroller.scrollTop,
      // Normalize out the reveal lease, even when reading above its inline slot.
      offsetTop: element.getBoundingClientRect().top - viewport.top
        - (historySlotRef.current ? HISTORY_HOLD_PX : 0),
    };
    return true;
  }, [historyRows]);

  const reconcileHistoryScrollAnchor = useCallback(() => {
    const scroller = scrollRef.current;
    const content = messageContentRef.current;
    const anchor = historyScrollAnchorRef.current;
    if (!scroller || !content || !anchor) return false;
    const maxScrollTop = Math.max(0, scroller.scrollHeight - scroller.clientHeight);
    if (Math.abs(scroller.scrollTop - Math.min(anchor.scrollTop, maxScrollTop)) >= 0.5) {
      return captureHistoryScrollAnchor();
    }
    const element = matchHistoryRow(
      anchor.identity, content.querySelectorAll<HTMLElement>(THREAD_DISPLAY_UNIT_SELECTOR), historyRows,
    );
    if (!element) {
      historyScrollAnchorRef.current = null;
      return false;
    }

    const nextOffset =
      element.getBoundingClientRect().top
      - scroller.getBoundingClientRect().top
      - (historySlotRef.current ? HISTORY_HOLD_PX : 0);
    const delta = nextOffset - anchor.offsetTop;
    if (Math.abs(delta) < 0.5) return true;
    const requestedTop = scroller.scrollTop + delta;
    const nextTop = Math.min(maxScrollTop, Math.max(0, requestedTop));
    threadMotionRef.current?.jumpTo(nextTop);
    anchor.scrollTop = scroller.scrollTop;
    // A clamped layout is the new reading position, not space owed by a later prepend.
    anchor.offsetTop += requestedTop - nextTop;
    return true;
  }, [captureHistoryScrollAnchor, historyRows]);

  const resetHistoryHeader = useCallback(() => {
    setHistorySlotKey(null);
    historySpringRef.current?.reset();
  }, []);

  const holdHistoryHeader = useCallback(() => {
    // A request at a new boundary supersedes the old slot. Mid-page retry
    // keeps its original boundary, never a hit-tested answer or activity row.
    if (!historySlotRef.current || (scrollRef.current && scrollRef.current.scrollTop <= 1)) {
      const unit = messageContentRef.current?.querySelector<HTMLElement>(THREAD_DISPLAY_UNIT_SELECTOR);
      if (unit?.dataset.threadDisplayUnit) setHistorySlotKey(unit.dataset.threadDisplayUnit);
    }
    historySpringRef.current?.hold();
  }, []);

  useLayoutEffect(() => {
    // Replaced history windows cannot retain a slot for an unmounted boundary.
    if (retainedHistorySlotKey && !historySlotRef.current) resetHistoryHeader();
  }, [retainedHistorySlotKey, resetHistoryHeader, visibleMessages]);

  const scrollToBottomNow = useCallback((smooth = false) => {
    historyScrollAnchorRef.current = null;
    resetHistoryHeader();
    const el = scrollRef.current;
    const marker = bottomRef.current;
    const behavior: ScrollBehavior = smooth ? "smooth" : "auto";
    if (el) {
      const top = contentEndTop(el, marker);
      if (smooth) {
        const result = threadMotionRef.current?.navigateLatestTo(top);
        setNavigatingToBottom(result === "started" || result === "retargeted");
      } else {
        threadMotionRef.current?.jumpTo(top);
      }
    } else if (marker) {
      marker.scrollIntoView({ block: "end", behavior });
    }
  }, [resetHistoryHeader]);

  const scrollToBottom = useCallback(
    (smooth = false, options?: { force?: boolean }) => {
      const force = options?.force ?? false;
      if (!force && threadMotionRef.current?.isAutoFollowPaused()) return;
      if (!smooth) threadMotionRef.current?.resumeAutoFollow();
      scrollToBottomNow(smooth);
    },
    [scrollToBottomNow],
  );

  const loadEarlierMessages = useCallback(() => {
    if (loadingOlder || navigation?.loading) return;
    const el = scrollRef.current;
    if (el) {
      if (captureHistoryScrollAnchor()) {
        restoreScrollAfterPrependRef.current = null;
      } else {
        restoreScrollAfterPrependRef.current = {
          height: el.scrollHeight,
          top: el.scrollTop,
        };
      }
    }
    threadMotionRef.current?.takeUserControl();
    if (hiddenMessageCount > 0) {
      setVisibleMessageCount((count) =>
        Math.min(messages.length, count + HISTORY_WINDOW_INCREMENT),
      );
      return;
    }
    if (hasMoreBefore && onLoadOlder) {
      holdHistoryHeader();
      setVisibleMessageCount((count) => count + HISTORY_WINDOW_INCREMENT);
      void onLoadOlder();
    }
  }, [
    captureHistoryScrollAnchor,
    hasMoreBefore,
    hiddenMessageCount,
    holdHistoryHeader,
    loadingOlder,
    messages.length,
    navigation?.loading,
    onLoadOlder,
  ]);

  const maybeLoadEarlierFromScroll = useCallback(() => {
    const el = scrollRef.current;
    if (!el || !hasMessages || pendingConversationScrollRef.current || pendingPromptJumpRef.current) return;
    if (!threadMotionRef.current?.isBrowsingHistory()) return;
    if (el.scrollTop > historyPrefetchDistance(el)) return;
    if (hiddenMessageCount <= 0 && (historyInputRef.current === "touch" || el.scrollTop > 1)) return;
    if (hiddenMessageCount <= 0 && (!hasMoreBefore || olderError)) return;
    loadEarlierMessages();
  }, [hasMessages, hasMoreBefore, hiddenMessageCount, loadEarlierMessages, olderError]);

  const navigateToVisiblePrompt = useCallback((promptId: string) => {
    const scrollEl = scrollRef.current;
    const prompt = scrollEl ? findNavigationElement(scrollEl, promptId) : null;
    if (!scrollEl || !prompt) return false;
    historyScrollAnchorRef.current = null;
    resetHistoryHeader();
    threadMotionRef.current?.navigateHistoryToPrompt(promptId);
    return true;
  }, [resetHistoryHeader]);

  const promptJumpStateRef = useRef({
    historyWindow,
    latestMessages,
    messages,
    navigation,
  });
  promptJumpStateRef.current = {
    historyWindow,
    latestMessages,
    messages,
    navigation,
  };

  const jumpToUserPrompt = useCallback((promptId: string) => {
    const {
      historyWindow: currentHistoryWindow,
      latestMessages: currentLatestMessages,
      messages: currentMessages,
      navigation: currentNavigation,
    } = promptJumpStateRef.current;
    // A local destination also supersedes an in-flight remote jump.
    currentNavigation?.cancel();
    pendingPromptJumpRef.current = null;
    if (navigateToVisiblePrompt(promptId)) return;
    if (currentNavigation?.prompts.some((prompt) => prompt.id === promptId && prompt.cursor)) {
      threadMotionRef.current?.takeUserControl();
      currentNavigation.jump(promptId);
      return;
    }
    const localMessages = currentHistoryWindow ? currentLatestMessages : currentMessages;
    const index = localMessages.findIndex((message) => message.id === promptId);
    if (index < 0) return;
    if (currentHistoryWindow) currentNavigation?.latest();
    threadMotionRef.current?.takeUserControl();
    pendingPromptJumpRef.current = promptId;
    setVisibleMessageCount((count) => Math.max(count, localMessages.length - index));
  }, [navigateToVisiblePrompt]);

  const fallbackPromptAnchorCacheRef = useRef<PromptAnchorCache | null>(null);
  const suppliedPrompts = navigation?.prompts;
  const fallbackLocale = i18n.resolvedLanguage || i18n.language;
  const fallbackPrompts = useMemo(
    () => (suppliedPrompts ? EMPTY_PROMPTS : cachedUserPromptAnchors(fallbackPromptAnchorCacheRef, messages, fallbackLocale)),
    [fallbackLocale, messages, suppliedPrompts],
  );
  const railPrompts = suppliedPrompts ?? fallbackPrompts;
  // Assistant token updates do not change which user elements need observation.
  const railUserIds = useMemo(() => {
    let ids = "";
    for (let index = 0; index < messages.length; index += 1) {
      const message = messages[index];
      if (message.role === "user") {
        ids = ids ? `${ids}\n${message.id}` : message.id;
      }
    }
    return ids;
  }, [messages]);

  useLayoutEffect(() => {
    if (!navigation?.target) return;
    historyScrollAnchorRef.current = null;
    restoreScrollAfterPrependRef.current = null;
    pendingConversationScrollRef.current = false;
    const { id } = navigation.target;
    pendingPromptJumpRef.current = id;
    threadMotionRef.current?.takeUserControl();
    let start = messages.findIndex((message) => message.id === id);
    if (navigation.target.search && messages[start]?.role === "assistant") {
      // Folded answers are projected *after* windowing. Keep the selected turn
      // intact rather than starting its bubble halfway through an answer.
      const turn = messages[start].turnId;
      while (start > 0 && messages[start - 1].role !== "user"
        && !(turn && messages[start - 1].turnId && messages[start - 1].turnId !== turn)) start--;
    }
    setVisibleMessageCount(Math.max(INITIAL_HISTORY_WINDOW, messages.length - Math.max(0, start)));
    return () => { if (pendingPromptJumpRef.current === id) pendingPromptJumpRef.current = null; };
  }, [navigation?.target]);

  useEffect(() => {
    if (submittedPromptTurnId) navigation?.latest();
  }, [submittedPromptTurnId, navigation?.latest]);

  const cancelAutoScroll = useCallback(() => {
    threadMotionRef.current?.takeUserControl();
    setNavigatingToBottom(false);
    updateContentVisibility();
  }, [updateContentVisibility]);

  useImperativeHandle(
    ref,
    () => ({
      jumpToUserPrompt,
      cancelAutoScroll,
    }),
    [cancelAutoScroll, jumpToUserPrompt],
  );

  useLayoutEffect(() => {
    const updateKeyboardInset = () => {
      const next = readSoftKeyboardInsetBottom(composerDockRef.current);
      setKeyboardInsetBottom((current) =>
        Math.abs(current - next) < 1 ? current : next,
      );
    };
    updateKeyboardInset();
    const viewport = window.visualViewport;
    viewport?.addEventListener("resize", updateKeyboardInset);
    viewport?.addEventListener("scroll", updateKeyboardInset);
    window.addEventListener("resize", updateKeyboardInset);
    document.addEventListener("focusin", updateKeyboardInset);
    document.addEventListener("focusout", updateKeyboardInset);
    return () => {
      viewport?.removeEventListener("resize", updateKeyboardInset);
      viewport?.removeEventListener("scroll", updateKeyboardInset);
      window.removeEventListener("resize", updateKeyboardInset);
      document.removeEventListener("focusin", updateKeyboardInset);
      document.removeEventListener("focusout", updateKeyboardInset);
    };
  }, []);

  useLayoutEffect(() => {
    if (lastConversationKeyRef.current === conversationIdentity) return;
    // Assigning the first prompt a chat ID is not a conversation switch.
    const adoptingPrompt = fromWelcome && lastConversationKeyRef.current === null;
    lastConversationKeyRef.current = conversationIdentity;
    if (adoptingPrompt) return;
    clearHistoryTouchTarget();
    historyTouchRef.current = null;
    historyInputRef.current = "other";
    resetHistoryHeader();
    conversationHandoffAnimationRef.current?.cancel();
    conversationHandoffAnimationRef.current = null;
    conversationHandoffPendingRef.current = true;
    pendingConversationScrollRef.current = true;
    historyScrollAnchorRef.current = null;
    restoreScrollAfterPrependRef.current = null;
    anchoredTurnIdRef.current = null;
    latestPromptRef.current = null;
    openingMessagesRef.current = null;
    finishOpeningAfterLayoutRef.current = false;
    promptSpaceRef.current?.style.removeProperty("height");
    threadMotionRef.current?.reset();
    setNavigatingToBottom(false);
    setShowHistoryExhausted(false);
    setVisibleMessageCount(INITIAL_HISTORY_WINDOW);

    const surface = hasMessages ? messageRegionRef.current : emptyStateRef.current;
    const reduceMotion = typeof window.matchMedia === "function"
      && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    if (!surface || reduceMotion || typeof surface.animate !== "function") return;
    conversationHandoffAnimationRef.current = surface.animate(
      [{ opacity: 1 }, { opacity: SESSION_HANDOFF_OPACITY }],
      {
        duration: SESSION_HANDOFF_EXIT_DURATION_MS,
        easing: "cubic-bezier(0.2, 0, 0, 1)",
        fill: "forwards",
      },
    );
  }, [clearHistoryTouchTarget, conversationIdentity, fromWelcome, hasMessages, resetHistoryHeader]);

  const latestPromptId = useMemo(() => {
    // A detached search/history window is not the end of the conversation.
    if (!conversationReady || historyWindow) return null;
    for (let i = visibleMessages.length - 1; i >= 0; i -= 1) {
      const message = visibleMessages[i];
      if (message.role === "user" && message.deliveryStatus !== "failed") {
        return message.id;
      }
    }
    return null;
  }, [conversationReady, historyWindow, visibleMessages]);

  useLayoutEffect(() => {
    if (!latestPromptId || !messageRegionRef.current) {
      latestPromptRef.current = null;
      return;
    }
    if (
      latestPromptRef.current?.isConnected
      && latestPromptRef.current.dataset.userPromptId === latestPromptId
    ) {
      return;
    }
    latestPromptRef.current = findPromptElement(messageRegionRef.current, latestPromptId);
  }, [latestPromptId, conversationIdentity, hasMessages]);

  useLayoutEffect(() => {
    if (!conversationReady) {
      threadMotionRef.current?.reset();
      return;
    }
    if (openingMessagesRef.current && openingMessagesRef.current !== messages) {
      openingMessagesRef.current = null;
      const frameHeight = viewportFrameRef.current?.clientHeight ?? 0;
      const scrollHeight = scrollRef.current?.clientHeight ?? 0;
      // The grid can briefly size the scrollport to the full transcript while
      // transitioning from the welcome layout. Wait for usable geometry before
      // ending the initial tail placement, even if a new message arrives first.
      if (frameHeight > 0 && scrollHeight > frameHeight) {
        finishOpeningAfterLayoutRef.current = true;
      } else {
        threadMotionRef.current?.finishOpeningLayout();
      }
    }
    threadMotionRef.current?.updateTurn(activeTurnId);
    const turnId = submittedPromptTurnId ?? anchoredTurnIdRef.current;
    const prompt = turnId ? messages.find((message) => message.role === "user" && message.turnId === turnId) : null;
    if (submittedPromptTurnId && prompt && anchoredTurnIdRef.current !== submittedPromptTurnId) {
      anchoredTurnIdRef.current = submittedPromptTurnId;
      historyScrollAnchorRef.current = null;
      restoreScrollAfterPrependRef.current = null;
      pendingConversationScrollRef.current = false;
      finishOpeningAfterLayoutRef.current = false;
      resetHistoryHeader();
      threadMotionRef.current?.anchorSubmittedPrompt(prompt.id);
    } else if (prompt && anchoredTurnIdRef.current === turnId) {
      threadMotionRef.current?.updateSubmittedPromptId(prompt.id);
    }
  }, [activeTurnId, conversationReady, messages, resetHistoryHeader, submittedPromptTurnId]);

  useLayoutEffect(() => {
    const wasLoading = previousLoadingOlderRef.current;
    previousLoadingOlderRef.current = loadingOlder;
    if (!wasLoading || loadingOlder || olderError || !historySlotKey) return;
    // The completed render already removed the slot. Rebase the saved anchor
    // by its live presentation travel before the single final-geometry read.
    const anchor = historyScrollAnchorRef.current;
    if (anchor) anchor.offsetTop += historyDistanceRef.current;
    setShowHistoryExhausted(historyExhausted);
    resetHistoryHeader();
  }, [loadingOlder, olderError, historySlotKey, historyExhausted, resetHistoryHeader]);

  const lastVisibleBoundaryRef = useRef<{ firstId: string | null; length: number; lastId: string | null } | null>(null);
  useLayoutEffect(() => {
    const firstId = visibleMessages[0]?.id ?? null;
    const lastMessage = visibleMessages[visibleMessages.length - 1];
    const lastId = lastMessage?.id ?? null;
    const previousBoundary = lastVisibleBoundaryRef.current;
    lastVisibleBoundaryRef.current = { firstId, length: visibleMessages.length, lastId };
    const pending = restoreScrollAfterPrependRef.current;
    const el = scrollRef.current;
    restoreScrollAfterPrependRef.current = null;
    if (!el) return;
    // Streaming text deltas appended to the active tail message cannot shift
    // an earlier history anchor; ResizeObserver reconciles any actual upstream reflow.
    if (
      !pending
      && isStreaming
      && Boolean(lastMessage?.isStreaming)
      && previousBoundary !== null
      && previousBoundary.firstId === firstId
      && previousBoundary.length === visibleMessages.length
      && previousBoundary.lastId === lastId
    ) {
      return;
    }
    if (reconcileHistoryScrollAnchor()) return;
    if (!pending) return;
    const delta = el.scrollHeight - pending.height;
    const nextTop = Math.min(
      Math.max(0, el.scrollHeight - el.clientHeight),
      Math.max(0, pending.top + delta),
    );
    threadMotionRef.current?.jumpTo(nextTop);
  }, [isStreaming, reconcileHistoryScrollAnchor, visibleMessages, messages, loadingOlder]);

  useLayoutEffect(() => {
    const promptId = pendingPromptJumpRef.current;
    const scrollEl = scrollRef.current;
    if (!promptId || !scrollEl || !findNavigationElement(scrollEl, promptId)) return;
    const frame = window.requestAnimationFrame(() => {
      if (pendingPromptJumpRef.current === promptId && navigateToVisiblePrompt(promptId)) {
        pendingPromptJumpRef.current = null;
      }
    });
    return () => window.cancelAnimationFrame(frame);
  }, [navigateToVisiblePrompt, visibleMessages, navigation?.target]);

  useLayoutEffect(() => {
    if (!pendingConversationScrollRef.current) return;
    if (!conversationReady) return;
    if (!conversationKey) {
      pendingConversationScrollRef.current = false;
      scrollToBottom(false, { force: true });
      return;
    }
    scrollToBottom(false, { force: true });
    if (!hasMessages) return;
    pendingConversationScrollRef.current = false;
    if (activeTurnId && !submittedPromptTurnId) {
      // Let the opened transcript's lazy layout settle at the tail, but stop
      // as soon as a new message arrives or the reader takes control.
      openingMessagesRef.current = messages;
      threadMotionRef.current?.followOpeningLayout();
    }
  }, [
    activeTurnId,
    conversationKey,
    conversationReady,
    hasMessages,
    messages,
    scrollToBottom,
    submittedPromptTurnId,
  ]);

  useLayoutEffect(() => {
    // A request commits temporary space; successful completion reclaims it below.
    if (conversationReady && loadingOlder && scrollRef.current?.scrollTop === 0 && !historySlotRef.current) {
      holdHistoryHeader();
    }
  }, [conversationReady, loadingOlder, holdHistoryHeader]);

  useLayoutEffect(() => {
    if (!conversationReady || !conversationHandoffPendingRef.current) return;
    conversationHandoffPendingRef.current = false;
    conversationHandoffAnimationRef.current?.cancel();
    conversationHandoffAnimationRef.current = null;
    const surface = hasMessages ? messageRegionRef.current : emptyStateRef.current;
    const reduceMotion = typeof window.matchMedia === "function"
      && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    if (!surface || reduceMotion || typeof surface.animate !== "function") return;

    const animation = surface.animate(
      [{ opacity: SESSION_HANDOFF_OPACITY }, { opacity: 1 }],
      {
        duration: SESSION_HANDOFF_ENTER_DURATION_MS,
        easing: "cubic-bezier(0.2, 0, 0, 1)",
      },
    );
    conversationHandoffAnimationRef.current = animation;
    const clearAnimation = () => {
      if (conversationHandoffAnimationRef.current === animation) {
        conversationHandoffAnimationRef.current = null;
      }
    };
    animation.onfinish = clearAnimation;
    animation.oncancel = clearAnimation;
  }, [conversationReady, hasMessages]);

  const lastLayoutMessagesRef = useRef<{
    composer: ReactNode;
    firstId: string | null;
    length: number;
    lastId: string | null;
  } | null>(null);
  useLayoutEffect(() => {
    const firstId = visibleMessages[0]?.id ?? null;
    const lastMessage = visibleMessages[visibleMessages.length - 1];
    const lastId = lastMessage?.id ?? null;
    const previous = lastLayoutMessagesRef.current;
    lastLayoutMessagesRef.current = { composer, firstId, length: visibleMessages.length, lastId };
    lastMessageRowDirtyRef.current = true;
    // During streaming tail updates, ResizeObserver reconciles any height growth
    // after natural layout without scheduling a premature rAF measure before layout.
    const pureStreamingTailUpdate = (
      typeof ResizeObserver !== "undefined"
      && hasMessages
      && isStreaming
      && Boolean(lastMessage?.isStreaming)
      && previous !== null
      && previous.composer === composer
      && previous.firstId === firstId
      && previous.length === visibleMessages.length
      && previous.lastId === lastId
    );
    if (pureStreamingTailUpdate) return;
    threadMotionRef.current?.invalidateGeometry();
  }, [composer, hasMessages, isStreaming, visibleMessages]);

  useEffect(() => () => {
    conversationHandoffAnimationRef.current?.cancel();
    historySpringRef.current?.reset();
    threadMotionRef.current?.dispose();
  }, []);

  useLayoutEffect(() => {
    const el = scrollRef.current;
    const content = contentRef.current;
    // The flexible first grid row moves the composer during hero/thread transitions.
    const contentRegion = messageRegionRef.current ?? emptyStateRef.current;
    const messageContent = messageContentRef.current;
    const composerDock = composerDockRef.current;
    if (!el) return;

    const invalidateGeometry = () => {
      refreshLastMessageRow();
      threadMotionRef.current?.invalidateGeometry();
      updateContentVisibility();
    };
    const reconcileObservedGeometry = () => {
      pendingVisibilityAfterJumpRef.current = false;
      reconcilingObservedGeometryRef.current = true;
      try {
        reconcileHistoryScrollAnchor();
        threadMotionRef.current?.reconcileObservedGeometry();
      } finally {
        reconcilingObservedGeometryRef.current = false;
      }
      updateContentVisibility();
    };
    const observer = typeof ResizeObserver === "undefined"
      ? null
      : new ResizeObserver(reconcileObservedGeometry);
    if (observer) {
      observer.observe(el);
      if (content) observer.observe(content);
      if (contentRegion) observer.observe(contentRegion);
      if (messageContent) observer.observe(messageContent);
      if (endGapRef.current) observer.observe(endGapRef.current);
      if (composerDock) observer.observe(composerDock);
      threadMotionRef.current?.invalidateGeometry();
    } else {
      reconcileObservedGeometry();
    }
    window.addEventListener("resize", invalidateGeometry);
    return () => {
      observer?.disconnect();
      window.removeEventListener("resize", invalidateGeometry);
    };
  }, [hasMessages, messagesKey, reconcileHistoryScrollAnchor, refreshLastMessageRow, updateContentVisibility]);

  const reattachToLatest = useCallback(() => {
    navigation?.latest();
    pendingConversationScrollRef.current = true;
    setVisibleMessageCount(INITIAL_HISTORY_WINDOW);
  }, [navigation]);

  const scrollEffectDepsRef = useRef({
    captureHistoryScrollAnchor,
    reattachToLatest,
    clearHistoryTouchTarget,
    conversationReady,
    hasMessages,
    hasMoreBefore,
    hiddenMessageCount,
    loadingOlder,
    loadEarlierMessages,
    maybeLoadEarlierFromScroll,
    messageCount: messages.length,
    olderError,
    yieldCameraToUser,
    updateContentVisibility,
    historySlotKey,
    historyWindow,
    navigation,
    resetHistoryHeader,
  });
  scrollEffectDepsRef.current = {
    captureHistoryScrollAnchor,
    reattachToLatest,
    clearHistoryTouchTarget,
    conversationReady,
    hasMessages,
    hasMoreBefore,
    hiddenMessageCount,
    loadingOlder,
    loadEarlierMessages,
    maybeLoadEarlierFromScroll,
    messageCount: messages.length,
    olderError,
    yieldCameraToUser,
    updateContentVisibility,
    historySlotKey,
    historyWindow,
    navigation,
    resetHistoryHeader,
  };

  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    let lastScrollTop = el.scrollTop;

    const onScroll = (allowHistoryLoad = true) => {
      const deps = scrollEffectDepsRef.current;
      const previousScrollTop = lastScrollTop;
      lastScrollTop = el.scrollTop;
      deps.updateContentVisibility();
      setAtHistoryTop(el.scrollTop <= 1);
      if (el.scrollTop > 1) historySpringRef.current?.leaveBoundary();
      const distance = el.scrollHeight - el.scrollTop - el.clientHeight;
      const contentDistance = contentEndTop(el, bottomRef.current) - el.scrollTop;
      const near = contentDistance < NEAR_BOTTOM_PX;
      // A detached history page's bottom is not the live tail.
      const owner = threadMotionRef.current?.observeScroll(near && !deps.historyWindow) ?? "automatic";
      if (threadMotionRef.current?.snapshot().mode !== "navigating-latest") setNavigatingToBottom(false);
      if (owner === "user") {
        // Restoring the anchor also emits scroll. Keep that reading position
        // through lazy content resizing instead of selecting a prepended row.
        const anchor = historyScrollAnchorRef.current;
        if (!anchor || el.scrollTop !== anchor.scrollTop) deps.captureHistoryScrollAnchor();
        if (allowHistoryLoad) deps.maybeLoadEarlierFromScroll();
        if (allowHistoryLoad && distance < HISTORY_PREFETCH_MIN_PX
          && deps.historyWindow?.hasMoreAfter && !deps.navigation?.loading && !deps.navigation?.error) deps.navigation?.newer();
        else if (allowHistoryLoad && near && el.scrollTop > previousScrollTop
          && deps.historyWindow && !deps.historyWindow.hasMoreAfter
          && !deps.navigation?.loading && !deps.navigation?.error && !pendingPromptJumpRef.current) {
          deps.reattachToLatest();
        }
      } else if (owner === "navigation" && deps.navigation?.target?.search
        && threadMotionRef.current?.isBrowsingHistory()) {
        // The camera has landed, but offscreen rows above the hit can still resize.
        deps.captureHistoryScrollAnchor(findNavigationElement(el, deps.navigation.target.id));
      } else if (near) {
        historyScrollAnchorRef.current = null;
      }
    };

    onScroll(false);
    const handleScroll = () => onScroll(true);
    const atHistoryBoundary = () => {
      const deps = scrollEffectDepsRef.current;
      return el.scrollTop <= 1 && deps.messageCount > 0 && deps.conversationReady
        && !pendingConversationScrollRef.current && !pendingPromptJumpRef.current;
    };
    const canLoadAtTop = () => {
      const deps = scrollEffectDepsRef.current;
      return atHistoryBoundary() && !deps.loadingOlder && !deps.navigation?.loading
        && (deps.hiddenMessageCount > 0 || deps.hasMoreBefore);
    };
    const handleDirectionalInput = (
      direction: ThreadScrollDirection | null,
    ) => {
      if (!direction) return;
      const deps = scrollEffectDepsRef.current;
      if (direction === "backward" && atHistoryBoundary() && deps.hasMoreBefore === null && deps.hiddenMessageCount === 0) {
        deps.captureHistoryScrollAnchor();
        deps.yieldCameraToUser();
        return;
      }
      if (direction === "forward" && deps.historyWindow?.hasMoreAfter
        && el.scrollHeight - el.scrollTop - el.clientHeight < HISTORY_PREFETCH_MIN_PX
        && !deps.navigation?.loading) {
        deps.captureHistoryScrollAnchor();
        deps.navigation?.newer();
      } else if (direction === "forward" && deps.historyWindow && !deps.historyWindow.hasMoreAfter
        && contentEndTop(el, bottomRef.current) - el.scrollTop < NEAR_BOTTOM_PX
        && !deps.navigation?.loading && !deps.navigation?.error && !pendingPromptJumpRef.current) {
        deps.reattachToLatest();
        return;
      }
      // At the top (including a page too short to scroll), backward intent
      // produces no scroll event. It must still be able to reveal history.
      if (direction === "backward" && canLoadAtTop()) {
        deps.loadEarlierMessages();
        return;
      }
      threadMotionRef.current?.handleUserScrollIntent(
        canScrollInDirection(el, direction),
        direction === "forward" && !deps.historyWindow,
      );
      if (threadMotionRef.current?.snapshot().mode !== "navigating-latest") {
        setNavigatingToBottom(false);
        deps.updateContentVisibility();
      }
    };
    const prepareHistoryPull = () => {
      const deps = scrollEffectDepsRef.current;
      if (deps.loadingOlder || deps.navigation?.loading) return;
      const first = messageContentRef.current?.querySelector<HTMLElement>(THREAD_DISPLAY_UNIT_SELECTOR);
      // A retained header belongs to the page boundary where it was opened,
      // not to a newer boundary reached by scrolling through prepended history.
      if (deps.historySlotKey && first?.dataset.threadDisplayUnit !== deps.historySlotKey) deps.resetHistoryHeader();
    };
    const handleWheel = (event: WheelEvent) => {
      if (
        event.defaultPrevented
        || event.ctrlKey
        || Math.abs(event.deltaY) <= Math.abs(event.deltaX)
      ) {
        return;
      }
      const direction = directionFromDelta(event.deltaY);
      if (hasNestedVerticalScroller(event.target, el, direction)) return;
      const deps = scrollEffectDepsRef.current;
      historyInputRef.current = "other";
      if (atHistoryBoundary() && deps.hasMoreBefore !== null) {
        const unit = event.deltaMode === WheelEvent.DOM_DELTA_LINE ? 16
          : event.deltaMode === WheelEvent.DOM_DELTA_PAGE ? el.clientHeight : 1;
        if (event.deltaY < 0) {
          prepareHistoryPull();
          deps.yieldCameraToUser();
          setAtHistoryTop(true);
          const first = historySpringRef.current?.wheel(-event.deltaY * unit);
          if ((first || deps.olderError) && canLoadAtTop()) deps.loadEarlierMessages();
          return;
        }
      }
      handleDirectionalInput(direction);
    };
    const anchorDisclosureTarget = (target: EventTarget | null) => {
      const unit = target instanceof Element
        ? target.closest<HTMLElement>(THREAD_DISPLAY_UNIT_SELECTOR)
        : null;
      if (unit) {
        scrollEffectDepsRef.current.captureHistoryScrollAnchor(unit);
      } else {
        historyScrollAnchorRef.current = null;
      }
    };
    const handlePointerDown = (event: PointerEvent) => {
      const isDisclosure = isThreadDisclosureTarget(event.target);
      if (
        event.button === 0
        && (event.target === el || isDisclosure)
      ) {
        scrollEffectDepsRef.current.yieldCameraToUser();
        if (isDisclosure) anchorDisclosureTarget(event.target);
      }
    };
    const handleTouchCancel = () => {
      scrollEffectDepsRef.current.clearHistoryTouchTarget();
      historyTouchRef.current = null;
      historySpringRef.current?.endTouch(true);
    };
    const handleTouchStart = (event: TouchEvent) => {
      historyInputRef.current = "touch";
      const touch = event.touches[0];
      if (event.touches.length !== 1 || !touch) {
        handleTouchCancel();
        return;
      }
      scrollEffectDepsRef.current.clearHistoryTouchTarget();
      const target = event.target as Node;
      historyTouchRef.current = {
        target,
        lastY: touch.clientY,
        startX: touch.clientX,
        startY: touch.clientY,
        pulling: false,
        horizontal: false,
      };
      observeHistoryTouchTarget(target);
    };
    const handleTouchMove = (event: TouchEvent) => {
      const gesture = historyTouchRef.current;
      const touch = event.touches[0];
      if (event.touches.length !== 1) {
        handleTouchCancel();
        return;
      }
      if (!gesture || !touch || event.defaultPrevented) return;
      const deps = scrollEffectDepsRef.current;
      const delta = gesture.lastY - touch.clientY;
      gesture.lastY = touch.clientY;
      const horizontalTravel = Math.abs(touch.clientX - gesture.startX);
      const verticalTravel = Math.abs(touch.clientY - gesture.startY);
      if (!gesture.pulling && horizontalTravel > verticalTravel) gesture.horizontal = true;
      if (gesture.horizontal) return;
      const direction = directionFromDelta(delta);
      if (!gesture.pulling && hasNestedVerticalScroller(gesture.target, el, direction)) return;
      if (gesture.pulling || (atHistoryBoundary() && deps.hasMoreBefore !== null && delta < 0 && deps.hiddenMessageCount === 0)) {
        if (!gesture.pulling) {
          prepareHistoryPull();
          historySpringRef.current?.startTouch();
          gesture.pulling = true;
        }
        if (event.cancelable) event.preventDefault();
        deps.yieldCameraToUser();
        historySpringRef.current?.moveTouch(-delta);
        setAtHistoryTop(true);
        return;
      }
      handleDirectionalInput(direction);
    };
    const handleTouchEnd = () => {
      const pulling = historyTouchRef.current?.pulling;
      const deps = scrollEffectDepsRef.current;
      deps.clearHistoryTouchTarget();
      historyTouchRef.current = null;
      if (historySpringRef.current?.endTouch() && pulling && canLoadAtTop()) deps.loadEarlierMessages();
    };
    const observeHistoryTouchTarget = (target: Node) => {
      if (target === el) return;
      // Touch events remain targeted at the original node even after React replaces it.
      // Keep ordinary connected events on the existing viewport path and only forward
      // events that can no longer reach it through DOM propagation.
      const detached = (handler: (event: TouchEvent) => void) => (event: Event) => {
        if (historyTouchRef.current?.target === target && !event.composedPath().includes(el)) handler(event as TouchEvent);
      };
      const move = detached(handleTouchMove);
      const end = detached(handleTouchEnd);
      const cancel = detached(handleTouchCancel);
      target.addEventListener("touchmove", move, { passive: false });
      target.addEventListener("touchend", end, { passive: true });
      target.addEventListener("touchcancel", cancel, { passive: true });
      historyTouchTargetCleanupRef.current = () => {
        target.removeEventListener("touchmove", move);
        target.removeEventListener("touchend", end);
        target.removeEventListener("touchcancel", cancel);
      };
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (
        event.defaultPrevented
        || event.altKey
        || event.ctrlKey
        || event.metaKey
        || isKeyboardEditableElement(event.target as Element | null)
      ) {
        return;
      }
      if (
        (event.key === "Enter" || event.key === " ")
        && isThreadDisclosureTarget(event.target)
      ) {
        scrollEffectDepsRef.current.yieldCameraToUser();
        anchorDisclosureTarget(event.target);
        return;
      }
      if (isKeyboardControl(event.target as Element | null)) return;
      const direction = keyboardScrollDirection(event);
      if (hasNestedVerticalScroller(event.target, el, direction)) return;
      historyInputRef.current = "other";
      handleDirectionalInput(direction);
    };
    if (historyTouchRef.current) observeHistoryTouchTarget(historyTouchRef.current.target);
    el.addEventListener("scroll", handleScroll, { passive: true });
    el.addEventListener("wheel", handleWheel, { passive: true });
    el.addEventListener("touchstart", handleTouchStart, { passive: true });
    el.addEventListener("touchmove", handleTouchMove, { passive: false });
    el.addEventListener("touchend", handleTouchEnd, { passive: true });
    el.addEventListener("touchcancel", handleTouchCancel, { passive: true });
    el.addEventListener("pointerdown", handlePointerDown);
    el.addEventListener("keydown", handleKeyDown);
    return () => {
      scrollEffectDepsRef.current.clearHistoryTouchTarget();
      el.removeEventListener("scroll", handleScroll);
      el.removeEventListener("wheel", handleWheel);
      el.removeEventListener("touchstart", handleTouchStart);
      el.removeEventListener("touchmove", handleTouchMove);
      el.removeEventListener("touchend", handleTouchEnd);
      el.removeEventListener("touchcancel", handleTouchCancel);
      el.removeEventListener("pointerdown", handlePointerDown);
      el.removeEventListener("keydown", handleKeyDown);
    };
  }, [hasMessages]);

  const navigationStatus = navigation?.operation !== "older"
    && Boolean(navigation?.loading || (navigation?.operation !== "search" && navigation?.error));
  const showInitialHistoryStatus = !navigationStatus && historyUnknown && hasMessages && conversationReady
    && atHistoryTop && Boolean(initialLoading || initialError);
  const showHistoryStatus = !historyUnknown && !historySlotCompleted && !navigationStatus && messages.length > 0 && conversationReady
    && (atHistoryTop && (!historyExhausted || showHistoryExhausted) || historyPhase !== "hidden" || loadingOlder);
  const detachedAtTail = Boolean(historyWindow && !historyWindow.hasMoreAfter);
  const showScrollButton = showScrollToBottomButton && (historyWindow || (contentBelowViewport && !navigatingToBottom));
  const navigationAtBottom = navigation?.operation === "newer";
  const navigationBottomOffset = navigationAtBottom
    ? (showScrollButton ? scrollButtonBottom + 44 : (hasComposer ? scrollButtonBottom : 8))
    : undefined;
  const historyStatus = showHistoryStatus ? (
    <ThreadHistoryStatus
      ref={setHistoryStatus}
      loading={loadingOlder}
      error={olderError}
      exhausted={historyExhausted}
      preview={historyPhase === "feedback"}
      operation="older"
      floating={!retainedHistorySlotKey && Boolean(loadingOlder || olderError)}
      onRetry={loadEarlierMessages}
      className={!retainedHistorySlotKey && !(historyExhausted && showHistoryExhausted) ? cn("thread-history-reveal", historyPhase === "feedback" && "thread-history-feedback") : undefined}
    />
  ) : null;

  return (
    <div className="thread-viewport relative flex min-h-0 flex-1 overflow-hidden">
      {hasComposer && !hasThreadLayout ? <HeroThemeScene /> : null}
      {toastViewport}
      <div
        ref={viewportFrameRef}
        className={cn(
          "thread-viewport-frame absolute inset-0",
          hasMessages
            ? "overflow-hidden"
            : cn(
                "thread-viewport-scrollbar scroll-auto",
                "[overflow-anchor:none] [scrollbar-width:none]",
                "[&::-webkit-scrollbar]:hidden",
                hasVerticalOverflow ? "overflow-y-auto" : "overflow-hidden",
              ),
        )}
        style={scrollViewportStyle}
      >
        <div
          ref={contentRef}
          data-testid={!hasThreadLayout ? "thread-welcome-layout" : undefined}
          data-layout={hasComposer ? (hasThreadLayout ? "thread" : "hero") : "external"}
          data-inline-composer={hasComposer && hasThreadLayout ? "true" : undefined}
          style={hasComposer && hasThreadLayout ? { "--scrollbar-bottom": `${composerDockHeight}px` } as React.CSSProperties : undefined}
          className={cn(
            "thread-layout relative mx-auto grid min-h-full w-full",
            hasThreadLayout
              ? "h-full"
              : "max-w-[72rem] px-3 pb-[calc(0.75rem+env(safe-area-inset-bottom))] pt-6 sm:px-4 sm:py-12",
          )}
        >
          {hasMessages ? (
            <div
              ref={setMessageRegion}
              data-testid="thread-message-region"
              style={hasComposer && hasThreadLayout && composerDockHeight > 0 ? { scrollPaddingBottom: composerDockHeight + 16 } : undefined}
              className={cn(
                "thread-message-viewport thread-viewport-scrollbar relative col-start-1 row-start-1 flex min-h-0 min-w-0 flex-col",
                hasComposer && hasThreadLayout && "row-span-2",
                "scroll-auto justify-start overflow-x-hidden overscroll-y-none pb-0",
                "[overflow-anchor:none] [scrollbar-width:none]",
                "[&::-webkit-scrollbar]:hidden",
                hasVerticalOverflow ? "overflow-y-auto" : "overflow-hidden",
              )}
            >
              <div ref={messageContentRef} className="w-full shrink-0">
                <DiffViewportContext.Provider value={diffViewport}>
                <DiagramScope identity={conversationKey}>
                <ThreadMessages
                  editScope={messagesKey}
                  historyComplete={historyExhausted && !historyWindow?.hasMoreAfter}
                  historyRows={historyRows}
                  searchHitId={navigation?.target?.search ? navigation.target.id : undefined}
                  key={fromWelcome ? null : messagesKey}
                  messages={visibleMessages}
                  topInset
                  beforeUnit={retainedHistorySlotKey ? { key: retainedHistorySlotKey, content: (
                    <div ref={setHistorySlot} className="thread-history-slot relative" style={{ height: HISTORY_HOLD_PX }}>
                      {historyStatus}
                    </div>
                  ) } : undefined}
                  temporary={temporary}
                  isStreaming={isStreaming}
                  activeTurnId={activeTurnId}
                  runStartedAt={runStartedAt}
                  retryStatus={retryStatus}
                  hiddenUserMessageCount={hiddenUserMessageCount}
                  cliApps={cliApps}
                  mcpPresets={mcpPresets}
                  slashCommands={slashCommands}
                  forkBoundaryMessageCount={visibleForkBoundaryMessageCount}
                  traceDetailScope={traceDetailScope}
                  onLoadTraceDetails={onLoadTraceDetails}
                  onOpenFilePreview={onOpenFilePreview}
                  onForkFromMessage={onForkFromMessage}
                  quotedUnits={quotedUnits}
                  onQuoteSelection={onQuoteSelection}
                />
                </DiagramScope>
                </DiffViewportContext.Provider>
              </div>
              <div ref={promptSpaceRef} aria-hidden className="pointer-events-none absolute start-0 top-0 w-px" />
              <div
                ref={endGapRef}
                aria-hidden
                className="thread-message-end-gap shrink-0"
                style={hasComposer && hasThreadLayout && composerDockHeight > 0 ? { height: composerDockHeight + 16 } : undefined}
              />
              <div ref={bottomRef} aria-hidden className="h-px shrink-0" />
            </div>
          ) : (
            <div
              ref={emptyStateRef}
              data-testid="thread-empty-region"
              className={cn(
                "relative row-start-1 min-h-0 min-w-0 w-full",
                initialLoading
                  ? "overflow-hidden"
                  : cn("flex items-center justify-center", hasComposer && "sm:items-end sm:pb-8"),
                "thread-empty-region",
              )}
            >
              {emptyState}
            </div>
          )}

          {hasMessages && hasVerticalOverflow && <Scrollbar viewport={messageRegionRef} onInteract={yieldCameraToUser} />}
          {hasComposer ? (
            <div
              ref={composerDockRef}
              data-testid="thread-composer-dock"
              data-theme-surface
              onInputCapture={(event) => {
                if (event.target instanceof HTMLTextAreaElement) {
                  threadMotionRef.current?.handleComposerInput();
                }
              }}
              className={cn(
                "col-start-1 row-start-2 z-10 w-full",
                hasThreadLayout ? "thread-composer-dock pointer-events-none relative" : "relative self-center",
              )}
            >
              <div
                className={cn(
                  hasThreadLayout
                    ? "px-3 pb-[calc(0.25rem+env(safe-area-inset-bottom))] sm:px-4 sm:pb-[calc(0.75rem+env(safe-area-inset-bottom))]"
                    : "",
                )}
              >
                <div
                  data-testid="thread-composer-motion"
                  className="pointer-events-auto mx-auto w-full max-w-[58rem]"
                >
                  {composer}
                </div>
              </div>
            </div>
          ) : null}

          {hasComposer ? (
            <div
              aria-hidden
              className="thread-layout-spacer row-start-3 min-h-0 overflow-hidden"
            />
          ) : null}
        </div>
        {!retainedHistorySlotKey ? historyStatus : null}
        {showInitialHistoryStatus ? <ThreadHistoryStatus loading={initialLoading}
          error={initialError} floating onRetry={() => onRetryInitial?.()} /> : null}
        {navigationStatus && navigation ? <ThreadHistoryStatus
          loading={navigation.loading}
          error={navigation.error}
          operation={navigation.operation}
          placement={navigationAtBottom ? "bottom" : "top"}
          floating
          className={navigationAtBottom ? "mb-[var(--pane-composer-overlap,0px)]" : undefined}
          style={navigationBottomOffset !== undefined ? { bottom: navigationBottomOffset } : undefined}
          onRetry={navigation.retry}
        /> : null}
        {!hasMessages ? <div ref={bottomRef} aria-hidden className="h-px" /> : null}
      </div>

      {hasMessages && !smallScreen ? (
        <PromptRail
          prompts={railPrompts}
          userIds={railUserIds}
          scrollRef={scrollRef}
          navigationFrame={navigationFrame}
          onJumpToPrompt={jumpToUserPrompt}
        />
      ) : null}

      {showScrollButton ? (
        <ScrollToBottomGlassButton
          bottom={scrollButtonBottom}
          label={detachedAtTail ? t("thread.returnToLive") : t("thread.scrollToBottom")}
          showLabel={detachedAtTail}
          onClick={() => {
            if (historyWindow) {
              reattachToLatest();
            } else {
              navigation?.latest();
              scrollToBottom(true, { force: true });
            }
          }}
        />
      ) : null}
    </div>
  );
});

function ScrollToBottomGlassButton({
  bottom,
  label,
  showLabel = false,
  onClick,
}: {
  bottom: number;
  label: string;
  showLabel?: boolean;
  onClick: () => void;
}) {
  const buttonRef = useRef<HTMLButtonElement>(null);
  const motionAllowed = useMotionAllowed();
  useLiquidGlass(buttonRef, { rim: "along", refract: true });
  const button = (
    <Button
      ref={buttonRef}
      variant="ghost"
      size={showLabel ? "sm" : "icon"}
      onClick={onClick}
      className={cn(
        "liquid-glass-capsule h-9 rounded-full text-foreground/80",
        showLabel ? "gap-1.5 px-3 text-xs font-medium" : "w-9",
        "transition-[color,transform] duration-150 hover:text-foreground",
        "motion-safe:active:scale-90 motion-reduce:transition-none",
      )}
      aria-label={showLabel ? undefined : label}
    >
      <ArrowDown className={cn(showLabel ? "h-3.5 w-3.5 shrink-0" : "h-4 w-4")} aria-hidden={showLabel || undefined} />
      {showLabel ? <span>{label}</span> : null}
    </Button>
  );
  return (
    <div
      className="absolute left-1/2 z-20 mb-[var(--pane-composer-overlap,0px)] -translate-x-1/2"
      style={{ bottom }}
    >
      {motionAllowed ? (
        <m.div
          initial={{ scale: 0.85, y: 8, opacity: 0 }}
          animate={{ scale: 1, y: 0, opacity: 1 }}
          exit={{ scale: 0.85, y: 8, opacity: 0 }}
          transition={MOTION_SPRINGS.snappy}
        >
          {button}
        </m.div>
      ) : button}
    </div>
  );
}
