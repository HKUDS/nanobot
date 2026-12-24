import { useCallback, useEffect, useRef, useState, type PointerEvent as ReactPointerEvent } from "react";
import { useTranslation } from "react-i18next";

import { Minus, PauseCircle, RotateCcw, X } from "@/icons";
import { PluginViewFrame, usePluginViewHost } from "@/components/plugins/PluginViewSurface";
import type { OpenPluginWindow } from "@/components/plugins/plugin-window-model";
import { Button } from "@/components/ui/button";
import { LoadingRing } from "@/components/ui/loading-ring";
import { useToast } from "@/components/ui/toast";
import { cn } from "@/lib/utils";

export function PluginFloatingWindow({
  win,
  zIndex,
  focused,
  theme,
  onFocus,
  onMove,
  onMinimize,
  onClose,
  onAuthorizationChanged,
}: {
  win: OpenPluginWindow;
  zIndex: number;
  focused: boolean;
  theme: "light" | "dark";
  onFocus: (key: string) => void;
  onMove: (key: string, x: number, y: number) => void;
  onMinimize: (key: string) => void;
  onClose: (key: string) => void;
  onAuthorizationChanged: () => void;
}) {
  const { t } = useTranslation();
  const tx = (key: string, fallback: string) => t(key, { defaultValue: fallback });
  const showToast = useToast();
  const [dragging, setDragging] = useState(false);
  const minimized = win.mode === "minimized";
  const minimizedRef = useRef(minimized);
  minimizedRef.current = minimized;
  const focusTimerRef = useRef<number | null>(null);
  const iframeElementRef = useRef<HTMLIFrameElement | null>(null);
  const dragRef = useRef<{
    pointerId: number;
    startClientX: number;
    startClientY: number;
    originX: number;
    originY: number;
  } | null>(null);

  const clearPendingFocusCheck = useCallback(() => {
    if (focusTimerRef.current !== null) {
      window.clearTimeout(focusTimerRef.current);
      focusTimerRef.current = null;
    }
  }, []);

  const raiseIfIframeActive = useCallback(() => {
    if (minimizedRef.current) return;
    const frame = iframeElementRef.current;
    if (!frame || document.activeElement !== frame) return;
    onFocus(win.key);
  }, [onFocus, win.key]);

  const scheduleIframeFocusCheck = useCallback(() => {
    if (minimizedRef.current) return;
    raiseIfIframeActive();
    clearPendingFocusCheck();
    focusTimerRef.current = window.setTimeout(() => {
      focusTimerRef.current = null;
      raiseIfIframeActive();
    }, 0);
  }, [clearPendingFocusCheck, raiseIfIframeActive]);

  const handleLoadError = useCallback(
    (message: string) => {
      showToast?.({
        tone: "error",
        message,
        dedupeKey: `plugin-window:load:${win.plugin}:${win.viewId}`,
      });
    },
    [showToast, win.plugin, win.viewId],
  );

  const {
    iframeRef,
    loaded,
    loading,
    unavailable,
    revoking,
    handleFrameLoad,
    handleReload,
    revokePagesAuthorization,
  } = usePluginViewHost({
    plugin: win.plugin,
    viewId: win.viewId,
    theme,
    onAuthorizationChanged,
    onLoadError: handleLoadError,
    onBackendInvalidated: handleLoadError,
    onFrameFocus: scheduleIframeFocusCheck,
  });

  iframeElementRef.current = iframeRef.current;

  // Detect real browser focus entering this visible iframe from the host window
  // (without polling, swallowing clicks, or accessing the sandboxed child document).
  useEffect(() => {
    iframeElementRef.current = iframeRef.current;
  });

  useEffect(() => {
    if (minimized) {
      clearPendingFocusCheck();
      return;
    }
    const onWindowBlur = () => {
      scheduleIframeFocusCheck();
    };
    const onDocumentFocusIn = () => {
      raiseIfIframeActive();
    };
    window.addEventListener("blur", onWindowBlur);
    document.addEventListener("focusin", onDocumentFocusIn);
    return () => {
      window.removeEventListener("blur", onWindowBlur);
      document.removeEventListener("focusin", onDocumentFocusIn);
      clearPendingFocusCheck();
    };
  }, [clearPendingFocusCheck, minimized, raiseIfIframeActive, scheduleIframeFocusCheck]);

  const handleRevoke = useCallback(async () => {
    try {
      const result = await revokePagesAuthorization();
      if (!result) return;
      showToast?.({
        tone: "success",
        message: t("settings.apps.pagesRevokedToast", { name: result.displayName }),
        dedupeKey: `plugin-window:revoked:${win.plugin}`,
      });
      onClose(win.key);
    } catch (err: unknown) {
      const message = err instanceof Error && err.message ? err.message : t("settings.apps.loadFailed");
      showToast?.({
        tone: "error",
        message,
        dedupeKey: `plugin-window:revoke-error:${win.plugin}`,
      });
    }
  }, [onClose, revokePagesAuthorization, showToast, t, win.key, win.plugin]);

  const handleDragPointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.button !== 0 && event.pointerType === "mouse") return;
    if ((event.target as HTMLElement | null)?.closest("button")) return;
    onFocus(win.key);
    dragRef.current = {
      pointerId: event.pointerId,
      startClientX: event.clientX,
      startClientY: event.clientY,
      originX: win.x,
      originY: win.y,
    };
    setDragging(true);
    try {
      event.currentTarget.setPointerCapture(event.pointerId);
    } catch {
      // Ignore synthetic events without active pointer capture.
    }
  };

  const handleDragPointerMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    const drag = dragRef.current;
    if (!drag || drag.pointerId !== event.pointerId) return;
    const dx = event.clientX - drag.startClientX;
    const dy = event.clientY - drag.startClientY;
    onMove(win.key, drag.originX + dx, drag.originY + dy);
  };

  const endDrag = (event: ReactPointerEvent<HTMLDivElement>) => {
    const drag = dragRef.current;
    if (!drag || drag.pointerId !== event.pointerId) return;
    dragRef.current = null;
    setDragging(false);
    try {
      if (event.currentTarget.hasPointerCapture?.(event.pointerId)) {
        event.currentTarget.releasePointerCapture(event.pointerId);
      }
    } catch {
      // Ignore synthetic release errors.
    }
  };

  const headerTitle = loaded?.doc.view.title ?? win.viewTitle;
  const pluginDisplayName = loaded?.doc.display_name ?? win.displayName;
  const testIdSuffix = `${win.plugin}:${win.viewId}`;

  return (
    <section
      role="dialog"
      aria-modal="false"
      aria-label={`${pluginDisplayName}: ${headerTitle}`}
      aria-hidden={minimized || undefined}
      {...(minimized ? { inert: "" } : {})}
      data-testid={`plugin-floating-window:${testIdSuffix}`}
      data-window-mode={win.mode}
      onPointerDown={() => {
        if (!minimized) onFocus(win.key);
      }}
      style={{
        left: `${win.x}px`,
        top: `${win.y}px`,
        width: `${win.width}px`,
        height: `${win.height}px`,
        zIndex,
      }}
      className={cn(
        "pointer-events-auto absolute flex flex-col overflow-hidden rounded-[18px] border bg-background/95 shadow-[0_18px_48px_hsl(var(--foreground)/0.16)] backdrop-blur-xl transition-[opacity,transform,box-shadow] duration-200 ease-out motion-reduce:transition-none dark:bg-card/95 dark:shadow-[0_22px_54px_rgba(0,0,0,0.48)]",
        focused
          ? "border-foreground/[0.16] ring-1 ring-foreground/[0.06] dark:border-white/[0.18] dark:ring-white/[0.08]"
          : "border-foreground/[0.1] dark:border-white/[0.1]",
        dragging && "transition-none select-none",
        minimized && "pointer-events-none translate-x-10 scale-[0.22] opacity-0",
      )}
    >
      <header
        data-testid={`plugin-window-header:${testIdSuffix}`}
        onPointerDown={handleDragPointerDown}
        onPointerMove={handleDragPointerMove}
        onPointerUp={endDrag}
        onPointerCancel={endDrag}
        style={{ touchAction: "none" }}
        className="flex h-11 shrink-0 cursor-grab items-center justify-between gap-2 border-b border-foreground/[0.07] bg-foreground/[0.025] px-2.5 select-none active:cursor-grabbing dark:border-white/[0.08] dark:bg-white/[0.03]"
      >
        <div
          data-testid={`plugin-window-identity:${testIdSuffix}`}
          className="flex min-w-0 flex-1 items-center gap-2 overflow-hidden"
        >
          <PluginMiniGlyph
            displayName={pluginDisplayName}
            plugin={win.plugin}
            logoUrl={win.logoUrl}
            brandColor={win.brandColor}
          />
          <div className="min-w-0 flex-1 leading-tight">
            <div className="truncate text-[12.5px] font-semibold text-foreground">
              {headerTitle}
            </div>
            <div className="flex min-w-0 items-center gap-1.5 text-[11px] text-muted-foreground">
              <span className="truncate">{pluginDisplayName}</span>
              <code className="hidden shrink-0 font-mono text-[10px] opacity-80 sm:inline">
                {win.plugin}
              </code>
            </div>
          </div>
        </div>

        <div className="flex shrink-0 items-center gap-0.5">
          <Button
            type="button"
            variant="ghost"
            size="icon"
            data-testid={`plugin-window-reload:${testIdSuffix}`}
            aria-label={t("settings.apps.reloadPage")}
            title={t("settings.apps.reloadPage")}
            disabled={loading || revoking}
            onClick={handleReload}
            className="h-7 w-7 rounded-full text-muted-foreground hover:text-foreground"
          >
            <RotateCcw className="h-3.5 w-3.5" aria-hidden />
          </Button>
          <Button
            type="button"
            variant="ghost"
            size="icon"
            data-testid={`plugin-window-revoke:${testIdSuffix}`}
            aria-label={t("settings.apps.revokePages")}
            title={t("settings.apps.revokePages")}
            disabled={revoking}
            onClick={() => void handleRevoke()}
            className="h-7 w-7 rounded-full text-muted-foreground hover:text-foreground"
          >
            {revoking ? (
              <LoadingRing className="h-3.5 w-3.5" />
            ) : (
              <PauseCircle className="h-3.5 w-3.5" aria-hidden />
            )}
          </Button>
          <Button
            type="button"
            variant="ghost"
            size="icon"
            data-testid={`plugin-window-minimize:${testIdSuffix}`}
            aria-label={tx("pluginDock.minimizeWindow", "Minimize window")}
            title={tx("pluginDock.minimizeWindow", "Minimize window")}
            onClick={() => onMinimize(win.key)}
            className="h-7 w-7 rounded-full text-muted-foreground hover:text-foreground"
          >
            <Minus className="h-3.5 w-3.5" aria-hidden />
          </Button>
          <Button
            type="button"
            variant="ghost"
            size="icon"
            data-testid={`plugin-window-close:${testIdSuffix}`}
            aria-label={tx("pluginDock.closeWindow", "Close window")}
            title={tx("pluginDock.closeWindow", "Close window")}
            onClick={() => onClose(win.key)}
            className="h-7 w-7 rounded-full text-muted-foreground hover:text-foreground"
          >
            <X className="h-3.5 w-3.5" aria-hidden />
          </Button>
        </div>
      </header>

      <div className="relative flex min-h-0 flex-1 flex-col overflow-hidden bg-background">
        <PluginViewFrame
          iframeRef={iframeRef}
          loaded={loaded}
          loading={loading}
          unavailable={unavailable}
          onFrameLoad={handleFrameLoad}
          frameTestId={`plugin-window-frame:${testIdSuffix}`}
          unavailableTestId={`plugin-window-unavailable:${testIdSuffix}`}
          unavailableMessage={t("settings.apps.pageUnavailable")}
          unavailableAction={(
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => onClose(win.key)}
              className="h-8 rounded-full px-3.5 text-[12px] font-medium"
            >
              {tx("pluginDock.closeWindow", "Close window")}
            </Button>
          )}
        />
        {dragging ? (
          <div
            aria-hidden
            className="absolute inset-0 z-10 cursor-grabbing bg-transparent"
          />
        ) : null}
      </div>
    </section>
  );
}

