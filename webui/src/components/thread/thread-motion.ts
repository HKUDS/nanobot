import {
  frameScheduler, SETTLE_DISTANCE_PX, type ThreadCameraController, type ThreadCameraFollowResult,
  type ThreadCameraScheduler, type ThreadCameraViewport,
} from "./thread-camera";

type ThreadMotionMode = "idle" | "follow-latest" | "follow-stream" | "anchor-prompt" | "reading-prompt"
  | "navigating-latest" | "navigating-history" | "browsing-history";
type ThreadScrollOwner = "automatic" | "navigation" | "user";

export interface ThreadMotionGeometry extends Omit<ThreadCameraViewport, "scrollTo"> {
  contentEndTop: number;
  composerHeight: number;
  promptTop: number | null;
}

export type ThreadMotionScheduler = Pick<ThreadCameraScheduler, "request" | "cancel">;
type ThreadMotionCamera = Omit<ThreadCameraController, "consumeNavigationScroll">
  & Partial<Pick<ThreadCameraController, "consumeNavigationScroll">>;

interface ThreadMotionCoordinatorOptions {
  camera: ThreadMotionCamera;
  measure: (promptId: string | null, submitted?: boolean) => ThreadMotionGeometry | null;
  onGeometry?: (geometry: ThreadMotionGeometry) => void;
  onAutoFollow?: () => void;
  onLatestNavigationSettled?: () => void;
  scheduler?: ThreadMotionScheduler;
}

export class ThreadMotionCoordinator {
  private readonly camera: ThreadMotionCamera;
  private readonly scheduler: ThreadMotionScheduler;
  private turnId: string | null = null;
  private streaming = false;
  private mode: ThreadMotionMode = "idle";
  private promptId: string | null = null;
  private frame: number | null = null;
  private resumeFollowArmed = false;
  private autoFollowSuppressed = false;

  constructor(private readonly options: ThreadMotionCoordinatorOptions) {
    this.camera = options.camera;
    this.scheduler = options.scheduler ?? frameScheduler;
  }

  snapshot() { return { mode: this.mode }; }
  isNavigatingToBottom() { return this.mode === "navigating-latest" || this.mode === "follow-stream"; }
  isBrowsingHistory() { return this.mode === "browsing-history"; }
  isAutoFollowSuppressed() { return this.autoFollowSuppressed; }

  private automaticMode(): ThreadMotionMode { return this.turnId || this.streaming ? "idle" : "follow-latest"; }
  private isPromptMode() { return this.mode === "anchor-prompt" || this.mode === "reading-prompt"; }

  updateTurn(turnId: string | null, streaming = false) {
    const changed = this.turnId !== turnId;
    if (!changed && this.streaming === streaming) return;
    this.turnId = turnId;
    this.streaming = streaming;
    if ((this.mode === "follow-latest" && (turnId || streaming))
      || (this.mode === "follow-stream" && changed && turnId !== null)) {
      this.camera.cancel();
      this.mode = "idle";
    }
    this.invalidateGeometry();
  }

  followOpeningLayout() {
    if (this.mode !== "idle") return;
    this.mode = "follow-latest";
    this.invalidateGeometry();
  }

  finishOpeningLayout() {
    if (this.mode !== "follow-latest") return;
    this.camera.cancel();
    this.mode = "idle";
  }

  anchorSubmittedPrompt(promptId: string) {
    this.camera.reset();
    this.resumeFollowArmed = false;
    this.promptId = promptId;
    this.mode = "anchor-prompt";
    this.invalidateGeometry();
  }

  updateSubmittedPromptId(promptId: string) {
    if (!this.isPromptMode() || this.promptId === promptId) return;
    this.promptId = promptId;
    this.invalidateGeometry();
  }

  handleComposerInput() {
    if (this.mode === "navigating-history") this.mode = "browsing-history";
    else if (this.mode === "navigating-latest") this.mode = "idle";
    else return;
    this.camera.cancel();
  }

  takeUserControl() { this.handleUserScrollIntent(true); }

  setAutoFollowSuppressed(suppressed: boolean) {
    this.autoFollowSuppressed = suppressed;
    if (!suppressed) return;
    this.resumeFollowArmed = false;
    if (!this.isBrowsingHistory()) this.takeUserControl();
  }

  handleUserScrollIntent(canScroll: boolean, towardLatest = false) {
    this.camera.consumeNavigationScroll?.();
    const armResume = !this.autoFollowSuppressed && towardLatest;
    if (this.mode === "follow-stream" && armResume) return;
    if (this.isBrowsingHistory()) {
      if (canScroll) this.resumeFollowArmed = armResume;
      else if (armResume) this.resume(false);
      return;
    }
    if (!canScroll && !this.autoFollowSuppressed && (this.mode === "idle" || this.mode === "follow-latest")) return;
    this.resumeFollowArmed = canScroll && armResume;
    this.mode = "browsing-history";
    this.camera.cancel();
  }

  resumeAutoFollow() { this.resume(true); }

  private resume(cancel: boolean) {
    const next = this.automaticMode();
    if (this.mode === next || this.mode === "follow-stream" || this.mode === "anchor-prompt" || this.mode === "follow-latest") return;
    this.mode = next;
    this.resumeFollowArmed = false;
    if (cancel) this.camera.cancel();
    this.options.onAutoFollow?.();
    this.invalidateGeometry();
  }

