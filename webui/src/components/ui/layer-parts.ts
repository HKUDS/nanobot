import { cloneElement, createElement, forwardRef, type ElementRef, type ForwardRefExoticComponent, type ReactElement, type RefAttributes } from "react";
import type { DialogOverlayProps } from "@radix-ui/react-dialog";
import { cn } from "@/lib/utils";

// Decoration only. Keep the Radix part's own props (including asChild), ref and name.
export function layerPart<P extends { className?: string }>(Part: ForwardRefExoticComponent<P>, ...base: string[]) {
  const Styled = forwardRef<ElementRef<typeof Part>, P>((props, ref) =>
    createElement(Part, { ...props, ref, className: cn(...base, props.className) } as P));
  Styled.displayName = Part.displayName;
  return Styled;
}

export const modalFooter = "flex flex-col-reverse gap-2 sm:flex-row sm:justify-end";
export const compactModalFooter = "flex-row flex-wrap items-center justify-end "
  + "[&>button]:h-auto [&>button]:min-h-10 [&>button]:max-w-full [&>button]:whitespace-normal [&>button]:[overflow-wrap:anywhere] "
  + "[&>button]:rounded-full [&>button]:px-3 [&>button]:text-ui sm:[&>button]:min-h-9 sm:[&>button]:px-4";
export const modalDescription = "text-pretty text-sm text-muted-foreground";
export const modalTitle = "select-none text-balance text-lg font-semibold";

// Presence on the portal needs the animated content's ref, not the positioning div.
export const ModalViewport = forwardRef<HTMLDivElement, {
  overlay: ReactElement<DialogOverlayProps>;
  children: ReactElement<RefAttributes<HTMLDivElement>>;
  bottom?: boolean;
}>(function ModalViewport({ overlay, bottom, children }, ref) {
  const className = "fixed inset-x-0 bottom-auto top-[var(--app-viewport-top,0px)] z-50 flex h-[var(--app-viewport-height,100%)] items-start justify-center "
    + (bottom ? "overflow-clip overscroll-contain" : "overflow-y-auto overscroll-contain p-4");
  return cloneElement(overlay, { forceMount: true }, createElement("div", { className }, cloneElement(children, { ref })));
});
