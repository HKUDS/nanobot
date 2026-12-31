const NAVIGATION_DURATION_MS = 220;
const REDUCED_NAVIGATION_DURATION_MS = 80;
export const SETTLE_DISTANCE_PX = 0.5;
const FOLLOW_SPRING_OMEGA = 18;
const FOLLOW_MAX_DT_SECONDS = 0.05;
const FOLLOW_SETTLE_VELOCITY_PX_PER_SEC = 5;

export interface ThreadCameraViewport {
  scrollTop: number;
  scrollHeight: number;
  clientHeight: number;
  scrollTo?: (options?: ScrollToOptions) => void;
}

export interface ThreadCameraScheduler {
  request: (callback: FrameRequestCallback) => number;
  cancel: (id: number) => void;
  now: () => number;
}

export const frameScheduler: ThreadCameraScheduler = {
  request: (callback) => window.requestAnimationFrame(callback),
  cancel: (id) => window.cancelAnimationFrame(id),
  now: () => performance.now(),
};

export type ThreadCameraFollowResult = "started" | "retargeted" | "settled";

interface ThreadCameraOptions {
  scheduler?: ThreadCameraScheduler;
  prefersReducedMotion?: () => boolean;
  onSettled?: () => void;
  onJump?: () => void;
}

export function reducedMotionQuery() {
  return typeof window !== "undefined" && typeof window.matchMedia === "function"
    ? window.matchMedia("(prefers-reduced-motion: reduce)") : null;
}

type Flight = { deadline: number } | { position: number; velocity: number };

export class ThreadCameraController {
  private readonly scheduler: ThreadCameraScheduler;
  private readonly reduced: () => boolean;
  private frameId: number | null = null;
  private flight: Flight | null = null;
  private target = 0;
  private lastTimestamp = 0;
  private lastScrollTop = 0;
  private lastViewport: ThreadCameraViewport | null = null;
  private pendingNavigationScroll = false;

  constructor(
    private readonly getViewport: () => ThreadCameraViewport | null,
    private readonly options: ThreadCameraOptions = {},
  ) {
    this.scheduler = options.scheduler ?? frameScheduler;
    this.reduced = options.prefersReducedMotion ?? (() => !!reducedMotionQuery()?.matches);
  }

  private scrollDelta(viewport: ThreadCameraViewport) {
    if (viewport !== this.lastViewport) return 0;
    const max = Math.max(0, viewport.scrollHeight - viewport.clientHeight);
    return viewport.scrollTop - Math.min(this.lastScrollTop, max);
  }

  observeScroll() {
    const viewport = this.getViewport();
    if (!viewport) return 0;
    const delta = this.scrollDelta(viewport);
    if (Math.abs(delta) > SETTLE_DISTANCE_PX) this.pendingNavigationScroll = false;
    this.lastScrollTop = viewport.scrollTop;
    this.lastViewport = viewport;
    return delta;
  }

  consumeNavigationScroll() {
    const pending = this.pendingNavigationScroll;
    this.pendingNavigationScroll = false;
    return pending;
  }

  reset() {
    this.cancel();
    this.lastViewport = null;
    this.pendingNavigationScroll = false;
  }

  isFollowing() { return this.flight !== null; }

  jumpTo(top: number) {
    const viewport = this.getViewport();
    if (!viewport) return;
    this.reset();
    this.write(viewport, Math.max(0, top), false);
    this.options.onJump?.();
  }

  navigateTo(top: number) { return this.move(top, false); }
  followTo(top: number) { return this.move(top, true); }

  private move(top: number, follow: boolean): ThreadCameraFollowResult | null {
    const viewport = this.getViewport();
    if (!viewport) return null;
    this.target = Math.max(0, top);
    const active = this.flight;
    const snap = follow && this.reduced();
    // A moving target alone must not restart the deadline or discard spring velocity.
    if (!snap && active && follow === ("velocity" in active)) return "retargeted";
    const current = viewport.scrollTop;
    if (snap || ((!active || follow) && Math.abs(this.target - current) <= SETTLE_DISTANCE_PX)) {
      if (follow) this.cancel();
      this.write(viewport, this.target);
      return "settled";
    }
    if (!active || !follow) this.lastTimestamp = this.scheduler.now();
    this.flight = follow ? { position: current, velocity: 0 }
      : { deadline: this.lastTimestamp + (this.reduced() ? REDUCED_NAVIGATION_DURATION_MS : NAVIGATION_DURATION_MS) };
    if (active) return "retargeted";
    this.lastScrollTop = current;
    this.lastViewport = viewport;
    this.frameId = this.scheduler.request(this.advance);
    return "started";
  }

  cancel() {
    if (this.frameId !== null) this.scheduler.cancel(this.frameId);
    this.frameId = this.flight = null;
  }

  dispose() { this.cancel(); }

  private readonly advance = (timestamp: number) => {
    this.frameId = null;
    const viewport = this.getViewport();
    const flight = this.flight;
    // Native scrolling can change scrollTop before the queued scroll event reaches us.
    if (!viewport || !flight || Math.abs(this.scrollDelta(viewport)) > SETTLE_DISTANCE_PX) return this.cancel();
    if ("deadline" in flight) {
      const remaining = Math.max(0, flight.deadline - timestamp);
      if (!remaining) return this.settle(viewport);
      const fraction = (remaining / Math.max(remaining, flight.deadline - this.lastTimestamp)) ** 3;
      this.write(viewport, this.target + (viewport.scrollTop - this.target) * fraction);
    } else {
      const dt = Math.min(FOLLOW_MAX_DT_SECONDS, Math.max(0, (timestamp - this.lastTimestamp) / 1000));
      const displacement = flight.position - this.target;
      const decay = Math.exp(-FOLLOW_SPRING_OMEGA * dt);
      const slope = flight.velocity + FOLLOW_SPRING_OMEGA * displacement;
      flight.position = this.target + (displacement + slope * dt) * decay;
      flight.velocity = (flight.velocity - FOLLOW_SPRING_OMEGA * slope * dt) * decay;
      if (Math.abs(this.target - flight.position) <= SETTLE_DISTANCE_PX
        && Math.abs(flight.velocity) <= FOLLOW_SETTLE_VELOCITY_PX_PER_SEC) return this.settle(viewport);
      this.write(viewport, flight.position);
    }
    this.lastTimestamp = timestamp;
    this.frameId = this.scheduler.request(this.advance);
  };

  private settle(viewport: ThreadCameraViewport) {
    this.write(viewport, this.target);
    this.cancel();
    this.options.onSettled?.();
  }

  private write(viewport: ThreadCameraViewport, top: number, navigation = true) {
    const previous = viewport.scrollTop;
    try {
      viewport.scrollTop = top;
    } catch {
      try {
        viewport.scrollTo?.({ top, behavior: "auto" });
      } catch {
        // Test DOMs can expose read-only scrollTop; browsers keep this writable.
      }
    }
    if (navigation && viewport.scrollTop !== previous) this.pendingNavigationScroll = true;
    this.lastScrollTop = viewport.scrollTop;
    this.lastViewport = viewport;
  }
}
