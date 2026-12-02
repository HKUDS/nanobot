export const floatingSurfaceElevationClassName =
  "bg-popover text-popover-foreground ring-1 ring-inset ring-border/70 shadow-[0_12px_32px_-8px_rgba(15,23,42,0.11),0_2px_6px_-1px_rgba(15,23,42,0.05)] dark:ring-white/[0.1] dark:shadow-[0_16px_36px_-8px_rgba(0,0,0,0.45)]";

export const floatingSurfaceVisualClassName =
  `rounded-floating p-1.5 ${floatingSurfaceElevationClassName}`;

// A content-owned exit can keep the overlay mounted after its fade finishes.
// Retain the transparent final frame until the modal's presence unmounts it.
export const modalOverlayClassName =
  "fixed inset-0 z-50 bg-black/25 backdrop-blur-[8px] data-[state=open]:animate-in data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=closed]:fill-mode-forwards data-[state=open]:fade-in-0";

export const modalSurfaceClassName =
  "outline-none bg-background text-foreground shadow-[0_12px_36px_rgba(15,23,42,0.12)] dark:bg-popover dark:shadow-[0_18px_44px_rgba(0,0,0,0.32)]";

export const sidePanelSurfaceClassName =
  "side-panel-surface outline-none bg-background text-foreground dark:bg-popover overflow-hidden rounded-[24px]";

export const floatingSurfaceClassName =
  `${floatingSurfaceVisualClassName} z-50 overflow-x-hidden overflow-y-auto overscroll-contain zen-no-scrollbar`;

export const floatingSurfaceMotionClassName =
  "data-[state=open]:animate-in data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=open]:fade-in-0 " +
  "data-[state=open]:zoom-in-[0.98] data-[state=closed]:zoom-out-[0.98] " +
  "data-[side=bottom]:slide-in-from-top-1 data-[side=bottom]:slide-out-to-top-1 " +
  "data-[side=top]:slide-in-from-bottom-1 data-[side=top]:slide-out-to-bottom-1 " +
  "data-[side=right]:slide-in-from-left-1 data-[side=right]:slide-out-to-left-1 " +
  "data-[side=left]:slide-in-from-right-1 data-[side=left]:slide-out-to-right-1 " +
  "transition-none data-[state=open]:duration-150 data-[state=closed]:duration-100 ease-out " +
  "motion-reduce:data-[state=open]:animate-none motion-reduce:data-[state=closed]:animate-none";

export const floatingItemClassName =
  "relative flex min-h-8 select-none items-center gap-2 rounded-control px-2.5 py-1.5 text-[13px] text-foreground/75 outline-none transition-colors [&>svg]:h-3.5 [&>svg]:w-3.5 [&>svg]:shrink-0";

export const floatingItemFocusClassName =
  "focus:bg-foreground/[0.055] focus:text-foreground dark:focus:bg-white/[0.08]";

export const floatingPanelClassName =
  "flex w-[17.5rem] max-w-[calc(100vw-1rem)] flex-col overflow-hidden p-1.5";

export const floatingPanelHeaderClassName =
  "mb-1 flex min-h-7 shrink-0 items-center justify-between gap-1 border-b border-border/60 pb-1";

export const floatingPanelTitleClassName =
  "min-w-0 flex-1 truncate text-[11.5px] font-medium text-muted-foreground";

export const floatingPanelListClassName =
  "min-h-0 space-y-0.5 overflow-y-auto overscroll-contain [overflow-anchor:none] [scrollbar-width:none] [&::-webkit-scrollbar]:hidden";

export const floatingPanelRowClassName =
  "host-no-drag flex min-h-8 w-full items-center gap-2 rounded-control px-2.5 py-1.5 text-start text-[13px] text-foreground/80 transition-colors hover:bg-foreground/[0.055] hover:text-foreground focus-visible:bg-foreground/[0.07] focus-visible:text-foreground";

export const floatingPanelEmptyClassName =
  "px-2.5 py-3 text-[13px] text-muted-foreground";

export const floatingPanelFooterClassName =
  "mt-1 shrink-0 border-t border-border/60 pt-1";
