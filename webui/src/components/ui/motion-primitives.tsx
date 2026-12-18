import { useEffect, useRef, type ReactNode } from "react";
import {
  AnimatePresence,
  MotionGlobalConfig,
  m,
  useReducedMotion,
  type Transition,
} from "motion/react";
import { Check, Copy, type IconComponent } from "@/icons";

import { cn } from "@/lib/utils";
import {
  BLUR_MORPH_TRANSITION,
  MOTION_EASE,
  MOTION_SPRINGS,
  SHAKE_KEYFRAMES,
} from "@/components/ui/motion-presets";

/** Lazy-loads the Motion DOM feature bundle after first paint so entry JS stays lightweight. */
export const loadMotionFeatures = () =>
  import("@/components/ui/motion-features").then((module) => module.default);

/** True when interactive Motion transitions should animate (respects OS reduced-motion). */
export function useMotionAllowed(): boolean {
  const reduced = useReducedMotion();
  return !reduced && !MotionGlobalConfig.skipAnimations;
}

interface BlurMorphProps {
  contentKey: string | number;
  children: ReactNode;
  className?: string;
  variant?: "text" | "icon" | "block";
  inline?: boolean;
  transition?: Transition;
}

/**
 * Crisp blur + scale + opacity crossfade for state labels, icons, and compact panels.
 * Falls back to a direct static wrapper when reduced motion is enabled.
 */
export function BlurMorph({
  contentKey,
  children,
  className,
  variant = "text",
  inline = variant !== "block",
  transition = BLUR_MORPH_TRANSITION,
}: BlurMorphProps) {
  const allowed = useMotionAllowed();
  const isIcon = variant === "icon";
  const initialScale = isIcon ? 0.62 : 0.96;
  const blurPx = isIcon ? "2px" : "3px";

  if (!allowed) {
    return inline ? (
      <span className={cn("inline-flex items-center justify-center", className)}>
        {children}
      </span>
    ) : (
      <div className={className}>{children}</div>
    );
  }

  const Tag = inline ? m.span : m.div;
  return (
    <AnimatePresence mode="popLayout" initial={false}>
      <Tag
        key={contentKey}
        initial={{ opacity: 0, scale: initialScale, filter: `blur(${blurPx})` }}
        animate={{ opacity: 1, scale: 1, filter: "blur(0px)" }}
        exit={{ opacity: 0, scale: initialScale, filter: `blur(${blurPx})` }}
        transition={transition}
        className={cn(inline && "inline-flex items-center justify-center", className)}
      >
        {children}
      </Tag>
    </AnimatePresence>
  );
}

interface MorphCopyIconProps {
  copied: boolean;
  icon?: IconComponent;
  className?: string;
}

/** Animated Copy/Clipboard <-> Check icon swap with crisp blur/scale confirmation. */
export function MorphCopyIcon({
  copied,
  icon: IdleIcon = Copy,
  className = "h-4 w-4",
}: MorphCopyIconProps) {
  return (
    <BlurMorph
      contentKey={copied ? "copied" : "idle"}
      variant="icon"
      className="shrink-0"
    >
      {copied ? (
        <Check
          className={cn(className, "text-emerald-600 dark:text-emerald-400")}
          aria-hidden
        />
      ) : (
        <IdleIcon className={className} aria-hidden />
      )}
    </BlurMorph>
  );
}

function parseNumericValue(value: number | string): number | null {
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  const normalized = value.replace(/[^0-9.-]/g, "");
  if (!normalized || normalized === "-" || normalized === ".") return null;
  const parsed = Number(normalized);
  return Number.isFinite(parsed) ? parsed : null;
}

interface RollingNumberProps {
  value: number | string;
  /** Optional explicit numeric value to decide up/down roll direction for formatted strings like "1.4M". */
  numericValue?: number;
  className?: string;
}

/**
 * Digit-by-digit vertically rolling numeric readout with tabular alignment and zero
 * horizontal jitter. Preserves exact single-copy textContent for screen readers and tests.
 */
export function RollingNumber({ value, numericValue, className }: RollingNumberProps) {
  const allowed = useMotionAllowed();
  const display = String(value);
  const currentNumeric = numericValue ?? parseNumericValue(value);
  const previousRef = useRef<{ display: string; numeric: number | null }>({
    display,
    numeric: currentNumeric,
  });

  let direction = 1;
  const previous = previousRef.current;
  if (
    previous.display !== display
    && previous.numeric !== null
    && currentNumeric !== null
    && currentNumeric !== previous.numeric
  ) {
    direction = currentNumeric > previous.numeric ? 1 : -1;
  }

  useEffect(() => {
    previousRef.current = { display, numeric: currentNumeric };
  }, [currentNumeric, display]);

  if (!allowed) {
    return <span className={cn("tabular-nums", className)}>{display}</span>;
  }

  const chars = Array.from(display);
  return (
    <span className={cn("inline-flex items-baseline tabular-nums", className)}>
      {chars.map((char, index) => {
        const slotKey = `slot-${chars.length - 1 - index}`;
        if (!/[0-9]/.test(char)) {
          return (
            <span key={`${slotKey}-sep`} className="inline-block whitespace-pre">
              {char}
            </span>
          );
        }
        return (
          <span
            key={slotKey}
            className="relative inline-flex overflow-hidden align-baseline"
          >
            <AnimatePresence mode="popLayout" initial={false}>
              <m.span
                key={char}
                initial={{
                  y: direction > 0 ? "80%" : "-80%",
                  opacity: 0,
                  filter: "blur(1.5px)",
                }}
                animate={{ y: "0%", opacity: 1, filter: "blur(0px)" }}
                exit={{
                  y: direction > 0 ? "-80%" : "80%",
                  opacity: 0,
                  filter: "blur(1.5px)",
                }}
                transition={MOTION_SPRINGS.snappy}
                className="inline-block"
              >
                {char}
              </m.span>
            </AnimatePresence>
          </span>
        );
      })}
    </span>
  );
}

interface AnimatedPresencePanelProps {
  open: boolean;
  children: ReactNode;
  className?: string;
  innerClassName?: string;
}

/**
 * Smooth height + opacity + slight y reveal for conditional forms, alerts, and sections.
 * Unmounts cleanly when closed; skips animation when reduced motion is active.
 */
export function AnimatedPresencePanel({
  open,
  children,
  className,
  innerClassName,
}: AnimatedPresencePanelProps) {
  const allowed = useMotionAllowed();
  if (!allowed) {
    return open ? <div className={cn(className, innerClassName)}>{children}</div> : null;
  }
  return (
    <AnimatePresence initial={false}>
      {open ? (
        <m.div
          initial={{ height: 0, opacity: 0, y: -4 }}
          animate={{ height: "auto", opacity: 1, y: 0 }}
          exit={{ height: 0, opacity: 0, y: -4 }}
          transition={{ duration: 0.22, ease: MOTION_EASE }}
          className={cn("overflow-hidden", className)}
        >
          <div className={innerClassName}>{children}</div>
        </m.div>
      ) : null}
    </AnimatePresence>
  );
}

interface ShakeBoxProps {
  /** Incrementing counter or truthy error string/boolean that triggers a horizontal spring shake. */
  trigger: number | string | boolean | null | undefined;
  children: ReactNode;
  className?: string;
}

/** Tactile horizontal shake container for invalid OTP codes, blocked saves, and form errors. */
export function ShakeBox({ trigger, children, className }: ShakeBoxProps) {
  const allowed = useMotionAllowed();
  const boxRef = useRef<HTMLDivElement>(null);
  const prevTrigger = useRef(trigger);

  useEffect(() => {
    const changed = prevTrigger.current !== trigger;
    prevTrigger.current = trigger;
    if (!changed || !trigger || !allowed) return;
    const node = boxRef.current;
    if (!node || typeof node.animate !== "function") return;
    const animation = node.animate(
      SHAKE_KEYFRAMES.map((x) => ({ transform: `translateX(${x}px)` })),
      { duration: 340, easing: "ease-in-out" },
    );
    return () => {
      animation.cancel();
    };
  }, [allowed, trigger]);

  return (
    <div ref={boxRef} className={className}>
      {children}
    </div>
  );
}

interface SegmentedHighlightProps {
  layoutId: string;
  className?: string;
  transition?: Transition;
}

/** Shared-element sliding pill or underline highlight backed by Motion spring layoutId. */
export function SegmentedHighlight({
  layoutId,
  className,
  transition = MOTION_SPRINGS.smooth,
}: SegmentedHighlightProps) {
  const allowed = useMotionAllowed();
  if (!allowed) {
    return <span aria-hidden className={className} />;
  }
  return (
    <m.span
      aria-hidden
      layoutId={layoutId}
      transition={transition}
      className={className}
    />
  );
}

interface SlideSwapProps {
  contentKey: string | number;
  direction?: number;
  children: ReactNode;
  className?: string;
}

/** Directional horizontal slide + subtle blur crossfade for stepped wizards, tabs, and calendars. */
export function SlideSwap({
  contentKey,
  direction = 1,
  children,
  className,
}: SlideSwapProps) {
  const allowed = useMotionAllowed();
  if (!allowed) {
    return <div className={className}>{children}</div>;
  }
  const shift = direction >= 0 ? 14 : -14;
  return (
    <div className="relative overflow-x-clip">
      <AnimatePresence mode="popLayout" initial={false}>
        <m.div
          key={contentKey}
          initial={{ opacity: 0, x: shift, filter: "blur(2px)" }}
          animate={{ opacity: 1, x: 0, filter: "blur(0px)" }}
          exit={{ opacity: 0, x: -shift * 0.65, filter: "blur(2px)" }}
          transition={{ duration: 0.18, ease: MOTION_EASE }}
          className={className}
        >
          {children}
        </m.div>
      </AnimatePresence>
    </div>
  );
}