  jumpTo(top: number) { this.camera.jumpTo(top); }

  navigateLatestTo(top: number) {
    this.autoFollowSuppressed = false;
    if (!this.streaming || this.mode !== "follow-stream") this.camera.cancel();
    this.mode = this.streaming ? "follow-stream" : "navigating-latest";
    if (!this.streaming) return this.navigate(top);
    const result = this.camera.followTo(top);
    this.invalidateGeometry();
    return result;
  }

  navigateHistoryToPrompt(promptId: string) {
    const top = this.options.measure(promptId)?.promptTop;
    if (top == null) return null;
    if (this.mode !== "navigating-history") this.camera.cancel();
    this.mode = "navigating-history";
    this.promptId = promptId;
    return this.navigate(top);
  }

  private navigate(top: number): ThreadCameraFollowResult | null {
    const result = this.camera.navigateTo(top);
    if (!result || result === "settled") this.settle(true);
    return result;
  }

  cameraSettled() { this.settle(false); }

  private settle(immediate: boolean) {
    // Animated history jumps keep ownership until the final scroll event.
    if (this.mode === "navigating-history" && immediate) this.mode = "browsing-history";
    else if (this.mode === "anchor-prompt") this.mode = "reading-prompt";
    else if (this.mode === "navigating-latest") {
      this.mode = this.automaticMode();
      this.invalidateGeometry();
      if (!immediate) this.options.onLatestNavigationSettled?.();
    } else if (this.mode === "follow-stream" && !this.streaming) this.invalidateGeometry();
  }

  private observeUserScroll() {
    const delta = this.camera.observeScroll();
    if (Math.abs(delta) > SETTLE_DISTANCE_PX) this.handleUserScrollIntent(true, delta > 0);
  }

  observeScroll(nearLiveTail: boolean): ThreadScrollOwner {
    this.observeUserScroll();
    const navigationScroll = this.camera.consumeNavigationScroll?.();
    if (this.mode === "follow-stream") return "navigation";
    if (this.mode === "navigating-history" || this.mode === "navigating-latest") {
      if (this.camera.isFollowing()) return "navigation";
      if (this.mode === "navigating-history") {
        this.mode = "browsing-history";
        if (nearLiveTail && !this.autoFollowSuppressed) this.resumeAutoFollow();
        else this.resumeFollowArmed = false;
      } else if (nearLiveTail) this.settle(true);
      else this.invalidateGeometry();
      return "navigation";
    }
    if (this.isBrowsingHistory()) {
      if (navigationScroll) return "navigation";
      if (!nearLiveTail || this.autoFollowSuppressed) this.resumeFollowArmed = false;
      if (!this.resumeFollowArmed) return "user";
      this.resumeAutoFollow();
    } else if (!nearLiveTail) this.invalidateGeometry();
    return "automatic";
  }

  reset() {
    this.cancelFrame();
    this.camera.reset();
    this.turnId = this.promptId = null;
    this.streaming = this.resumeFollowArmed = this.autoFollowSuppressed = false;
    this.mode = "idle";
  }

  dispose() {
    this.reset();
    this.camera.dispose();
  }

  private cancelFrame() {
    if (this.frame !== null) this.scheduler.cancel(this.frame);
    this.frame = null;
  }

  invalidateGeometry() {
    this.frame ??= this.scheduler.request(this.flushGeometry);
  }

  reconcileObservedGeometry() {
    this.cancelFrame();
    this.measureLayout();
  }

  layoutJump({ contentEndTop, scrollTop, promptTop }: ThreadMotionGeometry) {
    if (this.mode === "follow-latest" && contentEndTop - scrollTop > SETTLE_DISTANCE_PX) return contentEndTop;
    if (this.mode === "reading-prompt" && promptTop !== null && Math.abs(promptTop - scrollTop) > SETTLE_DISTANCE_PX) return promptTop;
    return null;
  }

  private readonly flushGeometry = () => {
    if (this.frame === null) return;
    this.frame = null;
    this.measureLayout();
  };

  private measureLayout() {
    const submitted = this.isPromptMode();
    const prompt = submitted || this.mode === "navigating-history" ? this.promptId : null;
    const geometry = this.options.measure(prompt, submitted);
    if (!geometry) return;
    this.observeUserScroll();
    this.options.onGeometry?.(geometry);
    const { contentEndTop, scrollTop, promptTop } = geometry;
    if (this.mode === "follow-stream") {
      if (contentEndTop - scrollTop > SETTLE_DISTANCE_PX || this.camera.isFollowing()) this.camera.followTo(contentEndTop);
      // Turn end can precede the last Markdown reflow. Pin only after the glide finishes.
      if (!this.streaming && !this.camera.isFollowing()) {
        this.mode = this.automaticMode();
        this.options.onLatestNavigationSettled?.();
      }
    } else if (this.mode === "navigating-latest") this.navigate(contentEndTop);
    else if (this.mode === "anchor-prompt" || (this.mode === "navigating-history" && prompt !== null && !submitted)) {
      if (promptTop !== null) this.navigate(promptTop);
    } else {
      const jump = this.layoutJump(geometry);
      if (jump !== null) this.jumpTo(jump);
    }
  }
}
