import * as React from "react";
import * as TooltipPrimitive from "@radix-ui/react-tooltip";

import { floatingSurfaceElevationClassName } from "@/components/ui/floating-surface";
import { useOverlaySurfaceRef } from "@/lib/dom-overlays";
import { cn } from "@/lib/utils";

const SKIP_DELAY_DURATION_MS = 300;

export type OpenHoverHint = {
  id: symbol;
  close: () => void;
};

export type TooltipGroupContextValue = {
  disableHoverableContent: boolean;
  openHintRef: React.MutableRefObject<OpenHoverHint | null>;
  skipDelayRef: React.MutableRefObject<boolean>;
  markHintOpen: (entry: OpenHoverHint) => void;
  markHintClosed: (id: symbol) => void;
};

const TooltipGroupContext = React.createContext<TooltipGroupContextValue | null>(null);

export function useTooltipGroup() {
  return React.useContext(TooltipGroupContext);
}

function TooltipProvider({ children, delayDuration, disableHoverableContent }: Omit<React.ComponentPropsWithoutRef<typeof TooltipPrimitive.Provider>, "skipDelayDuration">) {
  const openHintRef = React.useRef<OpenHoverHint | null>(null);
  const skipDelayRef = React.useRef(false);
  const skipDelayTimerRef = React.useRef(0);

  React.useEffect(() => () => window.clearTimeout(skipDelayTimerRef.current), []);

  const markHintOpen = React.useCallback((entry: OpenHoverHint) => {
    window.clearTimeout(skipDelayTimerRef.current);
    skipDelayTimerRef.current = 0;
    skipDelayRef.current = false;
    openHintRef.current = entry;
  }, []);

  const markHintClosed = React.useCallback((id: symbol) => {
    if (openHintRef.current?.id === id) openHintRef.current = null;
    window.clearTimeout(skipDelayTimerRef.current);
    skipDelayRef.current = true;
    skipDelayTimerRef.current = window.setTimeout(() => {
      skipDelayRef.current = false;
      skipDelayTimerRef.current = 0;
    }, SKIP_DELAY_DURATION_MS);
  }, []);

  const group = React.useMemo<TooltipGroupContextValue>(() => ({
    disableHoverableContent: Boolean(disableHoverableContent),
    openHintRef,
    skipDelayRef,
    markHintOpen,
    markHintClosed,
  }), [disableHoverableContent, markHintOpen, markHintClosed]);

  return (
    <TooltipGroupContext.Provider value={group}>
      <TooltipPrimitive.Provider delayDuration={delayDuration ?? 900} skipDelayDuration={SKIP_DELAY_DURATION_MS} disableHoverableContent={disableHoverableContent}>
        {children}
      </TooltipPrimitive.Provider>
    </TooltipGroupContext.Provider>
  );
}
export function HoverHintProvider({ children }: { children: React.ReactNode }) {
  return React.useContext(TooltipGroupContext) ? <>{children}</> : <TooltipProvider>{children}</TooltipProvider>;
}

const Tooltip = TooltipPrimitive.Root;
const TooltipTrigger = TooltipPrimitive.Trigger;

const TooltipContent = React.forwardRef<
  React.ElementRef<typeof TooltipPrimitive.Content>,
  React.ComponentPropsWithoutRef<typeof TooltipPrimitive.Content>
>(({ className, sideOffset = 4, ...props }, ref) => {
  const surfaceRef = useOverlaySurfaceRef("overlay", ref);
  return (
    <TooltipPrimitive.Portal>
      <TooltipPrimitive.Content
        ref={surfaceRef}
        sideOffset={sideOffset}
        collisionPadding={8}
        data-lg-refract="off"
        className={cn(
          floatingSurfaceElevationClassName,
          "z-50 origin-[var(--radix-tooltip-content-transform-origin)] max-h-[min(16rem,var(--radix-tooltip-content-available-height))] overflow-x-hidden overflow-y-auto overscroll-contain rounded-control px-3 py-1.5 text-caption",
          "motion-safe:data-[state=delayed-open]:animate-in motion-safe:data-[state=delayed-open]:fade-in-0 motion-safe:data-[state=delayed-open]:zoom-in-95 motion-safe:data-[state=delayed-open]:duration-150",
          "motion-safe:data-[state=delayed-open]:data-[side=bottom]:slide-in-from-top-1 motion-safe:data-[state=delayed-open]:data-[side=top]:slide-in-from-bottom-1 motion-safe:data-[state=delayed-open]:data-[side=left]:slide-in-from-right-1 motion-safe:data-[state=delayed-open]:data-[side=right]:slide-in-from-left-1",
          "motion-safe:data-[state=instant-open]:animate-in motion-safe:data-[state=instant-open]:fade-in-0 motion-safe:data-[state=instant-open]:duration-100",
          "motion-reduce:animate-none",
          className,
        )}
        {...props}
      />
    </TooltipPrimitive.Portal>
  );
});
TooltipContent.displayName = TooltipPrimitive.Content.displayName;

export { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger };
