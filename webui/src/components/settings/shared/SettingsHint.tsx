import { useState, type ReactNode } from "react";

import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@/components/ui/tooltip";

export function SettingsHint({ children, description }: { children: ReactNode; description: string }) {
  const [open, setOpen] = useState(false);
  return (
    <TooltipProvider>
      <Tooltip open={open} onOpenChange={setOpen}>
        <TooltipTrigger asChild>
          <button
            type="button"
            onClick={(event) => { event.preventDefault(); setOpen(true); }}
            className="touch-target-48 inline-flex max-w-full cursor-help items-center justify-center rounded-sm text-left outline-none focus-visible:ring-2 focus-visible:ring-ring"
          >
            {children}
          </button>
        </TooltipTrigger>
        <TooltipContent side="top" className="max-w-[min(22rem,calc(100vw-2rem))] select-none whitespace-normal text-pretty leading-5">
          {description}
        </TooltipContent>
      </Tooltip>
    </TooltipProvider>
  );
}
