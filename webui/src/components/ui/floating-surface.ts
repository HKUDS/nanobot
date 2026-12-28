import { useCallback, useRef } from "react";

export const floatingSurfaceElevationClassName =
  "liquid-glass-panel text-popover-foreground";

const floatingSurfaceVisualClassName =
  `rounded-floating p-1.5 ${floatingSurfaceElevationClassName}`;

export const layerAnimation = "data-[state=open]:animate-in data-[state=closed]:animate-out";
export const layerFade = "data-[state=closed]:fade-out-0 data-[state=open]:fade-in-0";
export const layerReducedMotion = "motion-reduce:data-[state=open]:animate-none motion-reduce:data-[state=closed]:animate-none";
export const safeAnimation = "motion-safe:data-[state=open]:animate-in motion-safe:data-[state=closed]:animate-out";

export const modalOverlayClassName =
  `fixed inset-0 z-50 bg-black/25 backdrop-blur-[8px] ${safeAnimation} data-[state=closed]:fade-out-0 data-[state=closed]:fill-mode-forwards data-[state=open]:fade-in-0`;

export const modalSurfaceClassName =
  "liquid-glass-modal outline-none text-foreground";

export const sidePanelSurfaceClassName =
  "side-panel-surface liquid-glass-modal outline-none text-foreground overflow-hidden rounded-[24px]";

export const floatingSurfaceClassName =
  `${floatingSurfaceVisualClassName} z-[60] overflow-x-hidden overflow-y-auto overscroll-contain zen-no-scrollbar`;

export const floatingSurfaceMotionClassName =
  `${layerAnimation} ${layerFade} ` +
  "data-[state=open]:zoom-in-[0.98] data-[state=closed]:zoom-out-[0.98] " +
  "data-[side=bottom]:slide-in-from-top-1 data-[side=bottom]:slide-out-to-top-1 " +
  "data-[side=top]:slide-in-from-bottom-1 data-[side=top]:slide-out-to-bottom-1 " +
  "data-[side=right]:slide-in-from-left-1 data-[side=right]:slide-out-to-left-1 " +
  "data-[side=left]:slide-in-from-right-1 data-[side=left]:slide-out-to-right-1 " +
  `transition-none data-[state=open]:duration-150 data-[state=closed]:duration-100 ease-out ${layerReducedMotion}`;

export const floatingItemClassName =
  "glass-item relative flex min-h-8 [@media(pointer:coarse)]:min-h-11 select-none items-center gap-2 rounded-control px-2.5 py-1.5 text-ui text-foreground/75 outline-none transition-colors focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring [&>svg:not([class*='h-'])]:h-4 [&>svg:not([class*='w-'])]:w-4 [&>svg]:shrink-0";

export const floatingItemFocusClassName =
  "focus:bg-foreground/[0.055] focus:text-foreground dark:focus:bg-white/[0.08]";

export const floatingPanelClassName =
  "flex w-[17.5rem] max-w-[calc(100vw-1rem)] flex-col overflow-hidden p-1.5";

export const floatingPanelHeaderClassName =
  "mb-1 flex min-h-7 shrink-0 items-center justify-between gap-1 border-b border-foreground/[0.08] pb-1";

export const floatingPanelTitleClassName =
  "min-w-0 flex-1 select-none truncate text-ui-micro text-muted-foreground";

export const floatingPanelListClassName =
  "min-h-0 space-y-0.5 overflow-y-auto overscroll-contain [overflow-anchor:none] [scrollbar-width:none] [&::-webkit-scrollbar]:hidden";

export const fadingPanelListClassName =
  `${floatingPanelListClassName} data-[more-below]:[mask-image:linear-gradient(to_bottom,black_calc(100%-16px),transparent)] ` +
  "forced-colors:![mask-image:none] forced-colors:[scrollbar-width:auto] forced-colors:[&::-webkit-scrollbar]:block";

export function useFloatingListEnd() {
  const observer = useRef<IntersectionObserver | null>(null);
  return useCallback((end: HTMLElement | null) => {
    observer.current?.disconnect();
    observer.current = null;
    const list = end?.parentElement;
    if (!end || !list) return;
    observer.current = new IntersectionObserver((entries) => {
      list.toggleAttribute("data-more-below", !entries[entries.length - 1].isIntersecting);
    }, { root: list, rootMargin: "0px 0px 1px" });
    observer.current.observe(end);
  }, []);
}

export const floatingPanelRowClassName =
  "glass-item host-no-drag flex min-h-8 [@media(pointer:coarse)]:min-h-11 w-full items-center gap-2 rounded-control px-2.5 py-1.5 text-start text-ui text-foreground/80 outline-none transition-colors hover:bg-foreground/[0.055] hover:text-foreground focus-visible:bg-foreground/[0.07] focus-visible:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring";

export const floatingPanelEmptyClassName =
  "px-2.5 py-3 text-ui text-muted-foreground";

export const floatingPanelFooterClassName =
  "mt-1 shrink-0 border-t border-foreground/[0.08] pt-1";
