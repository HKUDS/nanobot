import * as React from "react";
import * as DialogPrimitive from "@radix-ui/react-dialog";
import { X } from "@/icons";
import { useTranslation } from "react-i18next";

import {
  modalOverlayClassName,
  modalSurfaceClassName,
} from "@/components/ui/floating-surface";
import { useOverlaySurfaceRef } from "@/lib/dom-overlays";
import { cn } from "@/lib/utils";
import { FloatingPortalContext } from "@/components/ui/floating-portal";

const Dialog = DialogPrimitive.Root;
const DialogTrigger = DialogPrimitive.Trigger;
const DialogClose = DialogPrimitive.Close;
const DialogPortal = DialogPrimitive.Portal;
export const DialogLayoutContext = React.createContext<HTMLElement | null>(null);
const DialogCloseContext = React.createContext(false);

const dialogHeaderIconButtonClassName =
  "icon-action relative grid h-8 w-8 shrink-0 place-items-center rounded-full text-muted-foreground outline-none transition-[color,scale] duration-150 motion-reduce:transition-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background disabled:pointer-events-none";

interface DialogCloseButtonProps
  extends Omit<React.ButtonHTMLAttributes<HTMLButtonElement>, "children"> {
  label?: string;
}

const DialogCloseButton = React.forwardRef<HTMLButtonElement, DialogCloseButtonProps>(
  ({ className, label, onClick, type = "button", ...props }, ref) => {
    const { t } = useTranslation();
    const ariaLabel = label ?? t("common.close");
    const buttonClassName = cn(dialogHeaderIconButtonClassName, className);
    if (onClick) {
      return (
        <button
          ref={ref}
          type={type}
          aria-label={ariaLabel}
          onClick={onClick}
          className={buttonClassName}
          {...props}
        >
          <X className="h-4 w-4" aria-hidden />
        </button>
      );
    }
    return (
      <DialogPrimitive.Close
        ref={ref}
        type={type}
        aria-label={ariaLabel}
        className={buttonClassName}
        {...props}
      >
        <X className="h-4 w-4" aria-hidden />
      </DialogPrimitive.Close>
    );
  },
);
DialogCloseButton.displayName = "DialogCloseButton";

const DialogOverlay = React.forwardRef<
  React.ElementRef<typeof DialogPrimitive.Overlay>,
  React.ComponentPropsWithoutRef<typeof DialogPrimitive.Overlay>
>(({ className, ...props }, ref) => (
  <DialogPrimitive.Overlay
    ref={ref}
    className={cn(
      modalOverlayClassName,
      "duration-200 motion-reduce:data-[state=open]:animate-none motion-reduce:data-[state=closed]:animate-none",
      className,
    )}
    {...props}
  />
));
DialogOverlay.displayName = DialogPrimitive.Overlay.displayName;

// Track the settings column only while an anchored dialog is actually present.
function useDialogPosition(layoutAnchor: HTMLElement | null, centerInLayoutAnchor: boolean) {
  const [layout, setLayout] = React.useState<React.CSSProperties>();
  React.useLayoutEffect(() => {
    if (!layoutAnchor) {
      setLayout(undefined);
      return;
    }
    const update = () => {
      const rect = layoutAnchor.getBoundingClientRect();
      const style = getComputedStyle(layoutAnchor);
      const start = parseFloat(style.paddingLeft) || 0;
      const end = parseFloat(style.paddingRight) || 0;
      if (rect.width > 0) {
        const viewport = window.visualViewport;
        const top = Math.max(rect.top, viewport?.offsetTop ?? 0);
        const bottom = Math.min(rect.bottom, (viewport?.offsetTop ?? 0) + (viewport?.height ?? window.innerHeight));
        setLayout({
          left: rect.left + start, right: "auto", width: rect.width - start - end,
          paddingInline: centerInLayoutAnchor ? 16 : 0,
          ...(centerInLayoutAnchor ? { top, height: Math.max(0, bottom - top) } : {}),
        });
      }
    };
    update();
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(update);
    observer?.observe(layoutAnchor);
    window.addEventListener("resize", update);
    window.visualViewport?.addEventListener("resize", update);
    window.visualViewport?.addEventListener("scroll", update);
    return () => {
      observer?.disconnect();
      window.removeEventListener("resize", update);
      window.visualViewport?.removeEventListener("resize", update);
      window.visualViewport?.removeEventListener("scroll", update);
    };
  }, [layoutAnchor, centerInLayoutAnchor]);
  return layout;
}

