import { type PointerEvent, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";

import { WindowClose, WindowMaximize, WindowMinimize, WindowRestore } from "@/icons";
import { HoverHint } from "@/components/ui/hover-hint";
import { useLiquidGlass } from "@/lib/liquid-glass";
import { desktopWindowControls, type DesktopWindowControlsBridge } from "@/lib/runtime";
import { cn } from "@/lib/utils";

const baseButtonClass =
  "icon-action host-no-drag relative !min-h-0 !min-w-0 inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-full text-muted-foreground transition-colors duration-150 active:scale-100 active:[&>svg]:scale-[0.92] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring [@media(pointer:fine)]:before:absolute [@media(pointer:fine)]:before:-inset-y-1 [@media(pointer:fine)]:before:-inset-x-px";

const neutralHoverClass =
  "hover:bg-foreground/[0.06] hover:text-foreground active:bg-foreground/[0.1] dark:hover:bg-white/[0.09] dark:active:bg-white/[0.14]";

const closeHoverClass =
  "hover:bg-red-500/[0.14] hover:text-red-600 active:bg-red-500/[0.22] active:text-red-600 dark:hover:bg-red-500/[0.22] dark:hover:text-red-400 dark:active:bg-red-500/[0.3] dark:active:text-red-300";

function preventPrimaryFocus(event: PointerEvent<HTMLButtonElement>) {
  if (event.button === 0) event.preventDefault();
}

function DesktopWindowControlsCapsule({
  controls,
  fallbackDrag,
}: {
  controls: DesktopWindowControlsBridge;
  fallbackDrag: boolean;
}) {
  const { t } = useTranslation();
  const [maximized, setMaximized] = useState(false);
  const capsuleRef = useRef<HTMLDivElement>(null);

  useLiquidGlass(capsuleRef, { rim: "along", refract: true });

  useEffect(() => controls.subscribeMaximized(setMaximized), [controls]);

  useEffect(() => {
    const root = document.documentElement;
    let lastTheme: "dark" | "light" | null = null;
    let lastLocale: string | null = null;
    const sync = () => {
      const theme: "dark" | "light" = root.classList.contains("dark") ? "dark" : "light";
      if (theme !== lastTheme) {
        lastTheme = theme;
        controls.syncTheme(theme);
      }
      const locale = root.lang.trim();
      if (locale && locale !== lastLocale) {
        lastLocale = locale;
        controls.syncLocale(locale);
      }
    };
    sync();
    const observer = new MutationObserver(sync);
    observer.observe(root, { attributes: true, attributeFilter: ["class", "lang"] });
    return () => observer.disconnect();
  }, [controls]);

  const minimizeLabel = t("workspace.navigation.minimizeWindow");
  const maximizeLabel = t(maximized ? "workspace.navigation.restoreWindow" : "workspace.navigation.maximizeWindow");
  const closeLabel = t("common.close");

  return (
    <>
      {fallbackDrag && (
        <div
          data-desktop-drag-strip=""
          aria-hidden="true"
          className="fixed inset-x-0 top-0 z-40 h-12"
        />
      )}
      <div
        data-desktop-window-controls=""
        dir="ltr"
        className="pointer-events-auto fixed right-[var(--page-gutter,1rem)] top-1.5 z-[70] flex h-9 items-center"
      >
        <div
          ref={capsuleRef}
          role="group"
          aria-label={t("workspace.navigation.windowControls")}
          data-testid="topbar-window-controls"
          onPointerDown={(event) => event.nativeEvent.stopPropagation()}
          className="liquid-glass-capsule host-no-drag pointer-events-auto flex h-9 shrink-0 items-center rounded-full px-1"
        >
          <div className="flex h-7 items-center gap-0.5 transition-opacity duration-200 media-hover:opacity-80 hover:opacity-100 focus-within:opacity-100">
            <HoverHint side="bottom" content={minimizeLabel}>
              <button
                type="button"
                data-testid="window-control-minimize"
                aria-label={minimizeLabel}
                onPointerDown={preventPrimaryFocus}
                onClick={() => controls.perform("minimize")}
                className={cn(baseButtonClass, neutralHoverClass, "[@media(pointer:fine)]:before:-left-1")}
              >
                <WindowMinimize className="h-4 w-4" />
              </button>
            </HoverHint>
            <HoverHint side="bottom" content={maximizeLabel}>
              <button
                type="button"
                data-testid="window-control-maximize"
                aria-label={maximizeLabel}
                onPointerDown={preventPrimaryFocus}
                onClick={() => controls.perform("toggleMaximize")}
                className={cn(baseButtonClass, neutralHoverClass)}
              >
                {maximized ? <WindowRestore className="h-4 w-4" /> : <WindowMaximize className="h-4 w-4" />}
              </button>
            </HoverHint>
            <HoverHint side="bottom" content={closeLabel}>
              <button
                type="button"
                data-testid="window-control-close"
                aria-label={closeLabel}
                onPointerDown={preventPrimaryFocus}
                onClick={() => controls.perform("close")}
                className={cn(baseButtonClass, closeHoverClass, "[@media(pointer:fine)]:before:-right-1")}
              >
                <WindowClose className="h-4 w-4" />
              </button>
            </HoverHint>
          </div>
        </div>
      </div>
    </>
  );
}

export function DesktopWindowChrome({ fallbackDrag = false }: { fallbackDrag?: boolean }) {
  const controls = useMemo(() => desktopWindowControls(), []);
  if (!controls) return null;
  return <DesktopWindowControlsCapsule controls={controls} fallbackDrag={fallbackDrag} />;
}
