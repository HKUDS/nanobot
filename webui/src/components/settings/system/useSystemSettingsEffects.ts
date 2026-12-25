import { useCallback, useEffect } from "react";
import { useTranslation } from "react-i18next";

import type { SettingsModel } from "@/application/settings/settings-model";
import { isCapabilitySection, type SettingsSectionKey } from "../contracts";
import { CLI_APPS_REFRESH_MAX_RETRIES, CLI_APPS_REFRESH_RETRY_MS } from "./AppsSettings";
import { catalogRequestErrorMessage } from "./catalog-request-error";
import { registerAppsCatalogRetry } from "./systemSettingsHelpers";
import type { SystemSettingsState } from "./useSystemSettingsState";
import { fetchAutomations, fetchNanobotFeatures } from "@/lib/api";
import { AUTOMATIONS_POLL_MS, rememberAutomations, settingsRevisits } from "@/lib/settings-revisits";
import { useClient } from "@/providers/ClientProvider";
import { usePageVisibility } from "@/hooks/usePageVisibility";

function useCatalogReader({ toolsCatalog, invalidation, updateApps, cliApps, mcpPresets }: SystemSettingsState,
  source: "cli" | "mcp", enabled: boolean) {
  const { t } = useTranslation();
  const cli = source === "cli";
  const pending = cli ? Boolean(cliApps?.catalog_refresh_pending) : Boolean(mcpPresets?.presets.some(
    preset => preset.proxy_apply_status === "applying" || preset.runtime_status === "connecting",
  ));
  useEffect(() => {
    if (!enabled) return;
    let cancelled = false;
    let timer: number | undefined;
    let retries = 0;
    let readFailed = false;
    const snapshot = toolsCatalog.getSnapshot();
    const delay = cli ? CLI_APPS_REFRESH_RETRY_MS : 1000;
    const fresh = cli ? toolsCatalog.cliFresh() : toolsCatalog.mcpFresh();
    const load = cli ? toolsCatalog.loadCliApps : toolsCatalog.loadMcpPresets;
    const refresh = async () => {
      try {
        await load();
        if (cancelled) return;
        readFailed = false;
        if (cli) updateApps({ cliError: null });
        if (pending && (!cli || retries++ < CLI_APPS_REFRESH_MAX_RETRIES)) timer = window.setTimeout(refresh, delay);
      } catch (err) {
        if (cancelled) return;
        if (!readFailed) {
          const message = catalogRequestErrorMessage(err, t);
          updateApps(cli ? { cliError: message } : { mcpError: message });
          readFailed = true;
        }
        if (!cli && pending) timer = window.setTimeout(refresh, 5000);
      } finally {
        if (!cancelled) updateApps(cli ? { cliAppsLoading: false } : { mcpPresetsLoading: false });
      }
    };
    updateApps(cli ? { cliAppsLoading: !snapshot.cliApps } : { mcpPresetsLoading: !snapshot.mcpPresets });
    if (!fresh) void refresh();
    else if (pending) timer = window.setTimeout(refresh, delay);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [cli, enabled, toolsCatalog, invalidation, pending, updateApps, t]);
}

export function useSystemSettingsEffects(state: SystemSettingsState, activeSection: SettingsSectionKey,
  captureCatalogRestart: SettingsModel["captureCatalogRestart"]) {
  const { client, getToken } = useClient();
  const pageVisible = usePageVisibility();
  const { visit, update, updateApps, toolsCatalog } = state;
  useEffect(() => {
    const clear = () => updateApps({ cliError: null, mcpError: null });
    clear();
    return registerAppsCatalogRetry(() => {
      clear();
      toolsCatalog.invalidate();
    });
  }, [updateApps, toolsCatalog]);
  useCatalogReader(state, "cli", activeSection === "apps");
  useCatalogReader(state, "mcp", activeSection === "apps" && pageVisible);

  useEffect(() => {
    const channels = activeSection === "channels";
    if (!pageVisible || !(channels || activeSection === "models" || activeSection === "runtime" || isCapabilitySection(activeSection))) return;
    let cancelled = false;
    let refreshing = false;
    let readError: string | null = null;
    const refresh = async (initial = false) => {
      if (refreshing) return;
      refreshing = true;
      const applyRestartState = captureCatalogRestart();
      if (initial) update({ nanobotFeaturesLoading: true });
      try {
        const payload = await fetchNanobotFeatures(getToken());
        if (cancelled) return;
        const recovered = readError;
        readError = null;
        update(prev => ({
          nanobotFeatures: payload,
          nanobotFeaturesError: recovered && prev.nanobotFeaturesError === recovered ? null : prev.nanobotFeaturesError,
        }));
        applyRestartState(payload);
      } catch (err) {
        const message = (err as Error).message;
        if (!cancelled && message !== "HTTP 404") {
          readError = message;
          update({ nanobotFeaturesError: message });
        }
      } finally {
        refreshing = false;
        if (!cancelled && initial) update({ nanobotFeaturesLoading: false });
      }
    };
    void refresh(true);
    const interval = channels ? window.setInterval(refresh, 5000) : undefined;
    const onFocus = () => { if (document.visibilityState !== "hidden") void refresh(); };
    if (channels) {
      window.addEventListener("focus", onFocus);
      document.addEventListener("visibilitychange", onFocus);
    }
    return () => {
      cancelled = true;
      window.clearInterval(interval);
      window.removeEventListener("focus", onFocus);
      document.removeEventListener("visibilitychange", onFocus);
    };
  }, [activeSection, getToken, pageVisible, captureCatalogRestart, update]);

  const refreshAutomations = useCallback(async (showLoading = false) => {
    if (!visit.mounted) return;
    const revision = visit.automationRevision;
    const visits = settingsRevisits(client);
    const previous = visits.automations;
    if (showLoading) update({ automationsLoading: true });
    try {
      const payload = await fetchAutomations(getToken());
      if (visit.automationRevision !== revision || visits.automations !== previous) return;
      update({ automations: rememberAutomations(client, payload), automationsError: null });
    } catch (err) {
      if (visit.automationRevision === revision) update({ automationsError: (err as Error).message });
    } finally {
      if (showLoading && visit.automationRevision === revision) update({ automationsLoading: false });
    }
  }, [client, getToken, visit, update]);

  useEffect(() => {
    if (activeSection !== "automations" || !pageVisible) return;
    let refreshing = false;
    const refresh = (showLoading = false) => {
      if (refreshing) return;
      refreshing = true;
      void refreshAutomations(showLoading).finally(() => { refreshing = false; });
    };
    const last = settingsRevisits(client).automations;
    if (last) update({ automations: last.data, automationsLoading: false });
    if (!last || last.expires <= Date.now()) refresh(!last);
    const interval = window.setInterval(refresh, AUTOMATIONS_POLL_MS);
    const onFocus = () => refresh();
    window.addEventListener("focus", onFocus);
    return () => {
      visit.automationRevision++;
      window.clearInterval(interval);
      window.removeEventListener("focus", onFocus);
    };
  }, [activeSection, client, pageVisible, refreshAutomations, visit, update]);

  return refreshAutomations;
}
