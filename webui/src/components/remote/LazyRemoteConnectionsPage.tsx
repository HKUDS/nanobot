import { lazy, Suspense, useEffect, useRef } from "react";
import { useTranslation } from "react-i18next";
import { StartupShell } from "@/components/StartupShell";
import { SurfaceErrorBoundary } from "@/components/SurfaceErrorBoundary";
import { Button } from "@/components/ui/button";
import { hasAnyOverlayMounted, hasOpenDialogSurface } from "@/lib/dom-overlays";

const RemoteConnectionsPage = lazy(async () => {
  const module = await import("./RemoteConnectionsPage");
  return { default: module.RemoteConnectionsPage };
});

const hiddenSurface = "[hidden], [inert], [aria-hidden='true']";

export function LazyRemoteConnectionsPage({ hostChromeInset, onBackToChat }: {
  hostChromeInset?: boolean;
  onBackToChat: () => void;
}) {
  const { t } = useTranslation();
  const surface = useRef<HTMLDivElement>(null);
  useEffect(() => {
    // Move keyboard input out of the remote iframe even before the directory loads.
    const node = surface.current;
    if (node && !node.closest(hiddenSurface) && !node.contains(document.activeElement) && !hasOpenDialogSurface()) {
      node.focus({ preventScroll: true });
    }
  }, []);
  useEffect(() => {
    const leave = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented || event.isComposing || event.repeat
        || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey || hasAnyOverlayMounted()
        || surface.current?.closest(hiddenSurface)) return;
      event.preventDefault();
      onBackToChat();
    };
    // A selected host stops document key events before they reach window.
    document.addEventListener("keydown", leave);
    return () => document.removeEventListener("keydown", leave);
  }, [onBackToChat]);
  return <div ref={surface} tabIndex={-1} className="relative flex min-h-0 flex-1 flex-col outline-none">
    <SurfaceErrorBoundary fallback={
      <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-3 bg-background p-6 text-center">
        <p role="alert" className="max-w-sm text-sm text-destructive">{t("app.loading.failed")}</p>
        <Button variant="ghost" onClick={onBackToChat}>{t("remote.back")}</Button>
      </div>
    }>
      <Suspense fallback={<StartupShell embedded surface="remote" />}>
        <RemoteConnectionsPage hostChromeInset={hostChromeInset} />
      </Suspense>
    </SurfaceErrorBoundary>
  </div>;
}
