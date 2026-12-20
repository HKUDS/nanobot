import * as React from "react";
import * as PopoverPrimitive from "@radix-ui/react-popover";

import {
  floatingSurfaceClassName,
  floatingSurfaceMotionClassName,
} from "@/components/ui/floating-surface";
import { useOverlaySurfaceRef } from "@/lib/dom-overlays";
import { cn } from "@/lib/utils";
import { useFloatingPortal } from "@/components/ui/floating-portal";

const Popover = PopoverPrimitive.Root;
const PopoverAnchor = PopoverPrimitive.Anchor;
const PopoverTrigger = PopoverPrimitive.Trigger;

interface PopoverContentProps
  extends React.ComponentPropsWithoutRef<typeof PopoverPrimitive.Content> {
  portalContainer?: HTMLElement | null;
  motionClassName?: string;
}

const PopoverContent = React.forwardRef<
  React.ElementRef<typeof PopoverPrimitive.Content>,
  PopoverContentProps
>(({ className, sideOffset = 4, portalContainer, motionClassName = floatingSurfaceMotionClassName, ...props }, ref) => {
  const dialogContainer = useFloatingPortal();
  const container = portalContainer ?? dialogContainer ?? undefined;
  // Radix renders Popover.Content as role="dialog".
  const surfaceRef = useOverlaySurfaceRef("dialog", ref);
  return (
  <PopoverPrimitive.Portal container={container}>
    <PopoverPrimitive.Content
      ref={surfaceRef}
      sideOffset={sideOffset}
      collisionBoundary={container}
      collisionPadding={container ? 8 : 0}
      className={cn(
        floatingSurfaceClassName,
        motionClassName,
        "origin-[var(--radix-popover-content-transform-origin)] max-h-[min(var(--radix-popover-content-available-height),28rem)]",
        className,
      )}
      {...props}
    />
  </PopoverPrimitive.Portal>
  );
});
PopoverContent.displayName = PopoverPrimitive.Content.displayName;

export {
  Popover,
  PopoverAnchor,
  PopoverContent,
  PopoverTrigger,
};
