import { useEffect, useId, useRef, useState, type ComponentPropsWithoutRef, type ReactNode } from "react";

import { cn } from "@/lib/utils";
import { afterExit } from "./dom-effects";

type ContentProps = Pick<ComponentPropsWithoutRef<"div">, "id" | "className" | "onKeyDown"> & {
  open: boolean;
  children: ReactNode;
  onExitComplete?: () => void;
};

export function DisclosureContent({ open, children, className, onExitComplete, ...props }: ContentProps) {
  const node = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open && onExitComplete) return afterExit(onExitComplete, node.current);
  }, [open, onExitComplete]);
  return (
    <div ref={node} {...props} className="inline-disclosure" data-state={open ? "open" : "closed"}
      {...(!open && { "aria-hidden": true, inert: "" })}>
      <div className="inline-disclosure-clip">
        <div className={cn("inline-disclosure-content", className)}>{children}</div>
      </div>
    </div>
  );
}

export function Disclosure({
  summary, children, className, summaryClassName, contentClassName, initialOpen = false, openSignal,
}: {
  summary: ReactNode;
  children: ReactNode;
  className?: string;
  summaryClassName?: string;
  contentClassName?: string;
  initialOpen?: boolean;
  openSignal?: number;
}) {
  const [open, setOpen] = useState(initialOpen);
  const handledSignal = useRef<number | undefined>(undefined);
  const id = useId();
  useEffect(() => {
    if (openSignal && openSignal !== handledSignal.current) {
      handledSignal.current = openSignal;
      setOpen(true);
    }
  }, [openSignal]);
  return (
    <div className={className}>
      <button
        type="button"
        className={cn("group/disclosure w-full select-none text-start", summaryClassName)}
        data-state={open ? "open" : "closed"}
        aria-expanded={open}
        aria-controls={id}
        onClick={() => setOpen((value) => !value)}
      >
        {summary}
      </button>
      <DisclosureContent id={id} open={open} className={contentClassName}>
        {children}
      </DisclosureContent>
    </div>
  );
}
