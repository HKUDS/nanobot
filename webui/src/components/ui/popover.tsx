import { forwardRef } from "react";
import * as Primitive from "@radix-ui/react-popover";
import { useFloatingLayer } from "./floating-portal";

export const Popover = Primitive.Root;
export const PopoverAnchor = Primitive.Anchor;
export const PopoverTrigger = Primitive.Trigger;

interface PopoverContentProps extends Primitive.PopoverContentProps {
  portalContainer?: HTMLElement | null;
  motionClassName?: string;
}

const size = "origin-[var(--radix-popover-content-transform-origin)] max-h-[min(var(--radix-popover-content-available-height),28rem)]";

export const PopoverContent = forwardRef<HTMLDivElement, PopoverContentProps>(({
  className, sideOffset = 4, portalContainer, motionClassName, ...props
}, ref) => {
  const { container, surface } = useFloatingLayer("dialog", ref, size, className, portalContainer, motionClassName);
  return (
    <Primitive.Portal container={container}>
      <Primitive.Content {...surface} sideOffset={sideOffset} collisionBoundary={container}
        collisionPadding={container ? 8 : 0} {...props} />
    </Primitive.Portal>
  );
});
PopoverContent.displayName = Primitive.Content.displayName;
