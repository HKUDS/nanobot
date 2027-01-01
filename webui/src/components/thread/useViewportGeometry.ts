import { useState } from "react";
import { matchHistoryRow, type HistoryRowIdentity } from "./history-row-identity";
import { findPromptElement, promptTop } from "./promptNavigation";
import { isSessionTransitionActive } from "./session-transition";
import { reducedMotionQuery } from "./thread-camera";
import { HISTORY_HOLD_PX, ThreadHistorySpring, type HistoryRevealPhase } from "./thread-history-spring";
import type { ThreadMotionGeometry } from "./thread-motion";

const UNIT = "[data-thread-display-unit]";
const SEARCH_LINE = '[data-ink="search"] rect';
type ReadingAnchor = HistoryRowIdentity & { lineOffset?: number };

function scrollInset(el: HTMLElement) {
  const padding = Number.parseFloat(el.style.scrollPaddingTop || getComputedStyle(el).scrollPaddingTop);
  return Number.isFinite(padding) ? padding : 0;
}

function visibleUnit(content: HTMLElement, viewport: DOMRect) {
  if (typeof document.elementsFromPoint === "function" && viewport.height > 0) {
    const bounds = content.getBoundingClientRect();
    const left = Math.max(viewport.left, bounds.left);
    const right = Math.min(viewport.right, bounds.right);
    const x = left + Math.max(0, right - left) / 2;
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

const divRef = () => ({ current: null as HTMLDivElement | null });

function viewportElements(setPhase: (phase: HistoryRevealPhase) => void, setSlot: (key: string | null) => void,
  setExhausted: (show: boolean) => void) {
  const scrollRef = divRef(), viewportFrameRef = divRef(), contentRef = divRef();
  const messageRegionRef = divRef(), messageContentRef = divRef(), emptyStateRef = divRef();
  const composerDockRef = divRef(), bottomRef = divRef(), promptSpaceRef = divRef(), endGapRef = divRef();
  const diffViewport = { scroller: messageRegionRef, content: messageContentRef };
  const historyRows = new WeakMap<HTMLElement, HistoryRowIdentity>();
  let latest: HTMLElement | null = null;
  let tail: HTMLElement | null = null;
  let slot: HTMLElement | null = null;
  let status: HTMLElement | null = null;
  let distance = 0;

  function present(value = distance) {
    distance = value;
    const region = messageRegionRef.current;
    const travel = distance - (slot ? HISTORY_HOLD_PX : 0);
    if (region) region.style.transform = travel ? `translateY(${travel}px)` : "";
    status?.style.setProperty("--history-pull", `${distance}px`);
  }

  function findPrompt(id: string) {
    const el = scrollRef.current;
    if (!el) return null;
    const hit = el.querySelector<HTMLElement>("[data-search-hit-id]");
    return hit?.dataset.searchHitId === id ? hit : findPromptElement(el, id);
  }

  function visibleRow(preferred?: HTMLElement | string | null) {
    const el = scrollRef.current;
    const content = messageContentRef.current;
    if (!el || !content) return null;
    const viewport = el.getBoundingClientRect();
    const target = typeof preferred === "string" ? findPrompt(preferred) : preferred;
    const element = target && content.contains(target) ? target : visibleUnit(content, viewport);
    const identity = element && historyRows.get(element);
    if (!element || !identity || (!identity.sources.length && !identity.fallback)) return null;
    const top = element.getBoundingClientRect().top;
    const line = typeof preferred === "string" && target?.querySelector(SEARCH_LINE);
    // Markdown may already have moved the match by the final scroll event. Keep its intended inset.
    const anchor = line ? { ...identity, lineOffset: line.getBoundingClientRect().top - top } : identity;
    const offsetTop = line ? scrollInset(el) : top - viewport.top - (slot ? HISTORY_HOLD_PX : 0);
    return { identity: anchor, scrollTop: el.scrollTop, offsetTop };
  }

  function offsetTop(identity: ReadingAnchor) {
    const el = scrollRef.current;
    const content = messageContentRef.current;
    if (!el || !content) return null;
    const unit = matchHistoryRow(identity, content.querySelectorAll<HTMLElement>(UNIT), historyRows);
    if (!unit) return null;
    const top = unit.getBoundingClientRect().top;
    // Preserve the last line offset after the highlight fades.
    const line = identity.lineOffset !== undefined && unit.querySelector(SEARCH_LINE);
    if (line) identity.lineOffset = line.getBoundingClientRect().top - top;
    return top + (identity.lineOffset ?? 0) - el.getBoundingClientRect().top - (slot ? HISTORY_HOLD_PX : 0);
  }

  function endHeight(el: HTMLElement) {
    const end = bottomRef.current;
    return end?.offsetParent === el ? end.offsetTop + end.offsetHeight : null;
  }

  function measure(id: string | null, submitted = false): ThreadMotionGeometry | null {
    const el = scrollRef.current;
    if (!el) return null;
    const dock = composerDockRef.current;
    const composerHeight = dock ? dock.getBoundingClientRect().height || dock.offsetHeight : 0;
    const inset = scrollInset(el);
    const latestTop = latest ? Math.floor(Math.max(0, promptTop(el, latest) - inset)) : null;
    const row = id && (submitted ? findPromptElement(el, id) : findPrompt(id));
    // Scroll to the words, but keep the message row as the stable history anchor.
    const target = row && !submitted ? row.querySelector(SEARCH_LINE) ?? row : row;
    const targetTop = target === latest ? latestTop : target ? promptTop(el, target) - inset : null;
    const { scrollTop, clientHeight } = el;
    const inFlow = endHeight(el);
    const height = inFlow ?? el.scrollHeight;
    const space = promptSpaceRef.current;
    const next = latestTop === null ? "" : `calc(100% + ${latestTop}px)`;
    if (space && space.style.height !== next) space.style.height = next;
    const scrollHeight = inFlow !== null ? Math.max(height, clientHeight + (latestTop ?? 0)) : el.scrollHeight;
    return {
      scrollTop, clientHeight, scrollHeight, composerHeight,
      contentEndTop: Math.max(0, height - clientHeight),
      promptTop: targetTop === null ? null : Math.max(0, Math.min(scrollHeight - clientHeight, targetTop)),
    };
  }

  function refreshTail() {
    tail = messageContentRef.current && lastRow(messageContentRef.current);
  }

  function contentBelow(navigating: boolean) {
    const viewport = messageRegionRef.current;
    if (!tail?.isConnected || tail.nextElementSibling !== null) refreshTail();
    return Boolean(!navigating && viewport && tail && tail.getBoundingClientRect().bottom > viewport.getBoundingClientRect().bottom
      - (endGapRef.current?.getBoundingClientRect().height ?? 0));
  }

  const firstKey = () => messageContentRef.current?.querySelector<HTMLElement>(UNIT)?.dataset.threadDisplayUnit;
  let previous: HistoryRevealPhase = "hidden";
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
    findPrompt, measure, visibleRow, contentBelow, refreshTail, present, firstKey, spring,
    transition: handoff(() => messageRegionRef.current ?? emptyStateRef.current),
    holdHeader() {
      if (!slot || (scrollRef.current && scrollRef.current.scrollTop <= 1)) {
        const key = firstKey();
        if (key) setSlot(key);
      }
      spring.hold();
    },
    resetHeader() { setSlot(null); spring.reset(); },
    offsetTop,
    endTop() {
      const el = scrollRef.current;
      return el ? Math.max(0, (endHeight(el) ?? el.scrollHeight) - el.clientHeight) : 0;
    },
    disclosure(target: Element) {
      const unit = target.closest<HTMLElement>(UNIT);
      return unit ? visibleRow(unit) : null;
    },
    get slot() { return slot; },
    get distance() { return distance; },
    invalidateTail() { tail = null; },
    setMessageRegion(el: HTMLDivElement | null) {
      messageRegionRef.current?.style.removeProperty("transform");
      messageRegionRef.current = el;
      present();
    },
    setHistorySlot(el: HTMLDivElement | null) { slot = el; present(); },
    setHistoryStatus(el: HTMLDivElement | null) { status = el; present(); },
    setLatest(id: string | null) {
      const region = messageRegionRef.current;
      if (!id || !region) latest = null;
      else if (!latest?.isConnected || latest.dataset.userPromptId !== id) latest = findPromptElement(region, id);
    },
  };
}

function handoff(surface: () => HTMLElement | null) {
  let pending = false;
  let animation: Animation | null = null;
  function animate(enter: boolean) {
    animation?.cancel();
    animation = null;
    const el = surface();
    if (!el || typeof el.animate !== "function" || isSessionTransitionActive() || reducedMotionQuery()?.matches) return;
    const next = el.animate(enter ? [{ opacity: 0.82 }, { opacity: 1 }] : [{ opacity: 1 }, { opacity: 0.82 }], {
      easing: "cubic-bezier(0.2, 0, 0, 1)",
      ...(enter ? { duration: 140 } : { duration: 80, fill: "forwards" as const }),
    });
    animation = next;
    if (enter) next.onfinish = next.oncancel = () => { if (animation === next) animation = null; };
  }
  return {
    exit() { pending = !isSessionTransitionActive(); animate(false); },
    enter() { if (pending) { pending = false; animate(true); } },
    cancel() { animation?.cancel(); },
  };
}

export function useViewportGeometry() {
  const [historyPhase, setPhase] = useState<HistoryRevealPhase>("hidden");
  const [historySlotKey, setSlotKey] = useState<string | null>(null);
  const [showHistoryExhausted, setShowHistoryExhausted] = useState(false);
  const [dom] = useState(() => viewportElements(setPhase, setSlotKey, setShowHistoryExhausted));
  return { dom, historyPhase, historySlotKey, showHistoryExhausted, setShowHistoryExhausted };
}