export function PluginMiniGlyph({
  displayName,
  plugin,
  logoUrl,
  brandColor,
  size = "sm",
}: {
  displayName: string;
  plugin: string;
  logoUrl?: string | null;
  brandColor?: string | null;
  size?: "sm" | "md";
}) {
  const packagedLogo = logoUrl?.startsWith("data:image/") === true;
  const initials = displayName
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((part) => part[0]?.toUpperCase())
    .join("") || plugin.slice(0, 2).toUpperCase();
  const dimensions = size === "md" ? "h-8 w-8 rounded-[10px] text-[11.5px]" : "h-6 w-6 rounded-[7px] text-[10px]";

  if (packagedLogo && logoUrl) {
    return (
      <span className={cn("grid shrink-0 place-items-center overflow-hidden bg-muted/60", dimensions)}>
        <img
          src={logoUrl}
          alt=""
          draggable={false}
          referrerPolicy="no-referrer"
          className="h-full w-full object-contain"
        />
      </span>
    );
  }

  return (
    <span
      className={cn(
        "grid shrink-0 place-items-center font-semibold tracking-tight",
        dimensions,
        brandColor ? "text-white" : "bg-foreground/[0.08] text-foreground/80 dark:bg-white/[0.1]",
      )}
      style={brandColor ? { backgroundColor: brandColor } : undefined}
    >
      {initials}
    </span>
  );
}
