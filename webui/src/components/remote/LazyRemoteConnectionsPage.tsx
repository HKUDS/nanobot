import { Suspense, useEffect, useRef } from "react";
import { useTranslation } from "react-i18next";
import { ArrowLeft, PlugZapLargeIcon, RefreshCw } from "@/icons";
import { StartupShell } from "@/components/StartupShell";
import { SurfaceErrorBoundary } from "@/components/SurfaceErrorBoundary";
import { Button } from "@/components/ui/button";
import { hasAnyOverlayMounted, hasOpenDialogSurface } from "@/lib/dom-overlays";
import { lazyWithPreload } from "@/lib/lazy-with-preload";
import { cn } from "@/lib/utils";
import type { RemotePageProps } from "./RemoteConnectionsPage";
const RemoteConnectionsPage = lazyWithPreload(async () => ({ default: (await import("./RemoteConnectionsPage")).RemoteConnectionsPage }));
export function preloadRemoteConnectionsPage(): Promise<void> { return RemoteConnectionsPage.preload(); }
const HIDDEN = "[hidden], [inert], [aria-hidden='true']";
const EDITABLE = 'input, textarea, select, [contenteditable="true"], [contenteditable=""], [role="textbox"], [role="combobox"], [role="spinbutton"]';
const POPUP = '[role="menu"], [role="listbox"], [role="dialog"], [role="alertdialog"]';
const ACTION_BTN = "h-9 gap-1.5 rounded-full ps-3.5 pe-4 text-[13px] font-medium";
const isEditable = (node: EventTarget | null) =>
  node instanceof HTMLElement && (node.isContentEditable || Boolean(node.closest(EDITABLE)));
const hasOpenPopup = (target: EventTarget | null, active: Element | null) =>
  [target, active].some(n => n instanceof Element && (n.closest(POPUP) || n.closest('[aria-expanded="true"][aria-haspopup]:not([aria-haspopup="false"])')))
  || Array.from(document.querySelectorAll(POPUP)).some(n => n.getAttribute("data-state") !== "closed" && !n.closest(HIDDEN));
export function LazyRemoteConnectionsPage(props: RemotePageProps & { onBackToChat: () => void }) {
  const { hostChromeInset, onBackToChat } = props;
  const { t } = useTranslation();
  const surface = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const node = surface.current;
    if (node && !node.closest(HIDDEN) && !node.contains(document.activeElement) && !hasOpenDialogSurface()) node.focus({ preventScroll: true });
  }, []);
  useEffect(() => {
    const leave = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.defaultPrevented || e.isComposing || e.repeat || e.altKey || e.ctrlKey || e.metaKey || e.shiftKey
        || hasAnyOverlayMounted() || isEditable(e.target) || isEditable(document.activeElement)
        || hasOpenPopup(e.target, document.activeElement) || surface.current?.closest(HIDDEN)) return;
      e.preventDefault();
      onBackToChat();
    };
    document.addEventListener("keydown", leave);
    return () => document.removeEventListener("keydown", leave);
  }, [onBackToChat]);
  return <div ref={surface} tabIndex={-1} className="relative flex min-h-0 flex-1 flex-col outline-none">
    <SurfaceErrorBoundary fallback={
      <div className={cn("flex min-h-0 flex-1 flex-col overflow-auto bg-settings-canvas px-5 py-12 sm:px-8",
        hostChromeInset && "pt-[4.25rem] sm:pt-[4.25rem] lg:pt-[4.75rem]")}>
        <div className="m-auto flex w-full max-w-[23rem] animate-in fade-in-0 slide-in-from-bottom-1 flex-col items-center rounded-panel bg-settings-surface px-7 py-9 text-center duration-200 ease-out motion-reduce:animate-none">
          <div className="mb-4 flex h-12 w-12 items-center justify-center rounded-full bg-background/90 text-muted-foreground shadow-[0_4px_14px_hsl(var(--foreground)/0.06)] dark:bg-white/[0.08] dark:shadow-[0_6px_16px_rgba(0,0,0,0.22)]">
            <PlugZapLargeIcon aria-hidden="true" className="h-6 w-6" />
          </div>
          <p role="alert" className="text-pretty text-[16px] font-semibold tracking-tight text-foreground">{t("app.loading.failed")}</p>
          <div className="mt-5 flex flex-wrap items-center justify-center gap-2">
            <Button size="sm" className={ACTION_BTN} onClick={() => window.location.reload()}>
              <RefreshCw aria-hidden="true" className="h-3.5 w-3.5" />{t("app.loading.reloadPage")}
            </Button>
            <Button size="sm" variant="ghost" className={`${ACTION_BTN} text-muted-foreground hover:text-foreground`} onClick={onBackToChat}>
              <ArrowLeft aria-hidden="true" className="h-3.5 w-3.5 rtl:rotate-180" />{t("remote.back")}
            </Button>
          </div>
        </div>
      </div>
    }>
      <Suspense fallback={<StartupShell embedded surface="remote" />}>
        <RemoteConnectionsPage {...props} />
      </Suspense>
    </SurfaceErrorBoundary>
  </div>;
}
