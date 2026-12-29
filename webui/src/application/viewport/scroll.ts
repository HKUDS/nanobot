import type { ScrollMetrics } from "./history-anchor";
import { HISTORY_WINDOW_INCREMENT, type PromptTarget } from "./history-window";

const NEAR_BOTTOM = 48;
const PREFETCH_MIN = 160;
const PREFETCH_MAX = 480;

export interface ScrollContext {
  conversationReady: boolean;
  hasMessages: boolean;
  messageCount: number;
  hiddenMessageCount: number;
  loadingOlder: boolean;
  hasMoreBefore: boolean | null;
  olderError: string | null;
  onLoadOlder?: () => void;
  historySlotKey: string | null;
  navigation?: {
    window: { hasMoreAfter: boolean } | null;
    loading: boolean;
    error: string | null;
    newer(): void;
    target: PromptTarget | null;
  };
}

interface ScrollView {
  current(): ScrollContext;
  destinations: { readonly pending: boolean; readonly jumping: boolean };
  endTop(): number;
  firstKey(): string | undefined;
  setAtTop(value: boolean): void;
  resetHeader(): void;
  holdHeader(): void;
  capture(searchId?: string): void;
  clearAnchor(): void;
  observeAnchor(top: number): void;
  beforePrepend(): void;
  expand(update: (count: number) => number): void;
  returnToLive(): void;
  updateVisibility(): void;
}

interface ScrollMotion {
  takeUserControl(): void;
  handleUserScrollIntent(canScroll: boolean, towardLatest: boolean): void;
  observeScroll(near: boolean): "user" | "navigation" | "automatic";
  isBrowsingHistory(): boolean;
  setAutoFollowSuppressed?(suppressed: boolean): void;
}

interface PullSpring {
  wheel(travel: number): boolean;
  leaveBoundary(): void;
  startTouch(): void;
  moveTouch(travel: number): void;
  endTouch(cancelled?: boolean): boolean;
}

export class ViewportScroll {
  private touch = false;
  private pulling = false;
  private suppressAutoFollow = false;
  private lastTop = 0;

  constructor(
    private readonly view: ScrollView,
    private readonly motion: ScrollMotion,
    private readonly spring: PullSpring,
  ) {}

  reset() {
    this.pulling = this.touch = this.suppressAutoFollow = false;
  }

  readonly yieldToUser = () => {
    this.motion.takeUserControl();
    this.view.updateVisibility();
  };

  readonly setAutoFollowSuppressed = (suppressed: boolean) => {
    const changed = this.suppressAutoFollow !== suppressed;
    const wasBrowsing = this.motion.isBrowsingHistory();
    this.suppressAutoFollow = suppressed;
    this.motion.setAutoFollowSuppressed?.(suppressed);
    if (suppressed && (changed || !wasBrowsing)) this.view.updateVisibility();
  };

  readonly loadEarlier = () => {
    const state = this.view.current();
    if (state.loadingOlder || state.navigation?.loading) return;
    this.view.beforePrepend();
    this.motion.takeUserControl();
    if (state.hiddenMessageCount > 0) {
      this.view.expand((count) => Math.min(state.messageCount, count + HISTORY_WINDOW_INCREMENT));
    } else if (state.hasMoreBefore && state.onLoadOlder) {
      this.view.holdHeader();
      this.view.expand((count) => count + HISTORY_WINDOW_INCREMENT);
      state.onLoadOlder();
    }
  };

  private prefetch(port: ScrollMetrics, state: ScrollContext) {
    if (!state.hasMessages || this.view.destinations.pending || !this.motion.isBrowsingHistory()) return;
    if (port.scrollTop > Math.min(PREFETCH_MAX, Math.max(PREFETCH_MIN, port.clientHeight / 2))) return;
    // Local rows can be revealed early. Remote pages require the boundary or a touch pull.
    if (state.hiddenMessageCount || (!this.touch && port.scrollTop <= 1 && state.hasMoreBefore && !state.olderError)) this.loadEarlier();
  }

