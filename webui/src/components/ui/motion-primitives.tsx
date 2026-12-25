import { useEffect, useRef, type ReactNode } from "react";
import { AnimatePresence, MotionGlobalConfig, m, useReducedMotion, type Transition } from "motion/react";
import { Check, Copy, type IconComponent } from "@/icons";
import { cn } from "@/lib/utils";
import { BLUR_MORPH_TRANSITION, MOTION_EASE, MOTION_SPRINGS, SHAKE_KEYFRAMES } from "./motion-presets";

export const loadMotionFeatures = () =>
  import("@/components/ui/motion-features").then((module) => module.default);

export function useMotionAllowed(): boolean {
  return !useReducedMotion() && !MotionGlobalConfig.skipAnimations;
}

type Content = { children: ReactNode; className?: string };
type Swap = Content & { contentKey: string | number };
type BlurMorphProps = Swap & {
  variant?: "text" | "icon" | "block";
  inline?: boolean;
  transition?: Transition;
};

const clear = { opacity: 1, filter: "blur(0px)" };
const blurred = (pixels: number) => ({ opacity: 0, filter: `blur(${pixels}px)` });

export function useBlurPresence({
  contentKey, variant, inline = variant !== "block", transition = BLUR_MORPH_TRANSITION, ...props
}: BlurMorphProps & { id?: string; role?: "alert" }, present = true) {
  const icon = variant === "icon";
  if (!useMotionAllowed()) {
    const Static = inline ? "span" : "div";
    return present ? <Static {...props} /> : null;
  }
  const Tag = inline ? m.span : m.div;
  const hidden = { ...blurred(icon ? 2 : 3), scale: icon ? 0.62 : 0.96 };
  return (
    <AnimatePresence mode="popLayout" initial={false}>
      {present && <Tag key={contentKey} {...props} className={inline ? props.className : cn(props.className)}
        initial={hidden} animate={{ ...clear, scale: 1 }} exit={hidden} transition={transition} />}
    </AnimatePresence>
  );
}

export function BlurMorph({ variant, inline = variant !== "block", className, ...props }: BlurMorphProps) {
  const classes = inline ? cn("inline-flex items-center justify-center", className) : className;
  return useBlurPresence({ ...props, variant, inline, className: classes });
}

export function MorphCopyIcon({ copied, icon = Copy, className = "h-4 w-4" }: {
  copied: boolean;
  icon?: IconComponent;
  className?: string;
}) {
  const Icon = copied ? Check : icon;
  return (
    <BlurMorph contentKey={copied ? "copied" : "idle"} variant="icon" className="shrink-0">
      <Icon className={copied ? cn(className, "text-emerald-600 dark:text-emerald-400") : className} aria-hidden />
    </BlurMorph>
  );
}

function parseNumericValue(value: number | string) {
  const raw = typeof value === "number" ? value : value.replace(/[^0-9.-]/g, "");
  return raw !== "" && Number.isFinite(Number(raw)) ? Number(raw) : null;
}

interface RollingNumberProps {
  value: number | string;
  numericValue?: number;
  className?: string;
}

export function RollingNumber({ value, numericValue, className }: RollingNumberProps) {
  const allowed = useMotionAllowed();
  const display = String(value);
  const numeric = numericValue ?? parseNumericValue(value);
  const previous = useRef({ display, numeric });
  const last = previous.current;
  const rising = last.display === display || numeric === null || last.numeric === null || numeric >= last.numeric;
  useEffect(() => { previous.current = { display, numeric }; }, [numeric, display]);

  if (!allowed) return <span className={cn("tabular-nums", className)}>{display}</span>;
  const hidden = blurred(1.5);
  const roll = {
    initial: { ...hidden, y: rising ? "80%" : "-80%" },
    animate: { ...clear, y: "0%" },
    exit: { ...hidden, position: "absolute", inset: 0, y: rising ? "-80%" : "80%", pointerEvents: "none" },
    transition: MOTION_SPRINGS.snappy,
  } as const;
  return (
    <span className={cn("inline-flex items-baseline tabular-nums", className)}>
      {Array.from(display).map((char, index, chars) => {
        const slot = `slot-${chars.length - 1 - index}`;
        if (!/[0-9]/.test(char)) return <span key={`${slot}-sep`} className="inline-block whitespace-pre">{char}</span>;
        return (
          <span key={slot} className="relative inline-flex overflow-hidden align-baseline">
            <AnimatePresence initial={false}>
              <m.span key={char} {...roll} className="inline-block">{char}</m.span>
            </AnimatePresence>
          </span>
        );
      })}
    </span>
  );
}

export function AnimatedPresencePanel({ open, children, className, innerClassName }: Content & {
  open: boolean;
  innerClassName?: string;
}) {
  if (!useMotionAllowed()) return open ? <div className={cn(className, innerClassName)}>{children}</div> : null;
  const closed = { height: 0, opacity: 0, y: -4 };
  return (
    <AnimatePresence initial={false}>
      {open && (
        <m.div initial={closed} animate={{ height: "auto", opacity: 1, y: 0 }} exit={closed}
          transition={{ duration: 0.22, ease: MOTION_EASE }} className={cn("overflow-hidden", className)}>
          <div className={innerClassName}>{children}</div>
        </m.div>
      )}
    </AnimatePresence>
  );
}

const shake = SHAKE_KEYFRAMES.map(x => ({ transform: `translateX(${x}px)` }));

export function ShakeBox({ trigger, children, className }: Content & { trigger: number | string | boolean | null | undefined }) {
  const allowed = useMotionAllowed();
  const box = useRef<HTMLDivElement>(null);
  const previous = useRef(trigger);
  useEffect(() => {
    const changed = previous.current !== trigger;
    previous.current = trigger;
    if (!changed || !trigger || !allowed || typeof box.current?.animate !== "function") return;
    const animation = box.current.animate(shake, { duration: 340, easing: "ease-in-out" });
    return () => animation.cancel();
  }, [allowed, trigger]);
  return <div ref={box} className={className}>{children}</div>;
}

export function SegmentedHighlight({ layoutId, className, transition = MOTION_SPRINGS.smooth }: {
  layoutId: string;
  className?: string;
  transition?: Transition;
}) {
  return useMotionAllowed()
    ? <m.span aria-hidden layoutId={layoutId} transition={transition} className={className} />
    : <span aria-hidden className={className} />;
}

export function SlideSwap({ contentKey, direction = 1, children, className }: Swap & { direction?: number }) {
  if (!useMotionAllowed()) return <div className={className}>{children}</div>;
  const shift = direction >= 0 ? 14 : -14;
  const hidden = blurred(2);
  return (
    <div className="relative overflow-x-clip">
      <AnimatePresence mode="popLayout" initial={false}>
        <m.div key={contentKey} className={className}
          initial={{ ...hidden, x: shift }} animate={{ ...clear, x: 0 }} exit={{ ...hidden, x: -shift * 0.65 }}
          transition={{ duration: 0.18, ease: MOTION_EASE }}>
          {children}
        </m.div>
      </AnimatePresence>
    </div>
  );
}
