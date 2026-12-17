import * as React from "react";
import * as DialogPrimitive from "@radix-ui/react-dialog";
import { X } from "@/icons";
import { cva, type VariantProps } from "class-variance-authority";
import { useTranslation } from "react-i18next";

import { useOverlaySurfaceRef } from "@/lib/dom-overlays";
import { cn } from "@/lib/utils";
import { modalOverlayClassName, sidePanelSurfaceClassName } from "./floating-surface";

const Sheet = DialogPrimitive.Root;
const SheetTrigger = DialogPrimitive.Trigger;
const SheetPortal = DialogPrimitive.Portal;

const SheetOverlay = React.forwardRef<
  React.ElementRef<typeof DialogPrimitive.Overlay>,
  React.ComponentPropsWithoutRef<typeof DialogPrimitive.Overlay>
>(({ className, ...props }, ref) => (
  <DialogPrimitive.Overlay
    ref={ref}
    className={cn(
      "fixed inset-0 z-50 bg-black/40",
      "data-[state=open]:animate-in data-[state=closed]:animate-out",
      "data-[state=closed]:fade-out-0 data-[state=open]:fade-in-0",
      "motion-reduce:data-[state=open]:animate-none motion-reduce:data-[state=closed]:animate-none",
      className,
    )}
    {...props}
  />
));
SheetOverlay.displayName = DialogPrimitive.Overlay.displayName;

const sheetVariants = cva(
  "z-50 flex flex-col gap-4 text-foreground outline-none ease-out",
  {
    variants: {
      side: {
        top: cn(
          "fixed liquid-glass-modal inset-x-0 top-0",
          "data-[state=closed]:slide-out-to-top data-[state=open]:slide-in-from-top",
        ),
        bottom: cn(
          "relative mt-auto w-full overflow-y-auto overscroll-contain liquid-glass-modal",
          "data-[state=closed]:slide-out-to-bottom data-[state=open]:slide-in-from-bottom",
        ),
        left: cn(
          "fixed inset-y-2 left-2 w-3/4 max-w-[calc(100vw-1rem)] sm:max-w-sm",
          sidePanelSurfaceClassName,
          "data-[state=closed]:slide-out-to-left-4 data-[state=open]:slide-in-from-left-4",
        ),
        right: cn(
          "fixed inset-y-2 right-2 w-3/4 max-w-[calc(100vw-1rem)] sm:max-w-sm",
          sidePanelSurfaceClassName,
          "data-[state=closed]:slide-out-to-right-4 data-[state=open]:slide-in-from-right-4",
        ),
      },
    },
    defaultVariants: {
      side: "right",
    },
  },
);

interface SheetContentProps
  extends React.ComponentPropsWithoutRef<typeof DialogPrimitive.Content>,
    VariantProps<typeof sheetVariants> {
  closeButtonClassName?: string;
  showCloseButton?: boolean;
  overlayClassName?: string;
}

const SheetBottomPositionedContent = React.forwardRef<
  React.ElementRef<typeof DialogPrimitive.Content>,
  React.ComponentPropsWithoutRef<typeof DialogPrimitive.Content> & {
    overlayClassName?: string;
  }
>(({ overlayClassName, style, ...props }, ref) => (
  <SheetOverlay forceMount className={overlayClassName}>
    <div
      className="fixed inset-0 z-50 flex items-start justify-center overflow-clip overscroll-contain"
      style={{
        top: "var(--app-viewport-top, 0px)",
        height: "var(--app-viewport-height, 100%)",
        bottom: "auto",
      }}
    >
      <DialogPrimitive.Content
        ref={ref}
        style={{
          maxHeight: "min(85dvh, var(--app-viewport-height, 100dvh))",
          ...style,
        }}
        {...props}
      />
    </div>
  </SheetOverlay>
));
SheetBottomPositionedContent.displayName = "SheetBottomPositionedContent";

const SheetContent = React.forwardRef<
  React.ElementRef<typeof DialogPrimitive.Content>,
  SheetContentProps
>((
  {
    side = "right",
    className,
    children,
    closeButtonClassName,
    showCloseButton = true,
    overlayClassName,
    ...props
  },
  ref,
) => {
  const { t } = useTranslation();
  const surfaceRef = useOverlaySurfaceRef("dialog", ref);
  const contentClassName = cn(
    sheetVariants({ side }),
    "data-[state=open]:animate-in data-[state=closed]:animate-out",
    "data-[state=open]:fade-in-0 data-[state=closed]:fade-out-0 duration-200 motion-reduce:transition-none",
    "motion-reduce:data-[state=open]:animate-none motion-reduce:data-[state=closed]:animate-none",
    className,
  );
  const inner = (
    <>
      {children}
      {showCloseButton ? (
        <DialogPrimitive.Close
          className={cn(
            "icon-action absolute end-2 top-2 grid size-10 place-items-center rounded-full opacity-70 ring-offset-background transition-[opacity,scale] duration-150 motion-reduce:transition-none",
            "hover:opacity-100 focus:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2",
            "disabled:pointer-events-none",
            closeButtonClassName,
          )}
        >
          <X className="h-4 w-4" />
          <span className="sr-only">{t("common.close")}</span>
        </DialogPrimitive.Close>
      ) : null}
    </>
  );
  return (
    <SheetPortal>
      {side === "bottom" ? (
        <SheetBottomPositionedContent
          ref={surfaceRef}
          overlayClassName={overlayClassName}
          className={contentClassName}
          {...props}
        >
          {inner}
        </SheetBottomPositionedContent>
      ) : (
        <>
          <SheetOverlay className={cn((side === "right" || side === "left") && modalOverlayClassName, overlayClassName)} />
          <DialogPrimitive.Content
            ref={surfaceRef}
            className={contentClassName}
            {...props}
          >
            {inner}
          </DialogPrimitive.Content>
        </>
      )}
    </SheetPortal>
  );
});
SheetContent.displayName = DialogPrimitive.Content.displayName;

const SheetTitle = React.forwardRef<
  React.ElementRef<typeof DialogPrimitive.Title>,
  React.ComponentPropsWithoutRef<typeof DialogPrimitive.Title>
>(({ className, ...props }, ref) => (
  <DialogPrimitive.Title
    ref={ref}
    className={cn("select-none text-lg font-semibold text-foreground", className)}
    {...props}
  />
));
SheetTitle.displayName = DialogPrimitive.Title.displayName;

const SheetDescription = React.forwardRef<
  React.ElementRef<typeof DialogPrimitive.Description>,
  React.ComponentPropsWithoutRef<typeof DialogPrimitive.Description>
>(({ className, ...props }, ref) => (
  <DialogPrimitive.Description
    ref={ref}
    className={cn("text-sm text-muted-foreground", className)}
    {...props}
  />
));
SheetDescription.displayName = DialogPrimitive.Description.displayName;

export { Sheet, SheetTrigger, SheetContent, SheetDescription, SheetTitle };