  // Explicit forward input can retry a failed page; passive scroll events cannot.
  private advance(nav: ScrollContext["navigation"], port: ScrollMetrics, distance?: number, atTail?: boolean) {
    if (!nav?.window || nav.loading || (distance !== undefined && nav.error)) return false;
    if (nav.window.hasMoreAfter) {
      if ((distance ?? port.scrollHeight - port.scrollTop - port.clientHeight) >= PREFETCH_MIN) return false;
      if (distance === undefined) this.view.capture();
      nav.newer();
      return false;
    }
    if (this.suppressAutoFollow || !(atTail ?? this.view.endTop() - port.scrollTop < NEAR_BOTTOM) || nav.error || this.view.destinations.jumping) return false;
    this.view.returnToLive();
    return true;
  }

  scroll(port: ScrollMetrics, allowLoad = true) {
    const state = this.view.current();
    const nav = state.navigation;
    const forward = port.scrollTop > this.lastTop;
    this.lastTop = port.scrollTop;
    this.view.setAtTop(port.scrollTop <= 1);
    if (port.scrollTop > 1) this.spring.leaveBoundary();
    const distance = port.scrollHeight - port.scrollTop - port.clientHeight;
    const near = this.view.endTop() - port.scrollTop < NEAR_BOTTOM;
    const owner = this.motion.observeScroll(near && !nav?.window);
    this.view.updateVisibility();
    if (owner === "user") {
      this.view.observeAnchor(port.scrollTop);
      if (!allowLoad) return;
      this.prefetch(port, state);
      this.advance(nav, port, distance, near && forward);
    } else if (owner === "navigation" && nav?.target?.query && this.motion.isBrowsingHistory()) {
      this.view.capture(nav.target.id);
    } else if (near) this.view.clearAnchor();
  }

  private atBoundary(port: ScrollMetrics, state: ScrollContext) {
    return port.scrollTop <= 1 && state.messageCount > 0 && state.conversationReady && !this.view.destinations.pending;
  }

  private canLoad(state: ScrollContext) {
    return !state.loadingOlder && !state.navigation?.loading && (state.hiddenMessageCount > 0 || state.hasMoreBefore);
  }

  private preparePull(state: ScrollContext) {
    if (!state.loadingOlder && !state.navigation?.loading && state.historySlotKey
      && this.view.firstKey() !== state.historySlotKey) this.view.resetHeader();
  }

  private drag(state: ScrollContext, travel: number, prevent?: () => void) {
    if (!this.pulling) {
      this.preparePull(state);
      this.spring.startTouch();
      this.pulling = true;
    }
    prevent?.();
    this.yieldToUser();
    this.spring.moveTouch(travel);
    this.view.setAtTop(true);
  }

  intent(port: ScrollMetrics, delta: number, source: "wheel" | "keyboard" | "touch", prevent?: () => void) {
    if (source !== "touch") this.touch = false;
    const state = this.view.current();
    const nav = state.navigation;
    if (source === "touch" && this.pulling) return this.drag(state, -delta, prevent);
    if (!delta) return;
    // Short pages emit no scroll event for backward intent at their upper limit.
    if (delta < 0 && this.atBoundary(port, state)) {
      if (state.hasMoreBefore === null && !state.hiddenMessageCount) {
        this.view.capture();
        return this.yieldToUser();
      }
      if (source === "touch" && !state.hiddenMessageCount) return this.drag(state, -delta, prevent);
      if (source === "wheel" && state.hasMoreBefore !== null) {
        this.preparePull(state);
        this.yieldToUser();
        this.view.setAtTop(true);
        if ((this.spring.wheel(-delta) || state.olderError) && this.canLoad(state)) this.loadEarlier();
        return;
      }
      if (this.canLoad(state)) return this.loadEarlier();
    }
    if (delta > 0 && this.advance(nav, port)) return;
    const canScroll = delta < 0 ? port.scrollTop > 0 : port.scrollTop < Math.max(0, port.scrollHeight - port.clientHeight);
    this.motion.handleUserScrollIntent(canScroll, delta > 0 && !nav?.window);
    this.view.updateVisibility();
  }

  get isPulling() { return this.pulling; }

  startTouch() {
    this.touch = true;
    this.pulling = false;
  }

  endTouch(port: ScrollMetrics, cancelled: boolean) {
    const active = this.pulling;
    this.pulling = false;
    if (!this.spring.endTouch(cancelled) || !active) return;
    const state = this.view.current();
    if (this.atBoundary(port, state) && this.canLoad(state)) this.loadEarlier();
  }
}
