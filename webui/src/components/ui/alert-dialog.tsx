import { forwardRef, type HTMLAttributes, type ReactNode } from "react";
import * as Alert from "@radix-ui/react-alert-dialog";
import { useOverlaySurfaceRef } from "@/lib/dom-overlays";
import { cn } from "@/lib/utils";
import { buttonVariants } from "./button";
import { layerFade, modalOverlayClassName, modalSurfaceClassName, safeAnimation } from "./floating-surface";
import { compactModalFooter, layerPart, ModalViewport, modalDescription, modalFooter, modalTitle } from "./layer-parts";

export const compactAlert = {
  content: "max-w-[26rem] grid-cols-1 gap-5 p-5 sm:p-6 [overflow-wrap:anywhere]",
  header: "space-y-1.5 text-start",
  title: "text-base tracking-tight",
  footer: compactModalFooter,
  cancel: "mt-0 border-0",
  destructive: "gap-1.5 bg-destructive/10 text-destructive hover:bg-destructive/20 disabled:hover:bg-destructive/10",
};

export const AlertDialog = Alert.Root;
export const AlertDialogTitle = layerPart(Alert.Title, modalTitle);
export const AlertDialogDescription = layerPart(Alert.Description, modalDescription);
export const AlertDialogAction = layerPart(Alert.Action, buttonVariants());
export const AlertDialogCancel = layerPart(Alert.Cancel, buttonVariants({ variant: "outline" }), "mt-2 sm:mt-0");

export const AlertDialogContent = forwardRef<HTMLDivElement, Alert.AlertDialogContentProps>(({ className, ...props }, ref) => {
  const surface = useOverlaySurfaceRef("dialog", ref);
  return (
    <Alert.Portal>
      <ModalViewport ref={surface} overlay={<Alert.Overlay className={cn(modalOverlayClassName)} />}>
        <Alert.Content {...props} className={cn(
          modalSurfaceClassName,
          "my-auto grid w-full max-w-lg origin-center gap-4 rounded-modal p-6 duration-200",
          safeAnimation, layerFade, "data-[state=closed]:zoom-out-95 data-[state=open]:zoom-in-95", className,
        )} />
      </ModalViewport>
    </Alert.Portal>
  );
});
AlertDialogContent.displayName = Alert.Content.displayName;

export function AlertDialogHeader({ className, ...props }: HTMLAttributes<HTMLDivElement>) {
  return <div className={cn("flex flex-col space-y-2 text-center sm:text-start", className)} {...props} />;
}

export function AlertDialogFooter({ className, ...props }: HTMLAttributes<HTMLDivElement>) {
  return <div className={cn(modalFooter, className)} {...props} />;
}

export function CompactConfirmation({
  open, onDismiss, title, description, children, cancelLabel, confirmLabel, onConfirm,
  destructive = true, disabled, onCloseAutoFocus,
}: {
  open: boolean;
  onDismiss: () => void;
  title: string;
  description: string;
  children?: ReactNode;
  cancelLabel: string;
  confirmLabel: string;
  onConfirm: () => void;
  destructive?: boolean;
  disabled?: boolean;
  onCloseAutoFocus?: Alert.AlertDialogContentProps["onCloseAutoFocus"];
}) {
  return (
    <AlertDialog open={open} onOpenChange={next => { if (!next) onDismiss(); }}>
      <AlertDialogContent className={compactAlert.content} onCloseAutoFocus={onCloseAutoFocus}>
        <AlertDialogHeader className={compactAlert.header}>
          <AlertDialogTitle className={compactAlert.title}>{title}</AlertDialogTitle>
          <AlertDialogDescription className="text-ui">{description}</AlertDialogDescription>
        </AlertDialogHeader>
        {children}
        <AlertDialogFooter className={compactAlert.footer}>
          <AlertDialogCancel className={compactAlert.cancel}>{cancelLabel}</AlertDialogCancel>
          <AlertDialogAction className={destructive ? compactAlert.destructive : undefined} disabled={disabled} onClick={onConfirm}>
            {confirmLabel}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
