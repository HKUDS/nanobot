import { forwardRef } from "react";
import * as Dialog from "@radix-ui/react-dialog";
import { X } from "@/icons";
import { useTranslation } from "react-i18next";

import { useOverlaySurfaceRef } from "@/lib/dom-overlays";
import { cn } from "@/lib/utils";
import { layerAnimation, layerFade, layerReducedMotion, modalOverlayClassName, sidePanelSurfaceClassName } from "./floating-surface";
import { layerPart, ModalViewport } from "./layer-parts";

export const Sheet = Dialog.Root;
export const SheetTrigger = Dialog.Trigger;
export const SheetTitle = layerPart(Dialog.Title, "select-none text-lg font-semibold text-foreground");
export const SheetDescription = layerPart(Dialog.Description, "text-sm text-muted-foreground");

const sheetSides = {
  top: "fixed liquid-glass-modal inset-x-0 top-0 data-[state=closed]:slide-out-to-top data-[state=open]:slide-in-from-top",
  bottom: "relative bottom-0 mt-auto w-full overflow-y-auto overscroll-contain liquid-glass-modal data-[state=closed]:slide-out-to-bottom data-[state=open]:slide-in-from-bottom",
  left: cn("fixed inset-y-2 left-2 w-3/4 max-w-[calc(100vw-1rem)] sm:max-w-sm", sidePanelSurfaceClassName,
    "data-[state=closed]:slide-out-to-left-4 data-[state=open]:slide-in-from-left-4"),
  right: cn("fixed inset-y-2 right-2 w-3/4 max-w-[calc(100vw-1rem)] sm:max-w-sm", sidePanelSurfaceClassName,
    "data-[state=closed]:slide-out-to-right-4 data-[state=open]:slide-in-from-right-4"),
};

interface SheetContentProps extends Dialog.DialogContentProps {
  side?: keyof typeof sheetSides | null;
  closeButtonClassName?: string;
  showCloseButton?: boolean;
  overlayClassName?: string;
}

export const SheetContent = forwardRef<HTMLDivElement, SheetContentProps>(({
  side = "right", className, children, closeButtonClassName, showCloseButton = true, overlayClassName, style, ...props
}, ref) => {
  const { t } = useTranslation();
  const surface = useOverlaySurfaceRef("dialog", ref);
  const bottom = side === "bottom";
  const overlay = <Dialog.Overlay className={cn(
    "fixed inset-0 z-50 bg-black/40", layerAnimation, layerFade, layerReducedMotion,
    cn((side === "right" || side === "left") && modalOverlayClassName, overlayClassName),
  )} />;
  const content = (
    <Dialog.Content {...props} ref={bottom ? undefined : surface}
      style={bottom ? { maxHeight: "min(85dvh, var(--app-viewport-height, 100dvh))", ...style } : style}
      className={cn(
        "z-50 flex flex-col gap-4 text-foreground outline-none ease-out", side && sheetSides[side], layerAnimation,
        layerFade, "duration-200 motion-reduce:transition-none", layerReducedMotion, className,
      )}>
      {children}
      {showCloseButton && (
        <Dialog.Close className={cn(
          "icon-action absolute end-2 top-2 grid size-10 place-items-center rounded-full opacity-70 ring-offset-background transition-[opacity,scale] duration-150 motion-reduce:transition-none",
          "hover:opacity-100 focus:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 disabled:pointer-events-none",
          closeButtonClassName,
        )}>
          <X className="h-4 w-4" />
          <span className="sr-only">{t("common.close")}</span>
        </Dialog.Close>
      )}
    </Dialog.Content>
  );
  return <Dialog.Portal>{bottom
    ? <ModalViewport bottom overlay={overlay} ref={surface}>{content}</ModalViewport>
    : <>{overlay}{content}</>}
  </Dialog.Portal>;
});
SheetContent.displayName = Dialog.Content.displayName;