// The portal's presence ref must reach the animated content, not the plain
// positioning wrapper; otherwise the wrapper unmounts before the exit finishes.
// Auto margins center/bottom-align surfaces when they fit, but collapse to zero
// when they overflow so the beginning of a tall dialog remains scrollable.
// The overlay stays mounted for the content's presence lifetime, so its own
// fade cannot remove the content before its exit cleanup/handoff completes.
const DialogPositionedContent = React.forwardRef<
  React.ElementRef<typeof DialogPrimitive.Content>,
  React.ComponentPropsWithoutRef<typeof DialogPrimitive.Content> & {
    contained?: boolean;
    layoutAnchor?: HTMLElement | null;
    centerInLayoutAnchor: boolean;
    placement?: "center" | "top" | "bottom";
    overlayClassName?: string;
  }
>(({ contained, layoutAnchor, centerInLayoutAnchor, placement, overlayClassName, ...props }, ref) => {
  const inheritedAnchor = React.useContext(DialogLayoutContext);
  const positionerStyle = useDialogPosition(contained || placement === "bottom" ? null : layoutAnchor ?? inheritedAnchor, centerInLayoutAnchor);
  const surfaceRef = useOverlaySurfaceRef("dialog", ref);
  const Overlay = contained ? "div" : DialogOverlay;
  return <Overlay data-dialog-backdrop {...(contained ? {} : { forceMount: true })} className={cn(contained && "absolute inset-0 z-50", overlayClassName)}>
  <div className={cn("fixed inset-0 z-50 flex items-start justify-center overscroll-contain", placement === "bottom" ? "overflow-clip" : "overflow-y-auto p-4", contained && "absolute")} style={{
    top: "var(--app-viewport-top, 0px)",
    height: "var(--app-viewport-height, 100%)",
    bottom: "auto",
    ...(contained ? { top: 0, height: "100%" } : positionerStyle),
  }}>
    <DialogPrimitive.Content ref={surfaceRef} {...props} />
  </div>
  </Overlay>;
});
DialogPositionedContent.displayName = "DialogPositionedContent";

interface DialogContentProps
  extends React.ComponentPropsWithoutRef<typeof DialogPrimitive.Content> {
  portalContainer?: HTMLElement | null;
  showCloseButton?: boolean;
  padding?: "default" | "none";
  overlayClassName?: string;
  layoutAnchor?: HTMLElement | null;
  centerInLayoutAnchor?: boolean;
  placement?: "center" | "top" | "bottom";
}

const DialogContent = React.forwardRef<
  React.ElementRef<typeof DialogPrimitive.Content>,
  DialogContentProps
>(({ className, children, portalContainer, showCloseButton = true, padding = "default", overlayClassName, placement = "center", layoutAnchor: explicitLayoutAnchor, centerInLayoutAnchor = false, onOpenAutoFocus, ...props }, ref) => {
  const { t } = useTranslation();
  const [container, setContainer] = React.useState<HTMLDivElement | null>(null);
  const contentNode = React.useRef<HTMLDivElement | null>(null);
  const gesture = React.useRef<{ id: number; start: number; y: number; time: number; speed: number; moved: boolean } | null>(null);
  const suppressClick = React.useRef(false);
  const settleAnimation = React.useRef<Animation | null>(null);
  const backdropFrame = React.useRef<number | null>(null);
  const dragBackdrop = React.useRef<{ node: HTMLElement; color: string; blur: number } | null>(null);
  const paintBackdrop = (distance: number, height: number) => {
    const backdrop = dragBackdrop.current;
    if (!backdrop) return;
    const remaining = 1 - Math.min(1, Math.max(0, distance) / Math.max(1, height));
    backdrop.node.style.backgroundColor = `color-mix(in srgb, ${backdrop.color} ${remaining * 100}%, transparent)`;
    backdrop.node.style.backdropFilter = `blur(${backdrop.blur * remaining}px)`;
  };
  const cancelBackdropFrame = () => {
    if (backdropFrame.current !== null) cancelAnimationFrame(backdropFrame.current);
    backdropFrame.current = null;
  };
  React.useEffect(() => () => {
    settleAnimation.current?.cancel();
    if (backdropFrame.current !== null) cancelAnimationFrame(backdropFrame.current);
  }, []);
  const finishDrag = (button: HTMLButtonElement, pointerId: number, cancelled: boolean) => {
    const drag = gesture.current;
    const node = contentNode.current;
    if (!drag || drag.id !== pointerId || !node) return;
    gesture.current = null;
    suppressClick.current = drag.moved;
    if (!drag.moved) {
      if (dragBackdrop.current) {
        const style = dragBackdrop.current.node.style;
        for (const property of ["background-color", "backdrop-filter", "transition"]) style.removeProperty(property);
        dragBackdrop.current = null;
      }
      return;
    }
    const distance = Math.max(0, drag.y - drag.start);
    const dismiss = !cancelled && (distance > Math.min(120, node.offsetHeight * 0.22)
      || (distance > 24 && drag.speed > 0.65 && performance.now() - drag.time < 100));
    const destination = dismiss ? node.offsetHeight : 0;
    const animation = node.animate([{ translate: `0 ${distance}px` }, { translate: `0 ${destination}px` }], {
      duration: window.matchMedia("(prefers-reduced-motion: reduce)").matches ? 0 : dismiss ? 180 : 260,
      easing: "cubic-bezier(0.2, 0, 0, 1)", fill: "forwards",
    });
    settleAnimation.current = animation;
    const follow = () => {
      paintBackdrop(parseFloat(getComputedStyle(node).getPropertyValue("translate").split(" ")[1]) || 0, node.offsetHeight);
      backdropFrame.current = requestAnimationFrame(follow);
    };
    backdropFrame.current = requestAnimationFrame(follow);
    animation.onfinish = () => {
      cancelBackdropFrame();
      node.style.translate = `0 ${destination}px`;
      paintBackdrop(destination, node.offsetHeight);
      if (!dismiss && dragBackdrop.current) {
        const style = dragBackdrop.current.node.style;
        for (const property of ["background-color", "backdrop-filter", "transition"]) style.removeProperty(property);
        dragBackdrop.current = null;
      }
      animation.cancel();
      settleAnimation.current = null;
      if (dismiss) { suppressClick.current = false; button.click(); }
    };
  };

  const contentRef = React.useCallback((node: HTMLDivElement | null) => {
    contentNode.current = node;
    if (!node) {
      settleAnimation.current?.cancel();
      settleAnimation.current = null;
      if (backdropFrame.current !== null) cancelAnimationFrame(backdropFrame.current);
      backdropFrame.current = null;
      dragBackdrop.current = null;
      gesture.current = null;
    }
    setContainer(node);
    if (typeof ref === "function") ref(node);
    else if (ref) ref.current = node;
  }, [ref]);
  const hasOverlayCloseButton = showCloseButton && placement !== "bottom";
  return (
    <DialogPortal container={portalContainer}>
        <DialogPositionedContent
          contained={!!portalContainer}
          layoutAnchor={explicitLayoutAnchor}
          centerInLayoutAnchor={centerInLayoutAnchor}
          placement={placement}
          overlayClassName={overlayClassName}
          ref={contentRef}
          onOpenAutoFocus={(event) => {
            if (onOpenAutoFocus) onOpenAutoFocus(event);
            else {
              event.preventDefault();
              contentNode.current?.focus({ preventScroll: true });
            }
          }}
          className={cn(
            modalSurfaceClassName,
            "[&.overflow-y-auto]:[scrollbar-gutter:stable]",
            // Keep portaled menus relative to the dialog even after its entrance transform clears.
            "relative grid w-full max-w-lg contain-layout duration-200 data-[state=open]:animate-in data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=open]:fade-in-0 motion-reduce:data-[state=open]:animate-none motion-reduce:data-[state=closed]:animate-none",
            padding === "default" && "gap-4 px-6 pb-6 pt-5",
            placement === "bottom"
              ? "mt-auto max-h-[min(85dvh,100%,var(--app-viewport-height,100dvh))] overflow-y-auto overscroll-contain rounded-t-modal pb-[max(1rem,env(safe-area-inset-bottom))] data-[state=open]:slide-in-from-bottom-full data-[state=closed]:slide-out-to-bottom-full [animation-timing-function:cubic-bezier(0.2,0,0,1)] duration-300"
              : placement === "top"
                ? "mb-auto mt-[min(11vh,5.5rem)] origin-center rounded-modal data-[state=closed]:zoom-out-95 data-[state=open]:zoom-in-95"
                : "my-auto origin-center rounded-modal data-[state=closed]:zoom-out-95 data-[state=open]:zoom-in-95",
            className,
            placement === "bottom" && "pt-9 transition-none",
          )}
          {...props}
        >
          <DialogCloseContext.Provider value={hasOverlayCloseButton}>
            <FloatingPortalContext.Provider value={container}>
              {children}
            </FloatingPortalContext.Provider>
          </DialogCloseContext.Provider>
          {showCloseButton ? (
            <DialogPrimitive.Close
              aria-label={t("common.close")}
              onPointerDown={(event) => {
                if (placement !== "bottom" || !event.isPrimary || event.button !== 0) return;
                const node = contentNode.current;
                const offset = node ? parseFloat(getComputedStyle(node).getPropertyValue("translate").split(" ")[1]) || 0 : 0;
                cancelBackdropFrame();
                settleAnimation.current?.cancel();
                if (node) node.style.translate = `0 ${offset}px`;
                const backdrop = node?.closest<HTMLElement>("[data-dialog-backdrop]");
                if (backdrop && !dragBackdrop.current) {
                  const style = getComputedStyle(backdrop);
                  dragBackdrop.current = { node: backdrop, color: style.backgroundColor,
                    blur: parseFloat(style.getPropertyValue("backdrop-filter").match(/blur\(([^)]+)/)?.[1] ?? "0") || 0 };
                  backdrop.style.transition = "none";
                  backdrop.style.animation = "none";
                }
                suppressClick.current = false;
                gesture.current = { id: event.pointerId, start: event.clientY - offset, y: event.clientY, time: performance.now(), speed: 0, moved: offset > 5 };
                event.currentTarget.setPointerCapture(event.pointerId);
              }}
              onPointerMove={(event) => {
                const drag = gesture.current;
                if (!drag || drag.id !== event.pointerId) return;
                const now = performance.now();
                drag.speed = (event.clientY - drag.y) / Math.max(1, now - drag.time);
                drag.y = event.clientY; drag.time = now;
                drag.moved ||= Math.abs(drag.y - drag.start) > 5;
                if (contentNode.current) {
                  const distance = Math.max(0, drag.y - drag.start);
                  contentNode.current.style.translate = `0 ${distance}px`;
                  paintBackdrop(distance, contentNode.current.offsetHeight);
                }
              }}
              onPointerUp={(event) => finishDrag(event.currentTarget, event.pointerId, false)}
              onPointerCancel={(event) => finishDrag(event.currentTarget, event.pointerId, true)}
              onLostPointerCapture={(event) => finishDrag(event.currentTarget, event.pointerId, true)}
              onClick={(event) => { if (suppressClick.current) { event.preventDefault(); suppressClick.current = false; } }}
              className={cn(
                "absolute grid place-items-center rounded-full text-muted-foreground outline-none transition-[color,scale] duration-150 motion-reduce:transition-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background disabled:pointer-events-none",
                placement === "bottom"
                  ? "group/handle left-1/2 top-0 h-8 w-16 -translate-x-1/2 touch-none cursor-grab active:cursor-grabbing"
                  : "icon-action end-4 top-4 h-8 w-8",
              )}>
              {placement === "bottom" ? (
                <span
                  aria-hidden="true"
                  className="h-1 w-9 rounded-full bg-current opacity-40 transition-[width,opacity] duration-150 [transition-timing-function:cubic-bezier(0.22,1,0.36,1)] motion-reduce:transition-none group-hover/handle:w-11 group-hover/handle:opacity-65 group-active/handle:w-11 group-active/handle:opacity-75"
                />
              ) : (
                <X className="h-4 w-4" aria-hidden />
              )}
            </DialogPrimitive.Close>
          ) : null}
        </DialogPositionedContent>
    </DialogPortal>
  );
});
DialogContent.displayName = DialogPrimitive.Content.displayName;

