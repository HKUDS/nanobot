import * as React from "react";
import { DirectionProvider } from "@radix-ui/react-direction";
import * as Primitive from "@radix-ui/react-tooltip";
import i18n from "i18next";
import { localeDirection, normalizeLocale } from "@/i18n/config";
import { useOverlaySurfaceRef } from "@/lib/dom-overlays";
import { isFocusNavigationKey } from "@/lib/focus-modality";
import { cn } from "@/lib/utils";
import { floatingSurfaceElevationClassName } from "./floating-surface";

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
  function clear(pendingOnly: boolean) {
    navigating = false;
    if (!pendingOnly || timer) current?.close();
    skipUntil = 0;
  }
  function request(hint: Hint, delay: number, show: (instant: boolean) => void) {
    if (delay && current?.id === hint.id) return;
    const instant = !delay || (current && !timer) || Date.now() < skipUntil;
    clear(false);
    current = hint;
    if (instant) show(true);
    else timer = window.setTimeout(() => {
      timer = 0;
      show(false);
    }, delay);
  }
  return {
    request, release,
    reset: () => clear(false),
    cancelPending: () => clear(true),
    onKeyDown(event: KeyboardEvent) {
      navigating = isFocusNavigationKey(event);
      if (event.key === "Escape") clear(true);
    },
    onKeyUp() { navigating = false; },
    isNavigating: () => navigating,
  };
}

const TooltipGroupContext = React.createContext<{
  disableHoverableContent: boolean;
  delayDuration: number;
  hints: ReturnType<typeof createHintController>;
} | null>(null);
export const useTooltipGroup = () => React.useContext(TooltipGroupContext);

function documentDirection(): "ltr" | "rtl" {
  const dir = typeof document !== "undefined" && document.documentElement.dir;
  if (dir === "rtl" || dir === "ltr") return dir;
  const language = i18n.resolvedLanguage ?? i18n.language;
  return language ? localeDirection(normalizeLocale(language)) : "ltr";
}

export function TooltipProvider({ children, delayDuration = 900, disableHoverableContent }: Omit<Primitive.TooltipProviderProps, "skipDelayDuration">) {
  const parent = useTooltipGroup();
  const [dir, setDir] = React.useState<"ltr" | "rtl">(documentDirection);
  const [hints] = React.useState(() => parent?.hints ?? createHintController());
  React.useEffect(() => {
    setDir(documentDirection());
    const update = (language: string) => setDir(localeDirection(normalizeLocale(language)));
    i18n.on("languageChanged", update);
    return () => { i18n.off("languageChanged", update); };
  }, []);
  React.useEffect(() => {
    if (parent) return;
    const controller = new AbortController();
    const capture = { signal: controller.signal, capture: true };
    document.addEventListener("keydown", hints.onKeyDown, capture);
    document.addEventListener("keyup", hints.onKeyUp, capture);
    document.addEventListener("pointerdown", hints.cancelPending, capture);
    window.addEventListener("blur", hints.reset, { signal: controller.signal });
    return () => controller.abort();
  }, [hints, parent]);
  const group = React.useMemo(() => ({
    disableHoverableContent: Boolean(disableHoverableContent), delayDuration, hints,
  }), [disableHoverableContent, delayDuration, hints]);
  return (
    <DirectionProvider dir={dir}>
      <TooltipGroupContext.Provider value={group}>
        <Primitive.Provider delayDuration={delayDuration} skipDelayDuration={SKIP_DELAY_DURATION_MS} disableHoverableContent={disableHoverableContent}>
          {children}
        </Primitive.Provider>
      </TooltipGroupContext.Provider>
    </DirectionProvider>
  );
}

export function HoverHintProvider({ children }: { children: React.ReactNode }) {
  return useTooltipGroup() ? <>{children}</> : <TooltipProvider>{children}</TooltipProvider>;
}

export const Tooltip = Primitive.Root;
export const TooltipTrigger = Primitive.Trigger;
export const TooltipContent = React.forwardRef<HTMLDivElement, Primitive.TooltipContentProps>(
  ({ className, sideOffset = 4, ...props }, ref) => {
    const surface = useOverlaySurfaceRef("overlay", ref);
    return (
      <Primitive.Portal>
        <Primitive.Content ref={surface} sideOffset={sideOffset} collisionPadding={8} data-lg-refract="off"
          className={cn(
            floatingSurfaceElevationClassName,
            "z-[100] origin-[var(--radix-tooltip-content-transform-origin)] max-h-[min(16rem,var(--radix-tooltip-content-available-height))] overflow-x-hidden overflow-y-auto overscroll-contain rounded-control px-3 py-1.5 text-caption",
            "motion-safe:data-[state=delayed-open]:animate-in motion-safe:data-[state=delayed-open]:fade-in-0 motion-safe:data-[state=delayed-open]:zoom-in-95 motion-safe:data-[state=delayed-open]:duration-150",
            "motion-safe:data-[state=delayed-open]:data-[side=bottom]:slide-in-from-top-1 motion-safe:data-[state=delayed-open]:data-[side=top]:slide-in-from-bottom-1 motion-safe:data-[state=delayed-open]:data-[side=left]:slide-in-from-right-1 motion-safe:data-[state=delayed-open]:data-[side=right]:slide-in-from-left-1",
            "motion-safe:data-[state=instant-open]:animate-in motion-safe:data-[state=instant-open]:fade-in-0 motion-safe:data-[state=instant-open]:duration-100",
            "motion-reduce:animate-none", className,
          )} {...props} />
      </Primitive.Portal>
    );
  },
);
TooltipContent.displayName = Primitive.Content.displayName;
