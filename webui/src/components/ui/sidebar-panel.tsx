import { createContext, forwardRef, useCallback, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore, type CSSProperties, type HTMLAttributes, type ReactNode } from "react";
import { cn } from "@/lib/utils";

const openSidebarPanels = new Set<symbol>();
const sidebarPanelListeners = new Set<() => void>();

function notifySidebarPanels() {
  for (const listener of sidebarPanelListeners) listener();
}

function subscribeSidebarPanels(listener: () => void) {
  sidebarPanelListeners.add(listener);
  return () => { sidebarPanelListeners.delete(listener); };
}

function hasOpenSidebarPanel() {
  return openSidebarPanels.size > 0;
}

export function useHasOpenSidebarPanel(): boolean {
  return useSyncExternalStore(subscribeSidebarPanels, hasOpenSidebarPanel, () => false);
}

interface SidebarPanelProps extends HTMLAttributes<HTMLElement> {
  header?: ReactNode;
  width: number;
  isClosing?: boolean;
  open?: boolean;
  floating?: boolean;
  contentClassName?: string;
}

export const SidebarPanelActionsContext = createContext<HTMLElement | null>(null);

export const SidebarPanel = forwardRef<HTMLElement, SidebarPanelProps>(function SidebarPanel({
  open = true, isClosing, ...props
}, ref) {
  const [present, setPresent] = useState(open);
  const panel = useRef<HTMLElement | null>(null);
  const active = Boolean(open || present);
  useLayoutEffect(() => {
    if (!active) return;
    const token = Symbol();
    openSidebarPanels.add(token);
    notifySidebarPanels();
    return () => {
      openSidebarPanels.delete(token);
      notifySidebarPanels();
    };
  }, [active]);
  const setPanel = useCallback((node: HTMLElement | null) => {
    panel.current = node;
    if (typeof ref === "function") ref(node);
    else if (ref) ref.current = node;
  }, [ref]);
  useEffect(() => {
    if (open) { setPresent(true); return; }
    const animations = [panel.current, panel.current?.firstElementChild]
      .flatMap((element) => element?.getAnimations?.() ?? []);
    if (!animations.length) { setPresent(false); return; }
    let cancelled = false;
    void Promise.allSettled(animations.map((animation) => animation.finished)).then(() => {
      if (!cancelled) setPresent(false);
    });
    return () => { cancelled = true; };
  }, [open]);
  return open || present ? <SidebarPanelContent {...props} ref={setPanel} isClosing={isClosing || !open} /> : null;
});

const SidebarPanelContent = forwardRef<HTMLElement, SidebarPanelProps>(function SidebarPanelContent({
  width, isClosing = false, floating = false, header, contentClassName, className, style, children, ...props
}, forwardedRef) {
  const [entered, setEntered] = useState(false);
  const [settledOpen, setSettledOpen] = useState(false);
  const [actionsHost, setActionsHost] = useState<HTMLElement | null>(null);
  useLayoutEffect(() => {
    let frame = requestAnimationFrame(() => { frame = requestAnimationFrame(() => setEntered(true)); });
    return () => cancelAnimationFrame(frame);
  }, []);
  useEffect(() => {
    if (isClosing) {
      setSettledOpen(false);
      return;
    }
    if (!entered) return;
    const timer = window.setTimeout(() => setSettledOpen(true), 230);
    return () => window.clearTimeout(timer);
  }, [entered, isClosing]);
  const animateSlotWidth = !floating && (!settledOpen || isClosing);
  return <aside {...props} ref={forwardedRef} data-closing={isClosing || undefined}
    aria-hidden={isClosing ? true : props["aria-hidden"]}
    {...(isClosing ? { inert: "" } : {})}
    style={{
      "--file-preview-width": `${width}px`,
      "--file-preview-slot-width": !entered || isClosing ? "0px" : `${width}px`,
      ...style,
    } as CSSProperties}
    className={cn(
      "file-preview-pane z-30 min-h-0 w-full overflow-visible",
      animateSlotWidth
        ? cn(
            "transition-[width] [transition-timing-function:cubic-bezier(0.22,1,0.36,1)] motion-reduce:transition-none",
            isClosing ? "duration-300" : "duration-200",
          )
        : "transition-none",
      floating ? "fixed inset-y-2 right-2 max-w-[420px]" : "absolute inset-y-0 right-0",
      isClosing && "pointer-events-none",
      className,
    )}>
    <div className={cn("file-preview-content absolute top-[var(--sidebar-top-inset,0.5rem)] bottom-2 right-2 flex min-h-0 w-[calc(100cqw-1rem)] flex-col pb-[env(safe-area-inset-bottom)] transition-[opacity,transform] duration-200 ease-out motion-reduce:transition-none",
      floating && "w-[calc(min(420px,100vw)-1rem)]",
      isClosing && "duration-300",
      !entered || isClosing ? "translate-x-2 opacity-0" : "translate-x-0 opacity-100", contentClassName)}>
      {header && <div className="flex min-h-10 shrink-0 items-center gap-1 border-b border-border/40 px-2 pt-2">
        {header}
        <div ref={setActionsHost} className="shrink-0" />
      </div>}
      <SidebarPanelActionsContext.Provider value={actionsHost}>{children}</SidebarPanelActionsContext.Provider>
    </div>
  </aside>;
});
