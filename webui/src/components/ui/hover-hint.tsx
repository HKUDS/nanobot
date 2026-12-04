import * as React from "react";

import { HoverHintProvider, Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip-primitives";
import { cn } from "@/lib/utils";

export function HoverHint({ content, children, enabled = true, side = "top", align = "center", sideOffset, contentClassName, triggerRef }: {
  triggerRef?: React.Ref<HTMLButtonElement>;
  content: React.ReactNode;
  children: React.ReactElement;
  enabled?: boolean;
  side?: React.ComponentPropsWithoutRef<typeof TooltipContent>["side"];
  align?: React.ComponentPropsWithoutRef<typeof TooltipContent>["align"];
  sideOffset?: number;
  contentClassName?: string;
}) {
  const [open, setOpen] = React.useState(false);
  React.useEffect(() => { if (!enabled) setOpen(false); }, [enabled]);
  return (
    <HoverHintProvider>
      <Tooltip disableHoverableContent open={enabled && open} onOpenChange={(next) => setOpen(enabled && next)}>
        <TooltipTrigger asChild ref={triggerRef}
          onFocus={enabled ? undefined : (event) => event.preventDefault()}
          onPointerMove={enabled ? undefined : (event) => event.preventDefault()}>{children}</TooltipTrigger>
        {enabled && open ? <TooltipContent side={side} align={align} sideOffset={sideOffset}
          className={cn("max-w-[min(28rem,calc(100vw-2rem))] whitespace-pre-wrap break-words", contentClassName)}>
          {content}
        </TooltipContent> : null}
      </Tooltip>
    </HoverHintProvider>
  );
}

