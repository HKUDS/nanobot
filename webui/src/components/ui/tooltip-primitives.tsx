import * as React from "react";
import { DirectionProvider } from "@radix-ui/react-direction";
import * as TooltipPrimitive from "@radix-ui/react-tooltip";
import i18n from "i18next";

import { floatingSurfaceElevationClassName } from "@/components/ui/floating-surface";
import { localeDirection, normalizeLocale } from "@/i18n/config";
import { useOverlaySurfaceRef } from "@/lib/dom-overlays";
import { isFocusNavigationKey } from "@/lib/focus-modality";
import { cn } from "@/lib/utils";

const SKIP_DELAY_DURATION_MS = 300;

type Hint = { id: symbol; close: () => void };

function createHintController() {
  let current: Hint | null = null;
  let timer = 0;
  let skipUntil = 0;
  let navigating = false;

  function release(id: symbol, quickSwitch = false) {
    if (current?.id !== id) return;
    skipUntil = quickSwitch && !timer ? Date.now() + SKIP_DELAY_DURATION_MS : 0;
    window.clearTimeout(timer);
    timer = 0;
    current = null;
  }

  function reset() {
    navigating = false;
    current?.close();
    skipUntil = 0;
  }

  function request(hint: Hint, delay: number, show: (instant: boolean) => void) {
    if (delay && current?.id === hint.id) return;
    const instant = !delay || (current && !timer) || Date.now() < skipUntil;
    reset();
    current = hint;
    if (instant) show(true);
    else timer = window.setTimeout(() => {
      timer = 0;
      show(false);
    }, delay);
  }

  function cancelPending() {
    navigating = false;
    if (timer) current?.close();
    skipUntil = 0;
  }

  function onKeyDown(event: KeyboardEvent) {
    navigating = isFocusNavigationKey(event);
    if (event.key === "Escape") cancelPending();
  }

  function onKeyUp() { navigating = false; }

  return { request, release, reset, cancelPending, onKeyDown, onKeyUp, isNavigating: () => navigating };
}

type TooltipGroupContextValue = {
  disableHoverableContent: boolean;
  delayDuration: number;
  hints: ReturnType<typeof createHintController>;
};

const TooltipGroupContext = React.createContext<TooltipGroupContextValue | null>(null);

export function useTooltipGroup() {
  return React.useContext(TooltipGroupContext);
}

function readDocumentDirection(): "ltr" | "rtl" {
  if (typeof document !== "undefined") {
    const docDir = document.documentElement.dir;
    if (docDir === "rtl" || docDir === "ltr") return docDir;
  }
  const language = i18n.resolvedLanguage ?? i18n.language;
  return language ? localeDirection(normalizeLocale(language)) : "ltr";
}

function useDocumentDirection(): "ltr" | "rtl" {
  const [dir, setDir] = React.useState<"ltr" | "rtl">(readDocumentDirection);

  React.useEffect(() => {
    setDir(readDocumentDirection());
    const onLanguageChanged = (language: string) => {
      setDir(localeDirection(normalizeLocale(language)));
    };
    i18n.on("languageChanged", onLanguageChanged);
    return () => {
      i18n.off("languageChanged", onLanguageChanged);
    };
  }, []);

  return dir;
}

function TooltipProvider({ children, delayDuration = 900, disableHoverableContent }: Omit<React.ComponentPropsWithoutRef<typeof TooltipPrimitive.Provider>, "skipDelayDuration">) {
  const dir = useDocumentDirection();
  const parent = useTooltipGroup();
  const [hints] = React.useState(() => parent?.hints ?? createHintController());
  React.useEffect(() => {
    if (parent) return;
    document.addEventListener("keydown", hints.onKeyDown, true);
    document.addEventListener("keyup", hints.onKeyUp, true);
    document.addEventListener("pointerdown", hints.cancelPending, true);
    window.addEventListener("blur", hints.reset);
    return () => {
      document.removeEventListener("keydown", hints.onKeyDown, true);
      document.removeEventListener("keyup", hints.onKeyUp, true);
      document.removeEventListener("pointerdown", hints.cancelPending, true);
      window.removeEventListener("blur", hints.reset);
    };
  }, [hints, parent]);

  const group = React.useMemo<TooltipGroupContextValue>(() => ({
    disableHoverableContent: Boolean(disableHoverableContent), delayDuration, hints,
  }), [disableHoverableContent, delayDuration, hints]);

  return (
    <DirectionProvider dir={dir}>
      <TooltipGroupContext.Provider value={group}>
        <TooltipPrimitive.Provider delayDuration={delayDuration} skipDelayDuration={SKIP_DELAY_DURATION_MS} disableHoverableContent={disableHoverableContent}>
          {children}
        </TooltipPrimitive.Provider>
      </TooltipGroupContext.Provider>
    </DirectionProvider>
  );
}
export function HoverHintProvider({ children }: { children: React.ReactNode }) {
  return React.useContext(TooltipGroupContext) ? <>{children}</> : <TooltipProvider>{children}</TooltipProvider>;
}

const Tooltip = TooltipPrimitive.Root;
const TooltipTrigger = TooltipPrimitive.Trigger;

const TooltipContent = React.forwardRef<
  React.ElementRef<typeof TooltipPrimitive.Content>,
  React.ComponentPropsWithoutRef<typeof TooltipPrimitive.Content>
>(({ className, sideOffset = 4, ...props }, ref) => {
  const surfaceRef = useOverlaySurfaceRef("overlay", ref);
  return (
    <TooltipPrimitive.Portal>
      <TooltipPrimitive.Content
        ref={surfaceRef}
        sideOffset={sideOffset}
        collisionPadding={8}
        data-lg-refract="off"
        className={cn(
          floatingSurfaceElevationClassName,
          "z-[100] origin-[var(--radix-tooltip-content-transform-origin)] max-h-[min(16rem,var(--radix-tooltip-content-available-height))] overflow-x-hidden overflow-y-auto overscroll-contain rounded-control px-3 py-1.5 text-caption",
          "motion-safe:data-[state=delayed-open]:animate-in motion-safe:data-[state=delayed-open]:fade-in-0 motion-safe:data-[state=delayed-open]:zoom-in-95 motion-safe:data-[state=delayed-open]:duration-150",
          "motion-safe:data-[state=delayed-open]:data-[side=bottom]:slide-in-from-top-1 motion-safe:data-[state=delayed-open]:data-[side=top]:slide-in-from-bottom-1 motion-safe:data-[state=delayed-open]:data-[side=left]:slide-in-from-right-1 motion-safe:data-[state=delayed-open]:data-[side=right]:slide-in-from-left-1",
          "motion-safe:data-[state=instant-open]:animate-in motion-safe:data-[state=instant-open]:fade-in-0 motion-safe:data-[state=instant-open]:duration-100",
          "motion-reduce:animate-none",
          className,
        )}
        {...props}
      />
    </TooltipPrimitive.Portal>
  );
});
TooltipContent.displayName = TooltipPrimitive.Content.displayName;

export { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger };
