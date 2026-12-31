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

const RemoteConnectionsPage = lazyWithPreload(async () => {
  const module = await import("./RemoteConnectionsPage");
  return { default: module.RemoteConnectionsPage };
});

export function preloadRemoteConnectionsPage(): Promise<void> {
  return RemoteConnectionsPage.preload();
}

const hiddenSurface = "[hidden], [inert], [aria-hidden='true']";
const editableControl = 'input, textarea, select, [contenteditable="true"], [contenteditable=""], [role="textbox"], [role="combobox"], [role="spinbutton"]';
const openPopupSelector = '[role="menu"], [role="listbox"], [role="dialog"], [role="alertdialog"]';

function isEditableControl(node: EventTarget | null): boolean {
  return node instanceof HTMLElement && (node.isContentEditable || Boolean(node.closest(editableControl)));
}

function hasOpenPopupOrMenu(target: EventTarget | null, active: Element | null): boolean {
  for (const node of [target, active]) {
    if (!(node instanceof Element)) continue;
    if (node.closest(openPopupSelector)
      || node.closest('[aria-expanded="true"][aria-haspopup]:not([aria-haspopup="false"])')) return true;
  }
  for (const node of document.querySelectorAll(openPopupSelector)) {
    if (node.getAttribute("data-state") !== "closed" && !node.closest(hiddenSurface)) return true;
  }
  return false;
}

export function LazyRemoteConnectionsPage(props: RemotePageProps & { onBackToChat: () => void }) {
  const { hostChromeInset, onBackToChat } = props;
  const { t } = useTranslation();
  const surface = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const node = surface.current;
    if (node && !node.closest(hiddenSurface) && !node.contains(document.activeElement) && !hasOpenDialogSurface()) {
      node.focus({ preventScroll: true });
    }
  }, []);
  useEffect(() => {
    const leave = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented || event.isComposing || event.repeat
        || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey || hasAnyOverlayMounted()
        || isEditableControl(event.target) || isEditableControl(document.activeElement)
        || hasOpenPopupOrMenu(event.target, document.activeElement)
        || surface.current?.closest(hiddenSurface)) return;
      event.preventDefault();
      onBackToChat();
    };
    document.addEventListener("keydown", leave);
    return () => document.removeEventListener("keydown", leave);
  }, [onBackToChat]);
  return <div ref={surface} tabIndex={-1} className="relative flex min-h-0 flex-1 flex-col outline-none">
    <SurfaceErrorBoundary fallback={
      <div className={cn(
        "flex min-h-0 flex-1 flex-col overflow-auto bg-settings-canvas px-5 py-12 sm:px-8",
        hostChromeInset && "pt-[4.25rem] sm:pt-[4.25rem] lg:pt-[4.75rem]",
      )}>
        <div className="m-auto flex w-full max-w-[23rem] animate-in fade-in-0 slide-in-from-bottom-1 flex-col items-center rounded-panel bg-settings-surface px-7 py-9 text-center duration-200 ease-out motion-reduce:animate-none">
          <div className="mb-4 flex h-12 w-12 items-center justify-center rounded-full bg-background/90 text-muted-foreground shadow-[0_4px_14px_hsl(var(--foreground)/0.06)] dark:bg-white/[0.08] dark:shadow-[0_6px_16px_rgba(0,0,0,0.22)]">
            <PlugZapLargeIcon aria-hidden="true" className="h-6 w-6" />
          </div>
          <p role="alert" className="text-pretty text-[16px] font-semibold tracking-tight text-foreground">
            {t("app.loading.failed")}
          </p>
          <div className="mt-5 flex flex-wrap items-center justify-center gap-2">
            <Button size="sm" className="h-9 gap-1.5 rounded-full ps-3.5 pe-4 text-[13px] font-medium"
              onClick={() => window.location.reload()}>
              <RefreshCw aria-hidden="true" className="h-3.5 w-3.5" />
              {t("app.loading.reloadPage")}
            </Button>
            <Button size="sm" variant="ghost"
              className="h-9 gap-1.5 rounded-full ps-3.5 pe-4 text-[13px] font-medium text-muted-foreground hover:text-foreground"
              onClick={onBackToChat}>
              <ArrowLeft aria-hidden="true" className="h-3.5 w-3.5 rtl:rotate-180" />
              {t("remote.back")}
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
