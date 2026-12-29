import { useEffect, useRef, useState, type ReactNode } from "react";
import { CircleHelp } from "@/icons";

import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { HoverHintProvider } from "@/components/ui/tooltip-primitives";

export function SettingsHint({ children, description }: { children: ReactNode; description: ReactNode }) {
  const [open, setOpen] = useState(false);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  const pointerOpen = useRef(false);

  useEffect(() => {
    if (!open) return;
    const onDocumentPointerDown = (event: PointerEvent) => {
      const target = event.target as Node | null;
      if (triggerRef.current?.contains(target) || contentRef.current?.contains(target)) return;
      setOpen(false);
    };
    document.addEventListener("pointerdown", onDocumentPointerDown);
    return () => document.removeEventListener("pointerdown", onDocumentPointerDown);
  }, [open]);

  return (
    <HoverHintProvider>
      <Tooltip open={open} onOpenChange={setOpen}>
        <TooltipTrigger asChild>
          <button
            ref={triggerRef}
            type="button"
            onPointerDown={() => { pointerOpen.current = open; }}
            onClick={event => {
              event.preventDefault();
              if (event.detail === 0) return setOpen(current => !current);
              setOpen(!pointerOpen.current);
              pointerOpen.current = false;
            }}
            className="group/hint touch-target-48 inline-flex max-w-full cursor-help items-center justify-center gap-1 rounded-sm text-start outline-none focus-visible:ring-2 focus-visible:ring-ring"
          >
            <span className="min-w-0">{children}</span>
            <CircleHelp
              aria-hidden="true"
              className="inline-block h-3.5 w-3.5 shrink-0 text-muted-foreground opacity-60 transition-opacity group-hover/hint:opacity-90"
            />
          </button>
        </TooltipTrigger>
        <TooltipContent ref={contentRef} side="top" className="max-w-[min(22rem,calc(100vw-2rem))] select-text whitespace-normal text-pretty leading-5">
          {description}
        </TooltipContent>
      </Tooltip>
    </HoverHintProvider>
  );
}
