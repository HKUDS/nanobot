import * as React from "react";
import * as TooltipPrimitive from "@radix-ui/react-tooltip";

import { floatingSurfaceElevationClassName } from "@/components/ui/floating-surface";
import { useOverlaySurfaceRef } from "@/lib/dom-overlays";
import { cn } from "@/lib/utils";

const HasTooltipProvider = React.createContext(false);

function TooltipProvider({ children, delayDuration, disableHoverableContent }: Omit<React.ComponentPropsWithoutRef<typeof TooltipPrimitive.Provider>, "skipDelayDuration">) {
  return (
    <HasTooltipProvider.Provider value>
      <TooltipPrimitive.Provider delayDuration={delayDuration ?? 500} disableHoverableContent={disableHoverableContent}>
        {children}
      </TooltipPrimitive.Provider>
    </HasTooltipProvider.Provider>
  );
}
export function HoverHintProvider({ children }: { children: React.ReactNode }) {
  return React.useContext(HasTooltipProvider) ? <>{children}</> : <TooltipProvider>{children}</TooltipProvider>;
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
        data-lg-refract="off"
        className={cn(
          floatingSurfaceElevationClassName,
          "z-50 origin-[var(--radix-tooltip-content-transform-origin)] overflow-hidden rounded-control px-3 py-1.5 text-caption animate-in fade-in-0 zoom-in-95 motion-reduce:animate-none",
          className,
        )}
        {...props}
      />
    </TooltipPrimitive.Portal>
  );
});
TooltipContent.displayName = TooltipPrimitive.Content.displayName;

export { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger };
