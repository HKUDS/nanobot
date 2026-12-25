import * as React from "react";
import * as Primitive from "@radix-ui/react-dialog";
import { X } from "@/icons";
import { useTranslation } from "react-i18next";

import { useOverlaySurfaceRef } from "@/lib/dom-overlays";
import { cn } from "@/lib/utils";
import { layerAnimation, layerFade, layerReducedMotion, modalOverlayClassName, modalSurfaceClassName } from "./floating-surface";
import { FloatingPortalContext } from "./floating-portal";
import { layerPart, modalDescription, modalFooter, modalTitle } from "./layer-parts";
import { useComposedRef, watchLayout } from "./dom-effects";

export const Dialog = Primitive.Root;
export const DialogTrigger = Primitive.Trigger;
export const DialogClose = Primitive.Close;
export const DialogTitle = layerPart(Primitive.Title, modalTitle, "leading-snug tracking-tight");
export const DialogDescription = layerPart(Primitive.Description, modalDescription);
export const DialogLayoutContext = React.createContext<HTMLElement | null>(null);
const DialogCloseContext = React.createContext(false);

const closeTreatment = "place-items-center rounded-full text-muted-foreground outline-none transition-[color,scale] duration-150 motion-reduce:transition-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background disabled:pointer-events-none";
export const dialogHeaderIconButtonClassName = `icon-action relative grid h-8 w-8 shrink-0 ${closeTreatment}`;
const closeIcon = <X className="h-4 w-4" aria-hidden />;

interface DialogCloseButtonProps extends Omit<React.ButtonHTMLAttributes<HTMLButtonElement>, "children"> {
  label?: string;
}

export const DialogCloseButton = React.forwardRef<HTMLButtonElement, DialogCloseButtonProps>(
  ({ className, label, onClick, type = "button", ...props }, ref) => {
    const { t } = useTranslation();
    const Close = onClick ? "button" : DialogClose;
    return (
      <Close ref={ref} type={type} aria-label={label ?? t("common.close")} onClick={onClick}
        className={cn(dialogHeaderIconButtonClassName, className)} {...props}>
        {closeIcon}
      </Close>
    );
  },
);
DialogCloseButton.displayName = "DialogCloseButton";

interface DialogContentProps extends Primitive.DialogContentProps {
  portalContainer?: HTMLElement | null;
  showCloseButton?: boolean;
  padding?: "default" | "none";
  overlayClassName?: string;
  layoutAnchor?: HTMLElement | null;
  centerInLayoutAnchor?: boolean;
  placement?: "center" | "top" | "bottom";
}

const DialogOverlay = layerPart(Primitive.Overlay, modalOverlayClassName, "duration-200", layerReducedMotion);

// Measure only while the portal is mounted. Its ref must reach the animated content, not the wrapper.
const DialogPositionedContent = React.forwardRef<HTMLDivElement, DialogContentProps>(({
  portalContainer, layoutAnchor, centerInLayoutAnchor: center, placement, overlayClassName, ...props
}, ref) => {
  const inherited = React.useContext(DialogLayoutContext);
  const bottom = placement === "bottom";
  const anchor = portalContainer || bottom ? null : layoutAnchor ?? inherited;
  const [layout, setLayout] = React.useState<React.CSSProperties>();
  React.useLayoutEffect(() => {
    if (!anchor) return setLayout(undefined);
    const measure = () => {
      const rect = anchor.getBoundingClientRect();
      if (!(rect.width > 0)) return;
      const style = getComputedStyle(anchor);
      const start = parseFloat(style.paddingLeft) || 0;
      const end = parseFloat(style.paddingRight) || 0;
      const viewport = window.visualViewport;
      const offset = viewport?.offsetTop ?? 0;
      const top = Math.max(rect.top, offset);
      const limit = Math.min(rect.bottom, offset + (viewport?.height ?? window.innerHeight));
      setLayout({
        left: rect.left + start, right: "auto", width: rect.width - start - end,
        paddingInline: center ? 16 : 0,
        ...(center ? { top, height: Math.max(0, limit - top) } : {}),
      });
    };
    measure();
    return watchLayout(measure, [anchor], [window.visualViewport, "resize"], [window.visualViewport, "scroll"]);
  }, [anchor, center]);

  const surface = useOverlaySurfaceRef("dialog", ref);
  const Overlay = portalContainer ? "div" : DialogOverlay;
  return (
    <Overlay data-dialog-backdrop {...(portalContainer ? {} : { forceMount: true })}
      className={cn(portalContainer && "absolute inset-0 z-50", overlayClassName)}>
      <div className={cn("fixed inset-0 z-50 flex items-start justify-center overscroll-contain",
        bottom ? "overflow-clip" : "overflow-y-auto p-4", portalContainer && "absolute")}
        style={{
          top: "var(--app-viewport-top, 0px)", height: "var(--app-viewport-height, 100%)", bottom: "auto",
          ...(portalContainer ? { top: 0, height: "100%" } : layout),
        }}>
        <Primitive.Content ref={surface} {...props} />
      </div>
    </Overlay>
  );
});

// A new drag can interrupt a rebound. Sample the painted offset before cancelling,
// and retain the original backdrop colors until the sheet returns to rest.
function createDrawerHandle() {
  type Pointer = React.PointerEvent<HTMLButtonElement>;
  let node: HTMLDivElement | null = null;
  let gesture: { id: number; start: number; y: number; time: number; speed: number; moved: boolean } | null = null;
  let backdrop: { style: CSSStyleDeclaration; color: string; blur: number } | null = null;
  let suppressClick = false;
  let cancelSettle: (() => void) | undefined;

  function offset(panel: HTMLElement) {
    return parseFloat(getComputedStyle(panel).getPropertyValue("translate").split(" ")[1]) || 0;
  }
  function paint(panel: HTMLElement, distance: number) {
    if (!backdrop) return;
    const remaining = 1 - Math.min(1, Math.max(0, distance) / Math.max(1, panel.offsetHeight));
    backdrop.style.backgroundColor = `color-mix(in srgb, ${backdrop.color} ${remaining * 100}%, transparent)`;
    backdrop.style.backdropFilter = `blur(${backdrop.blur * remaining}px)`;
  }
  function resetBackdrop() {
    if (!backdrop) return;
    for (const key of ["background-color", "backdrop-filter", "transition"]) backdrop.style.removeProperty(key);
    backdrop = null;
  }
  function onPointerDown({ isPrimary, button, pointerId, clientY, currentTarget }: Pointer) {
    if (!isPrimary || button !== 0 || !node) return;
    const y = offset(node);
    cancelSettle?.();
    node.style.translate = `0 ${y}px`;
    const overlay = node.closest<HTMLElement>("[data-dialog-backdrop]");
    if (overlay && !backdrop) {
      const style = getComputedStyle(overlay);
      const blur = parseFloat(style.getPropertyValue("backdrop-filter").match(/blur\(([^)]+)/)?.[1] ?? "0") || 0;
      backdrop = { style: overlay.style, color: style.backgroundColor, blur };
      overlay.style.transition = overlay.style.animation = "none";
    }
    suppressClick = false;
    gesture = { id: pointerId, start: clientY - y, y: clientY, time: performance.now(), speed: 0, moved: y > 5 };
    currentTarget.setPointerCapture(pointerId);
  }
  function onPointerMove({ pointerId, clientY }: Pointer) {
    if (!gesture || gesture.id !== pointerId || !node) return;
    const now = performance.now();
    gesture.speed = (clientY - gesture.y) / Math.max(1, now - gesture.time);
    gesture.y = clientY;
    gesture.time = now;
    gesture.moved ||= Math.abs(clientY - gesture.start) > 5;
    const distance = Math.max(0, clientY - gesture.start);
    node.style.translate = `0 ${distance}px`;
    paint(node, distance);
  }
  function finish({ currentTarget: button, pointerId, type }: Pointer) {
    const panel = node;
    const drag = gesture;
    if (!drag || drag.id !== pointerId || !panel) return;
    gesture = null;
    suppressClick = drag.moved;
    if (!drag.moved) return resetBackdrop();
    const distance = Math.max(0, drag.y - drag.start);
    const dismiss = type === "pointerup" && (distance > Math.min(120, panel.offsetHeight * 0.22)
      || (distance > 24 && drag.speed > 0.65 && performance.now() - drag.time < 100));
    const destination = dismiss ? panel.offsetHeight : 0;
    const animation = panel.animate([{ translate: `0 ${distance}px` }, { translate: `0 ${destination}px` }], {
      duration: window.matchMedia("(prefers-reduced-motion: reduce)").matches ? 0 : dismiss ? 180 : 260,
      easing: "cubic-bezier(0.2, 0, 0, 1)", fill: "forwards",
    });
    const follow = () => {
      paint(panel, offset(panel));
      frame = requestAnimationFrame(follow);
    };
    let frame = requestAnimationFrame(follow);
    cancelSettle = () => {
      cancelAnimationFrame(frame);
      animation.cancel();
      cancelSettle = undefined;
    };
    animation.onfinish = () => {
      panel.style.translate = `0 ${destination}px`;
      paint(panel, destination);
      if (!dismiss) resetBackdrop();
      cancelSettle?.();
      if (dismiss) {
        suppressClick = false;
        button.click();
      }
    };
  }
  return {
    attach(next: HTMLDivElement | null) {
      node = next;
      if (!node) {
        cancelSettle?.();
        backdrop = gesture = null;
      }
    },
    focus(event: Event) {
      event.preventDefault();
      node?.focus({ preventScroll: true });
    },
    onPointerDown,
    handlers: {
      onPointerMove, onPointerUp: finish, onPointerCancel: finish, onLostPointerCapture: finish,
      onClick(event: React.MouseEvent) {
        if (suppressClick) event.preventDefault();
        suppressClick = false;
      },
    },
  };
}