interface DialogHeaderProps extends React.HTMLAttributes<HTMLDivElement> {
  chrome?: boolean;
  actions?: React.ReactNode;
  showCloseButton?: boolean;
  onClose?: () => void;
  closeLabel?: string;
}

const DialogHeader = ({
  className,
  chrome = false,
  actions,
  showCloseButton = false,
  onClose,
  closeLabel,
  children,
  ...props
}: DialogHeaderProps) => {
  const hasOverlayCloseButton = React.useContext(DialogCloseContext);
  if (actions || showCloseButton) {
    return (
      <div
        className={cn(
          "flex shrink-0 items-start justify-between gap-3 text-start",
          chrome && "px-6 pb-3 pt-5",
          className,
        )}
        {...props}
      >
        <div className="flex min-w-0 flex-1 flex-col space-y-1.5">
          {children}
        </div>
        <div className="-me-2 -mt-1 flex shrink-0 items-center gap-1">
          {actions}
          {showCloseButton ? (
            <DialogCloseButton onClick={onClose} label={closeLabel} />
          ) : null}
        </div>
      </div>
    );
  }
  return (
    <div
      className={cn(
        "flex flex-col space-y-1.5 text-start",
        chrome && "shrink-0 px-6 pb-3 pt-5",
        hasOverlayCloseButton && "pe-9",
        className,
      )}
      {...props}
    >
      {children}
    </div>
  );
};
DialogHeader.displayName = "DialogHeader";

