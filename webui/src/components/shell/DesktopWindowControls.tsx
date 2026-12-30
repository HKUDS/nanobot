import { useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";

import { WindowClose, WindowMaximize, WindowMinimize, WindowRestore } from "@/icons";
import { HoverHint } from "@/components/ui/hover-hint";
import { useLiquidGlass } from "@/lib/liquid-glass";
import { desktopWindowControls, type DesktopWindowControlsBridge } from "@/lib/runtime";
import { cn } from "@/lib/utils";

const baseButtonClass =
  "host-no-drag inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-full text-muted-foreground transition-colors duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring";

const neutralHoverClass =
  "hover:bg-foreground/[0.06] hover:text-foreground active:bg-foreground/[0.1] dark:hover:bg-white/[0.09] dark:active:bg-white/[0.14]";

const closeHoverClass =
  "hover:bg-[#e81123] hover:text-white active:bg-[#c50f1f] active:text-white dark:hover:bg-[#e81123] dark:hover:text-white";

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
    const sync = () => controls.syncTheme(root.classList.contains("dark") ? "dark" : "light");
    sync();
    const observer = new MutationObserver(sync);
    observer.observe(root, { attributes: true, attributeFilter: ["class"] });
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
        className="pointer-events-none fixed right-4 top-1.5 z-[70] flex h-9 items-center"
      >
        <div
          ref={capsuleRef}
          role="group"
          aria-label={t("workspace.navigation.windowControls")}
          data-testid="topbar-window-controls"
          className="liquid-glass-capsule host-no-drag pointer-events-auto flex h-9 shrink-0 items-center gap-0.5 rounded-full px-1"
        >
          <HoverHint side="bottom" content={minimizeLabel}>
            <button
              type="button"
              data-testid="window-control-minimize"
              aria-label={minimizeLabel}
              onClick={() => controls.perform("minimize")}
              className={cn(baseButtonClass, neutralHoverClass)}
            >
              <WindowMinimize className="h-4 w-4" />
            </button>
          </HoverHint>
          <HoverHint side="bottom" content={maximizeLabel}>
            <button
              type="button"
              data-testid="window-control-maximize"
              aria-label={maximizeLabel}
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
              onClick={() => controls.perform("close")}
              className={cn(baseButtonClass, closeHoverClass)}
            >
              <WindowClose className="h-4 w-4" />
            </button>
          </HoverHint>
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
