const NAVIGATION_DURATION_MS = 220;
const REDUCED_NAVIGATION_DURATION_MS = 80;
const SETTLE_DISTANCE_PX = 0.5;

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

export type ThreadCameraFollowResult = "started" | "retargeted" | "settled";

interface ThreadCameraOptions {
  scheduler?: ThreadCameraScheduler;
  prefersReducedMotion?: () => boolean;
  onSettled?: () => void;
}

function defaultScheduler(): ThreadCameraScheduler {
  return {
    request: (callback) => window.requestAnimationFrame(callback),
    cancel: (id) => window.cancelAnimationFrame(id),
    now: () => performance.now(),
  };
}

function defaultPrefersReducedMotion(): boolean {
  return typeof window !== "undefined"
    && typeof window.matchMedia === "function"
    && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}

export class ThreadCameraController {
  private readonly getViewport: () => ThreadCameraViewport | null;
  private readonly scheduler: ThreadCameraScheduler;
  private readonly prefersReducedMotion: () => boolean;
  private readonly onSettled?: () => void;
  private frameId: number | null = null;
  private phase: "idle" | "following" = "idle";
  private target = 0;
  private lastTimestamp: number | null = null;
  private deadline = 0;
  private lastScrollTop: number | null = null;
  private lastViewport: ThreadCameraViewport | null = null;
  private pendingNavigationScroll = false;

  constructor(
    getViewport: () => ThreadCameraViewport | null,
    options: ThreadCameraOptions = {},
  ) {
    this.getViewport = getViewport;
    this.scheduler = options.scheduler ?? defaultScheduler();
    this.onSettled = options.onSettled;
    this.prefersReducedMotion = options.prefersReducedMotion ?? defaultPrefersReducedMotion;
  }

  private scrollDelta(viewport: ThreadCameraViewport): number {
    if (viewport !== this.lastViewport || this.lastScrollTop === null) return 0;
    // Layout can clamp the old position to a shorter page. Only movement
    // beyond that clamp, or beyond our own last write, comes from outside.
    const max = Math.max(0, viewport.scrollHeight - viewport.clientHeight);
    return viewport.scrollTop - Math.min(this.lastScrollTop, max);
  }

  observeScroll(): number {
    const viewport = this.getViewport();
    if (!viewport) return 0;
    const delta = this.scrollDelta(viewport);
    if (Math.abs(delta) > SETTLE_DISTANCE_PX) {
      this.pendingNavigationScroll = false;
    }
    this.lastScrollTop = viewport.scrollTop;
    this.lastViewport = viewport;
    return delta;
  }

  consumeNavigationScroll(): boolean {
    if (!this.pendingNavigationScroll) return false;
    this.pendingNavigationScroll = false;
    return true;
  }

  reset(): void {
    this.cancel();
    this.lastScrollTop = null;
    this.pendingNavigationScroll = false;
  }

  isFollowing(): boolean {
    return this.phase === "following";
  }

  jumpTo(top: number): void {
    const viewport = this.getViewport();
    if (!viewport) return;
    this.cancel();
    this.pendingNavigationScroll = false;
    this.target = Math.max(0, top);
    this.write(viewport, this.target);
  }

  navigateTo(top: number): ThreadCameraFollowResult | null {
    return this.moveTo(top);
  }

  private moveTo(top: number): ThreadCameraFollowResult | null {
    const viewport = this.getViewport();
    if (!viewport) return null;
    const current = viewport.scrollTop;
    this.target = Math.max(0, top);

    if (this.phase === "following") {
      return "retargeted";
    }
    if (Math.abs(this.target - current) <= SETTLE_DISTANCE_PX) {
      this.write(viewport, this.target, true);
      return "settled";
    }

    this.lastScrollTop = current;
    this.lastViewport = viewport;
    this.phase = "following";
    this.lastTimestamp = this.scheduler.now();
    this.deadline = this.lastTimestamp + (this.prefersReducedMotion()
      ? REDUCED_NAVIGATION_DURATION_MS
      : NAVIGATION_DURATION_MS);
    this.frameId = this.scheduler.request(this.advance);
    return "started";
  }

  cancel(): void {
    if (this.frameId !== null) {
      this.scheduler.cancel(this.frameId);
      this.frameId = null;
    }
    this.phase = "idle";
    this.lastTimestamp = null;
  }

  dispose(): void {
    this.cancel();
  }

  private readonly advance = (timestamp: number): void => {
    this.frameId = null;
    const viewport = this.getViewport();
    if (!viewport || this.phase !== "following") {
      this.cancel();
      return;
    }

    if (Math.abs(this.scrollDelta(viewport)) > SETTLE_DISTANCE_PX) {
      // Do not overwrite browser movement while its scroll event is queued.
      this.cancel();
      return;
    }

    const previousTimestamp = this.lastTimestamp ?? timestamp;
    const remainingMs = Math.max(0, this.deadline - timestamp);
    if (remainingMs === 0) {
      this.write(viewport, this.target, true);
      this.cancel();
      this.onSettled?.();
      return;
    }

    const previousRemainingMs = Math.max(remainingMs, this.deadline - previousTimestamp);
    const remainingFraction = (remainingMs / previousRemainingMs) ** 3;
    const current = viewport.scrollTop;
    this.write(viewport, this.target + (current - this.target) * remainingFraction, true);
    this.lastTimestamp = timestamp;
    this.frameId = this.scheduler.request(this.advance);
  };

  private write(viewport: ThreadCameraViewport, top: number, navigation = false): void {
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
    if (navigation && viewport.scrollTop !== previous) {
      this.pendingNavigationScroll = true;
    }
    this.lastScrollTop = viewport.scrollTop;
    this.lastViewport = viewport;
  }
}