interface DialogFooterProps extends React.HTMLAttributes<HTMLDivElement> {
  chrome?: boolean;
}

const DialogFooter = ({
  className,
  chrome = false,
  ...props
}: DialogFooterProps) => (
  <div
    className={cn(
      chrome
        ? "flex shrink-0 items-center gap-2 rounded-b-modal border-t border-foreground/[0.07] bg-foreground/[0.025] px-6 py-3 dark:border-white/[0.08] dark:bg-white/[0.025]"
        : "flex flex-col-reverse gap-2 sm:flex-row sm:justify-end",
      className,
    )}
    {...props}
  />
);
DialogFooter.displayName = "DialogFooter";

const DialogTitle = React.forwardRef<
  React.ElementRef<typeof DialogPrimitive.Title>,
  React.ComponentPropsWithoutRef<typeof DialogPrimitive.Title>
>(({ className, ...props }, ref) => (
  <DialogPrimitive.Title
    ref={ref}
    className={cn(
      "select-none text-balance text-lg font-semibold leading-snug tracking-tight",
      className,
    )}
    {...props}
  />
));
DialogTitle.displayName = DialogPrimitive.Title.displayName;

const DialogDescription = React.forwardRef<
  React.ElementRef<typeof DialogPrimitive.Description>,
  React.ComponentPropsWithoutRef<typeof DialogPrimitive.Description>
>(({ className, ...props }, ref) => (
  <DialogPrimitive.Description
    ref={ref}
    className={cn("text-pretty text-sm text-muted-foreground", className)}
    {...props}
  />
));
DialogDescription.displayName = DialogPrimitive.Description.displayName;

export {
  Dialog,
  DialogTrigger,
  DialogClose,
  DialogCloseButton,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  dialogHeaderIconButtonClassName,
};
