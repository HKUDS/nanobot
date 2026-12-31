import { animate, motionValue, type AnimationPlaybackControls } from "motion";
import { reducedMotionQuery } from "./thread-camera";

export const HISTORY_PULL_LIMIT_PX = 80;
export const HISTORY_HOLD_PX = 48;
export const HISTORY_PULL_TRIGGER_PX = 56;
const RESISTANCE_LENGTH_PX = 120;

export type HistoryRevealPhase = "hidden" | "feedback" | "held";

interface HistorySpringOptions {
  onUpdate: (distance: number) => void;
  onPhaseChange: (phase: HistoryRevealPhase) => void;
  prefersReducedMotion?: () => boolean;
}

function bounded(distance: number) {
  return Math.max(0, Math.min(HISTORY_PULL_LIMIT_PX, distance));
}

export class ThreadHistorySpring {
  private readonly reducedMotion: () => boolean;
  private readonly value = motionValue<number>(0);
  private animation: { target: number; controls?: AnimationPlaybackControls } | null = null;
  private phase: HistoryRevealPhase = "hidden";
  private travel: number | null = null;
  private wheelLatched = false;

  constructor(private readonly options: HistorySpringOptions) {
    const preference = reducedMotionQuery();
    this.reducedMotion = options.prefersReducedMotion ?? (() => preference?.matches ?? false);
    this.value.on("change", distance => options.onUpdate(!this.rest && this.reducedMotion() ? 0 : bounded(distance)));
  }

  private get rest() { return this.phase === "held" ? HISTORY_HOLD_PX : 0; }

  private setPhase(phase: HistoryRevealPhase) {
    if (this.phase === phase) return;
    this.phase = phase;
    this.options.onPhaseChange(phase);
  }

  hold() {
    this.wheelLatched = true;
    this.setPhase("held");
    this.animateTo(this.rest);
  }

  wheel(travel: number) {
    if (this.travel !== null || travel === 0) return false;
    const first = !this.wheelLatched && travel > 0;
    if (travel > 0) {
      this.wheelLatched = true;
      if (!this.rest) this.setPhase("feedback");
    }
    const pressure = 1 - Math.exp(-Math.abs(travel) / RESISTANCE_LENGTH_PX);
    const current = bounded(this.value.get());
    this.animateTo(bounded(current + ((travel > 0 ? HISTORY_PULL_LIMIT_PX : 0) - current) * pressure));
    return first;
  }

  startTouch() {
    this.stopAnimation();
    const visible = bounded(this.value.get());
    this.value.set(visible);
    this.travel = -RESISTANCE_LENGTH_PX * Math.log(Math.max(Number.EPSILON, 1 - visible / HISTORY_PULL_LIMIT_PX));
    if (!this.rest) this.setPhase("feedback");
  }

  moveTouch(travel: number) {
    if (this.travel === null) return;
    this.travel = Math.max(0, this.travel + travel);
    this.value.set(HISTORY_PULL_LIMIT_PX * (1 - Math.exp(-this.travel / RESISTANCE_LENGTH_PX)));
  }

  endTouch(cancelled = false) {
    if (this.travel === null) return false;
    const triggered = !cancelled && bounded(this.value.get()) >= HISTORY_PULL_TRIGGER_PX;
    this.travel = null;
    this.animateTo(this.rest);
    return triggered;
  }

  leaveBoundary() {
    this.travel = null;
    this.wheelLatched = false;
    if (!this.rest && this.reducedMotion()) {
      this.stopAnimation();
      this.value.set(0);
      this.setPhase("hidden");
    } else this.animateTo(this.rest);
  }

  reset() {
    this.stopAnimation();
    this.travel = null;
    this.wheelLatched = false;
    this.setPhase("hidden");
    this.value.set(0);
  }

  private stopAnimation() {
    const previous = this.animation;
    this.animation = null;
    previous?.controls?.stop();
  }

  private animateTo(target: number): void {
    if (this.travel !== null || this.animation?.target === target) return;
    if (this.reducedMotion() && this.rest) {
      this.stopAnimation();
      this.value.set(this.rest);
    } else if (Math.abs(this.value.get() - target) < 0.01) {
      this.stopAnimation();
      this.finish(target);
    } else {
      const flight: NonNullable<typeof this.animation> = { target };
      this.animation = flight;
      flight.controls = animate(this.value, target, {
        type: "spring", stiffness: 484, damping: 34, mass: 1,
        onComplete: () => { if (this.animation === flight) this.finish(target); },
      });
    }
  }

  private finish(target: number): void {
    this.animation = null;
    this.value.set(target);
    if (target !== this.rest) return this.animateTo(this.rest);
    if (!target) {
      this.wheelLatched = false;
      this.setPhase("hidden");
    }
  }
}