export const DialogContent = React.forwardRef<HTMLDivElement, DialogContentProps>(({
  className, children, portalContainer, showCloseButton = true, padding = "default", placement = "center",
  centerInLayoutAnchor = false, onOpenAutoFocus, ...props
}, ref) => {
  const { t } = useTranslation();
  const [container, setContainer] = React.useState<HTMLDivElement | null>(null);
  const [handle] = React.useState(createDrawerHandle);
  const contentRef = useComposedRef<HTMLDivElement>(handle.attach, setContainer, ref);
  const bottom = placement === "bottom";
  return (
    <Primitive.Portal container={portalContainer}>
      <DialogPositionedContent {...props} ref={contentRef} portalContainer={portalContainer} placement={placement}
        centerInLayoutAnchor={centerInLayoutAnchor} onOpenAutoFocus={onOpenAutoFocus ?? handle.focus}
        className={cn(
          modalSurfaceClassName,
          "[&.overflow-y-auto]:[scrollbar-gutter:stable]",
          "relative grid w-full max-w-lg contain-layout duration-200", layerAnimation, layerFade, layerReducedMotion,
          padding === "default" && "gap-4 px-6 pb-6 pt-5",
          bottom ? "mt-auto max-h-[min(85dvh,100%,var(--app-viewport-height,100dvh))] overflow-y-auto overscroll-contain rounded-t-modal pb-[max(1rem,env(safe-area-inset-bottom))] data-[state=open]:slide-in-from-bottom-full data-[state=closed]:slide-out-to-bottom-full [animation-timing-function:cubic-bezier(0.2,0,0,1)] duration-300"
            : [placement === "top" ? "mb-auto mt-[min(11vh,5.5rem)]" : "my-auto", "origin-center rounded-modal data-[state=closed]:zoom-out-95 data-[state=open]:zoom-in-95"],
          className, bottom && "pt-9 transition-none",
        )}>
        <DialogCloseContext.Provider value={showCloseButton && !bottom}>
          <FloatingPortalContext.Provider value={container}>{children}</FloatingPortalContext.Provider>
        </DialogCloseContext.Provider>
        {showCloseButton && (
          <DialogClose aria-label={t("common.close")} {...handle.handlers} onPointerDown={bottom ? handle.onPointerDown : undefined}
            className={cn("absolute grid", closeTreatment, bottom
              ? "group/handle left-1/2 top-0 h-8 w-16 -translate-x-1/2 touch-none cursor-grab active:cursor-grabbing"
              : "icon-action end-4 top-4 h-8 w-8")}>
            {bottom ? (
              <span aria-hidden="true"
                className="h-1 w-9 rounded-full bg-current opacity-40 transition-[width,opacity] duration-150 [transition-timing-function:cubic-bezier(0.22,1,0.36,1)] motion-reduce:transition-none group-hover/handle:w-11 group-hover/handle:opacity-65 group-active/handle:w-11 group-active/handle:opacity-75" />
            ) : closeIcon}
          </DialogClose>
        )}
      </DialogPositionedContent>
    </Primitive.Portal>
  );
});
DialogContent.displayName = Primitive.Content.displayName;

interface DialogHeaderProps extends React.HTMLAttributes<HTMLDivElement> {
  chrome?: boolean;
  actions?: React.ReactNode;
  showCloseButton?: boolean;
  onClose?: () => void;
  closeLabel?: string;
}

export function DialogHeader({ className, chrome, actions, showCloseButton, onClose, closeLabel, children, ...props }: DialogHeaderProps) {
  const overlayClose = React.useContext(DialogCloseContext);
  const toolbar = actions || showCloseButton;
  return (
    <div className={cn(
      toolbar ? "flex shrink-0 items-start justify-between gap-3 text-start" : "flex flex-col space-y-1.5 text-start",
      chrome && !toolbar && "shrink-0", chrome && "px-6 pb-3 pt-5", !toolbar && overlayClose && "pe-9", className,
    )} {...props}>
      {toolbar ? <>
        <div className="flex min-w-0 flex-1 flex-col space-y-1.5">{children}</div>
        <div className="-me-2 -mt-1 flex shrink-0 items-center gap-1">
          {actions}
          {showCloseButton && <DialogCloseButton onClick={onClose} label={closeLabel} />}
        </div>
      </> : children}
    </div>
  );
}

export function DialogFooter({ className, chrome, ...props }: React.HTMLAttributes<HTMLDivElement> & { chrome?: boolean }) {
  return <div className={cn(chrome
    ? "flex shrink-0 items-center gap-2 rounded-b-modal border-t border-foreground/[0.07] bg-foreground/[0.025] px-6 py-3 dark:border-white/[0.08] dark:bg-white/[0.025]"
    : modalFooter, className)} {...props} />;
}
