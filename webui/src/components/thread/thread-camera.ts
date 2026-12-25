const NAVIGATION_DURATION_MS = 220;
const REDUCED_NAVIGATION_DURATION_MS = 80;
const SETTLE_DISTANCE_PX = 0.5;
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
  private motion: "navigate" | "follow" = "navigate";
  private target = 0;
  private position = 0;
  private velocity = 0;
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

  followTo(top: number): ThreadCameraFollowResult | null {
    const viewport = this.getViewport();
    if (!viewport) return null;
    this.target = Math.max(0, top);
    if (this.prefersReducedMotion()) {
      this.cancel();
      this.write(viewport, this.target, true);
      return "settled";
    }
    if (this.phase === "following" && this.motion === "follow") {
      return "retargeted";
    }
    const current = viewport.scrollTop;
    if (Math.abs(this.target - current) <= SETTLE_DISTANCE_PX) {
      this.cancel();
      this.write(viewport, this.target, true);
      return "settled";
    }
    if (this.phase === "following") {
      this.motion = "follow";
      this.position = current;
      this.velocity = 0;
      return "retargeted";
    }
    this.motion = "follow";
    this.position = current;
    this.velocity = 0;
    this.lastScrollTop = current;
    this.lastViewport = viewport;
    this.phase = "following";
    this.lastTimestamp = this.scheduler.now();
    this.frameId = this.scheduler.request(this.advance);
    return "started";
  }

  private moveTo(top: number): ThreadCameraFollowResult | null {
    const viewport = this.getViewport();
    if (!viewport) return null;
    const current = viewport.scrollTop;
    this.target = Math.max(0, top);

    if (this.phase === "following") {
      if (this.motion !== "navigate") {
        this.motion = "navigate";
        this.velocity = 0;
        this.lastTimestamp = this.scheduler.now();
        this.deadline = this.lastTimestamp + (this.prefersReducedMotion()
          ? REDUCED_NAVIGATION_DURATION_MS
          : NAVIGATION_DURATION_MS);
      }
      return "retargeted";
    }
    if (Math.abs(this.target - current) <= SETTLE_DISTANCE_PX) {
      this.write(viewport, this.target, true);
      return "settled";
    }

    this.motion = "navigate";
    this.velocity = 0;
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
    this.velocity = 0;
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

    // Native scrolling can change scrollTop before the queued scroll event reaches us.
    if (Math.abs(this.scrollDelta(viewport)) > SETTLE_DISTANCE_PX) {
      this.cancel();
      return;
    }

    const previousTimestamp = this.lastTimestamp ?? timestamp;
    if (this.motion === "follow") {
      const dt = Math.min(FOLLOW_MAX_DT_SECONDS, Math.max(0, (timestamp - previousTimestamp) / 1000));
      const displacement = this.position - this.target;
      const decay = Math.exp(-FOLLOW_SPRING_OMEGA * dt);
      const nextDisplacement = (displacement + (this.velocity + FOLLOW_SPRING_OMEGA * displacement) * dt) * decay;
      this.velocity = (this.velocity - FOLLOW_SPRING_OMEGA * (this.velocity + FOLLOW_SPRING_OMEGA * displacement) * dt) * decay;
      this.position = this.target + nextDisplacement;
      if (
        Math.abs(this.target - this.position) <= SETTLE_DISTANCE_PX
        && Math.abs(this.velocity) <= FOLLOW_SETTLE_VELOCITY_PX_PER_SEC
      ) {
        this.write(viewport, this.target, true);
        this.cancel();
        this.onSettled?.();
        return;
      }
      this.write(viewport, this.position, true);
      this.lastTimestamp = timestamp;
      this.frameId = this.scheduler.request(this.advance);
      return;
    }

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
