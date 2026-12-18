import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { fetchInstalledCliApps, listSlashCommands } from "@/lib/api";
import { CLI_APPS_CHANGED_EVENT, installedCliAppsFromPayload, isCliAppsPayload } from "@/lib/cli-app-events";
import { useMcpPresetCatalog } from "@/hooks/useMcpPresetCatalog";
import { installedMcpPresetsFromPayload } from "@/lib/mcp-preset-events";
import { getToolsCatalog } from "@/lib/tools-catalog-cache";
import type { CliAppInfo, CliAppsPayload, SlashCommand } from "@/lib/types";
import { useClient } from "@/providers/ClientProvider";

function useInstalledCliApps(requestCount: number, getToken: () => string) {
  const [apps, setApps] = useState<CliAppInfo[]>([]);
  const loadedRef = useRef(false);
  const pendingRef = useRef<Promise<CliAppsPayload> | null>(null);

  useEffect(() => {
    let cancelled = false;
    let refreshQueued = false;
    let refreshAfterFlight = false;
    let refreshing = false;
    let payloadVersion = 0;
    const refresh = async (): Promise<void> => {
      if (refreshing) return;
      refreshing = true;
      const version = payloadVersion;
      const pending = pendingRef.current ?? fetchInstalledCliApps(getToken());
      pendingRef.current = pending;
      try {
        const payload = await pending;
        if (!cancelled && version === payloadVersion) {
          loadedRef.current = true;
          setApps(installedCliAppsFromPayload(payload));
        }
      } catch {
        // Keep the last successful catalog during transient refresh failures.
      } finally {
        if (pendingRef.current === pending) pendingRef.current = null;
        refreshing = false;
        if (refreshAfterFlight && !cancelled) {
          refreshAfterFlight = false;
          void refresh();
        }
      }
    };
    const queueRefresh = () => {
      if (!requestCount || document.visibilityState === "hidden" || refreshQueued) return;
      refreshQueued = true;
      queueMicrotask(() => {
        refreshQueued = false;
        if (!cancelled) void refresh();
      });
    };
    if (requestCount && !loadedRef.current) void refresh();

    const refreshOnChanged = (event: Event) => {
      const payload = (event as CustomEvent<unknown>).detail;
      if (isCliAppsPayload(payload)) {
        payloadVersion += 1;
        loadedRef.current = true;
        setApps(installedCliAppsFromPayload(payload));
        return;
      }
      if (refreshing) {
        refreshAfterFlight = true;
        return;
      }
      queueRefresh();
    };

    window.addEventListener(CLI_APPS_CHANGED_EVENT, refreshOnChanged);
    return () => {
      cancelled = true;
      window.removeEventListener(CLI_APPS_CHANGED_EVENT, refreshOnChanged);
    };
  }, [requestCount, CLI_APPS_CHANGED_EVENT, fetchInstalledCliApps, getToken, isCliAppsPayload, installedCliAppsFromPayload]);

  return apps;
}

export function useThreadMentionCatalogs() {
  const { client, token, getToken } = useClient();
  const [mentionCatalogRequestCount, setMentionCatalogRequestCount] = useState(0);
  const requestMentionCatalogs = useCallback(() => setMentionCatalogRequestCount((count) => count + 1), []);
  const cliApps = useInstalledCliApps(mentionCatalogRequestCount, getToken);
  const toolsCatalog = getToolsCatalog(client, token);
  const mcpPayload = useMcpPresetCatalog(toolsCatalog, mentionCatalogRequestCount, true);
  const mcpPresets = useMemo(() => mcpPayload ? installedMcpPresetsFromPayload(mcpPayload) : [], [mcpPayload]);
  return { requestMentionCatalogs, toolsCatalog, cliApps, mcpPresets };
}

export function useThreadSlashCommands(temporary: boolean, channelSession: boolean) {
  const { getToken } = useClient();
  const [slashCommands, setSlashCommands] = useState<SlashCommand[]>([]);
  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const commands = await listSlashCommands(getToken());
        if (!cancelled) setSlashCommands(commands);
      } catch {
        if (!cancelled) setSlashCommands([]);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [getToken]);

  return useMemo(
    () => temporary
      ? slashCommands.filter(({ command }) => command === "/model" || command === "/stop")
      : channelSession
        ? slashCommands.filter(({ command }) => command !== "/new" && command !== "/restart" && command !== "/trigger")
        : slashCommands,
    [channelSession, slashCommands, temporary],
  );
}
