import { createContext, forwardRef, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore, type CSSProperties, type HTMLAttributes, type ReactNode } from "react";
import { cn } from "@/lib/utils";
import { afterExit, useComposedRef } from "./dom-effects";

let openSidebarPanels = 0;
const sidebarPanelListeners = new Set<() => void>();

function notifySidebarPanels() {
  for (const listener of sidebarPanelListeners) listener();
}

function subscribeSidebarPanels(listener: () => void) {
  sidebarPanelListeners.add(listener);
  return () => { sidebarPanelListeners.delete(listener); };
}

export function useHasOpenSidebarPanel(): boolean {
  return useSyncExternalStore(subscribeSidebarPanels, () => openSidebarPanels > 0, () => false);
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
  const active = open || present;
  useLayoutEffect(() => {
    if (!active) return;
    if (++openSidebarPanels === 1) notifySidebarPanels();
    return () => {
      if (--openSidebarPanels === 0) notifySidebarPanels();
    };
  }, [active]);
  const setPanel = useComposedRef(panel, ref);
  useEffect(() => {
    if (open) { setPresent(true); return; }
    return afterExit(() => setPresent(false), panel.current, panel.current?.firstElementChild);
  }, [open]);
  return active ? <SidebarPanelContent {...props} ref={setPanel} isClosing={isClosing || !open} /> : null;
});

const SidebarPanelContent = forwardRef<HTMLElement, SidebarPanelProps>(function SidebarPanelContent({
  width, isClosing = false, floating = false, header, contentClassName, className, style, children, ...props
}, forwardedRef) {
  const [entered, setEntered] = useState(false);
  const [actionsHost, setActionsHost] = useState<HTMLElement | null>(null);
  useLayoutEffect(() => {
    let frame = requestAnimationFrame(() => { frame = requestAnimationFrame(() => setEntered(true)); });
    return () => cancelAnimationFrame(frame);
  }, []);
  return <aside {...props} ref={forwardedRef} data-closing={isClosing || undefined}
    aria-hidden={isClosing ? true : props["aria-hidden"]}
    {...(isClosing ? { inert: "" } : {})}
    style={{
      "--file-preview-width": `${width}px`,
      "--file-preview-slot-width": `${width}px`,
      ...style,
    } as CSSProperties}
    className={cn(
      "file-preview-pane z-30 min-h-0 w-full overflow-visible",
      floating ? "fixed inset-y-2 end-2 max-w-[420px]" : "absolute inset-y-0 end-0",
      isClosing && "pointer-events-none",
      className,
    )}>
    <div className={cn("file-preview-content absolute top-[var(--sidebar-top-inset,0.5rem)] bottom-2 end-2 flex min-h-0 w-[calc(100cqw-1rem)] flex-col pb-[env(safe-area-inset-bottom)] transition-[opacity,transform] duration-200 [transition-timing-function:cubic-bezier(0.22,1,0.36,1)] motion-reduce:transition-none",
      floating && "w-[calc(min(420px,100vw)-1rem)]",
      !entered || isClosing ? "translate-x-3 rtl:-translate-x-3 opacity-0" : "translate-x-0 opacity-100", contentClassName)}>
      {header && <div className="flex min-h-10 shrink-0 items-center gap-1 border-b border-border/40 px-2 pt-2">
        {header}
        <div ref={setActionsHost} className="shrink-0" />
      </div>}
      <SidebarPanelActionsContext.Provider value={actionsHost}>{children}</SidebarPanelActionsContext.Provider>
    </div>
  </aside>;
});
