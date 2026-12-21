import { useEffect, useRef, useState, type ReactNode } from "react";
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

export const loadMotionFeatures = () =>
  import("@/components/ui/motion-features").then((module) => module.default);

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
  const isBlock = variant === "block";
  const initialScale = isIcon ? 0.62 : 0.96;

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
        initial={isBlock ? { opacity: 0, y: 4 } : { opacity: 0, scale: initialScale }}
        animate={isBlock ? { opacity: 1, y: 0 } : { opacity: 1, scale: 1 }}
        exit={isBlock ? { opacity: 0, y: -3 } : { opacity: 0, scale: initialScale }}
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
  numericValue?: number;
  className?: string;
}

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

interface AnimatedPresenceValueProps<T> {
  value: T | null | undefined;
  children: (value: T) => ReactNode;
  className?: string;
  innerClassName?: string;
}

export function AnimatedPresenceValue<T>({
  value,
  children,
  className,
  innerClassName,
}: AnimatedPresenceValueProps<T>) {
  const allowed = useMotionAllowed();
  const [retained, setRetained] = useState<T | null>(() => (value == null ? null : value));
  if (!allowed) {
    if (retained !== null) setRetained(null);
    return value == null ? null : <div className={cn(className, innerClassName)}>{children(value)}</div>;
  }
  if (value != null && retained !== value) {
    setRetained(value);
  }
  const activeValue = value ?? retained;
  const open = value != null;
  return (
    <AnimatePresence
      initial={false}
      onExitComplete={() => {
        if (value == null) setRetained(null);
      }}
    >
      {open && activeValue != null ? (
        <m.div
          key="presence-value"
          initial={{ height: 0, opacity: 0, y: -4 }}
          animate={{ height: "auto", opacity: 1, y: 0 }}
          exit={{ height: 0, opacity: 0, y: -4, pointerEvents: "none" }}
          transition={{ duration: 0.22, ease: MOTION_EASE }}
          className={cn("overflow-hidden", className)}
        >
          <div className={innerClassName}>{children(activeValue)}</div>
        </m.div>
      ) : null}
    </AnimatePresence>
  );
}

interface ShakeBoxProps {
  trigger: number | string | boolean | null | undefined;
  children: ReactNode;
  className?: string;
}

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
    <div className="grid overflow-x-clip [&>*]:col-start-1 [&>*]:row-start-1">
      <AnimatePresence initial={false}>
        <m.div
          key={contentKey}
          initial={{ opacity: 0, x: shift }}
          animate={{ opacity: 1, x: 0 }}
          exit={{ opacity: 0, x: -shift * 0.65, pointerEvents: "none" }}
          transition={{ duration: 0.16, ease: MOTION_EASE }}
          className={className}
        >
          {children}
        </m.div>
      </AnimatePresence>
    </div>
  );
}
