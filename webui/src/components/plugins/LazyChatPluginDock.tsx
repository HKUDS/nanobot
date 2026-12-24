import { Suspense, useEffect, useMemo, useState, useSyncExternalStore } from "react";

import { lazyWithPreload } from "@/lib/lazy-with-preload";
import { getToolsCatalog } from "@/lib/tools-catalog-cache";
import { useClient } from "@/providers/ClientProvider";

const LazyChatPluginDockImpl = lazyWithPreload(() =>
  import("./ChatPluginDock").then(({ ChatPluginDock }) => ({ default: ChatPluginDock })),
);

function scheduleIdle(task: () => void, delayMs: number, timeoutMs: number): () => void {
  const idleApi = window as Window & {
    requestIdleCallback?: (cb: () => void, opts?: { timeout: number }) => number;
    cancelIdleCallback?: (id: number) => void;
  };
  if (typeof idleApi.requestIdleCallback === "function") {
    const id = idleApi.requestIdleCallback(task, { timeout: timeoutMs });
    return () => {
      idleApi.cancelIdleCallback?.(id);
    };
  }
  const timer = window.setTimeout(task, delayMs);
  return () => {
    window.clearTimeout(timer);
  };
}

export function ChatPluginDockHost({
  theme,
  visible,
  layoutKey,
}: {
  theme: "light" | "dark";
  visible: boolean;
  layoutKey?: string;
}) {
  const { client, token } = useClient();
  const catalog = useMemo(() => getToolsCatalog(client, token), [client, token]);
  const snapshot = useSyncExternalStore(catalog.subscribe, catalog.getSnapshot, catalog.getSnapshot);

  useEffect(() => {
    if (!visible) return;
    if (snapshot.mcpPresets !== null && catalog.mcpFresh()) return;
    return scheduleIdle(
      () => {
        void catalog.requestMcpPresets(false).catch(() => {
          // Keep chat undisturbed when catalog cannot be fetched.
        });
      },
      100,
      200,
    );
  }, [catalog, snapshot.invalidation, snapshot.mcpPresets, visible]);

  const hasPluginSurface = useMemo(
    () =>
      Boolean(
        snapshot.mcpPresets?.presets?.some(
          (item) =>
            Boolean(item.webui_authorized && item.webui_views && item.webui_views.length > 0)
            || Boolean(item.runtime_service?.declared),
        ),
      ),
    [snapshot.mcpPresets?.presets],
  );

  const [everActivated, setEverActivated] = useState(false);
  if (hasPluginSurface && !everActivated) {
    setEverActivated(true);
  }

  if (!hasPluginSurface && !everActivated) {
    return null;
  }

  return (
    <Suspense fallback={null}>
      <LazyChatPluginDockImpl theme={theme} visible={visible} layoutKey={layoutKey} />
    </Suspense>
  );
}
