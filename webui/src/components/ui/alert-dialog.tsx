import { forwardRef, type HTMLAttributes } from "react";
import * as Alert from "@radix-ui/react-alert-dialog";
import { useOverlaySurfaceRef } from "@/lib/dom-overlays";
import { cn } from "@/lib/utils";
import { buttonVariants } from "./button";
import { layerFade, modalOverlayClassName, modalSurfaceClassName, safeAnimation } from "./floating-surface";
import { layerPart, ModalViewport, modalDescription, modalFooter, modalTitle } from "./layer-parts";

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
