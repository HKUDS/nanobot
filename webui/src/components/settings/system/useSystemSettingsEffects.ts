import { useCallback, useEffect, type RefObject } from "react";
import { useTranslation } from "react-i18next";

import type { SettingsSectionKey } from "@/components/settings/contracts";
import {
  CLI_APPS_REFRESH_MAX_RETRIES,
  CLI_APPS_REFRESH_RETRY_MS,
} from "@/components/settings/system/AppsSettings";
import { catalogRequestErrorMessage } from "@/components/settings/system/catalog-request-error";
import { registerAppsCatalogRetry } from "@/components/settings/system/systemSettingsHelpers";
import type { SystemSettingsState } from "@/components/settings/system/useSystemSettingsState";
import {
  fetchAutomations,
  fetchNanobotFeatures,
} from "@/lib/api";
import type { McpPresetInfo, RestartState, SettingsPayload } from "@/lib/types";
import { AUTOMATIONS_POLL_MS, rememberAutomations, settingsRevisits } from "@/lib/settings-revisits";
import { useClient } from "@/providers/ClientProvider";

interface SystemSettingsEffectsOptions {
  latestSettings: RefObject<SettingsPayload>;
  applyRestartState: (payload: Partial<RestartState>) => void;
  state: SystemSettingsState;
  activeSection: SettingsSectionKey;
  getToken: () => string;
  pageVisible: boolean;
}

const MCP_RUNTIME_STATUS_REFRESH_MS = 1_000;
const mcpNeedsRefresh = (preset: McpPresetInfo) => preset.proxy_apply_status === "applying" || preset.runtime_status === "connecting";

export function useSystemSettingsEffects({
  state,
  activeSection,
  getToken,
  pageVisible,
  latestSettings,
  applyRestartState,
}: SystemSettingsEffectsOptions) {
  const { t } = useTranslation();
  const { client } = useClient();
  const {
    automationRevision,
    mcpOAuthAbortRef,
    mcpOAuthFlowRef,
    mcpOAuthPollTimerRef,
    mountedRef,
    setAutomations,
    setAutomationsError,
    setAutomationsLoading,
    toolsCatalog,
    toolsCatalogInvalidation,
    setCliAppsError,
    setCliAppsLoading,
    setMcpError,
    setMcpPresetsLoading,
    setNanobotFeatures,
    setNanobotFeaturesError,
    setNanobotFeaturesLoading,
  } = state;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      mcpOAuthFlowRef.current = null;
      if (mcpOAuthPollTimerRef.current !== null) {
        window.clearTimeout(mcpOAuthPollTimerRef.current);
        mcpOAuthPollTimerRef.current = null;
      }
      mcpOAuthAbortRef.current?.abort();
      mcpOAuthAbortRef.current = null;
    };
  }, [mcpOAuthAbortRef, mcpOAuthFlowRef, mcpOAuthPollTimerRef, mountedRef]);

  useEffect(() => {
    return registerAppsCatalogRetry(() => {
      setCliAppsError(null);
      setMcpError(null);
      toolsCatalog.invalidate();
    });
  }, [setCliAppsError, setMcpError, toolsCatalog]);

  useEffect(() => {
    setCliAppsError(null);
    setMcpError(null);
  }, [toolsCatalog]);

  const cliPending = Boolean(state.cliApps?.catalog_refresh_pending);
  const mcpConnecting = Boolean(state.mcpPresets?.presets.some(mcpNeedsRefresh));

  useEffect(() => {
    if (activeSection !== "apps") return;
    let cancelled = false;
    let retry: number | null = null;
    let retryCount = 0;
    const loadCliApps = (showLoading: boolean) => {
      if (showLoading) setCliAppsLoading(true);
      toolsCatalog.loadCliApps()
        .then(() => {
          if (cancelled) return;
          if (toolsCatalog.getSnapshot().cliApps?.catalog_refresh_pending && retryCount < CLI_APPS_REFRESH_MAX_RETRIES) {
            retryCount += 1;
            retry = window.setTimeout(() => {
              retry = null;
              loadCliApps(false);
            }, CLI_APPS_REFRESH_RETRY_MS);
          }
          setCliAppsError(null);
          setCliAppsLoading(false);
        })
        .catch((err) => {
          if (!cancelled) {
            setCliAppsError(catalogRequestErrorMessage(err, t));
            setCliAppsLoading(false);
          }
        });
    };
    const cached = toolsCatalog.getSnapshot().cliApps;
    setCliAppsLoading(!cached);
    if (!toolsCatalog.cliFresh()) loadCliApps(!cached);
    else if (cliPending) retry = window.setTimeout(() => loadCliApps(false), CLI_APPS_REFRESH_RETRY_MS);
    return () => {
      cancelled = true;
      if (retry !== null) window.clearTimeout(retry);
    };
  }, [activeSection, toolsCatalog, toolsCatalogInvalidation, cliPending, t]);

  useEffect(() => {
    if (
      !pageVisible
      || !["channels", "models", "browser", "image", "voice", "memory", "capabilities", "runtime"].includes(activeSection)
    ) {
      return;
    }
    let cancelled = false;
    let refreshing = false;
    let readError: string | null = null;
    const refresh = async (showLoading = false): Promise<void> => {
      if (refreshing) return;
      refreshing = true;
      const previous = latestSettings.current;
      if (showLoading) setNanobotFeaturesLoading(true);
      try {
        const payload = await fetchNanobotFeatures(getToken());
        if (!cancelled) {
          setNanobotFeatures(payload);
          if (latestSettings.current === previous) applyRestartState(payload);
          if (readError) {
            const recovered = readError;
            setNanobotFeaturesError((error) => error === recovered ? null : error);
            readError = null;
          }
        }
      } catch (err) {
        const message = (err as Error).message;
        if (!cancelled && message !== "HTTP 404") {
          readError = message;
          setNanobotFeaturesError(message);
        }
      } finally {
        refreshing = false;
        if (!cancelled && showLoading) setNanobotFeaturesLoading(false);
      }
    };
    void refresh(true);
    const interval = activeSection === "channels"
      ? window.setInterval(() => void refresh(false), 5000)
      : null;
    const refreshOnFocus = () => {
      if (activeSection === "channels" && document.visibilityState !== "hidden") {
        void refresh(false);
      }
    };
    window.addEventListener("focus", refreshOnFocus);
    document.addEventListener("visibilitychange", refreshOnFocus);
    return () => {
      cancelled = true;
      if (interval !== null) window.clearInterval(interval);
      window.removeEventListener("focus", refreshOnFocus);
      document.removeEventListener("visibilitychange", refreshOnFocus);
    };
  }, [activeSection, getToken, pageVisible, latestSettings, applyRestartState]);

  useEffect(() => {
    if (activeSection !== "apps" || !pageVisible) return;
    let cancelled = false;
    let retry: number | null = null;
    let readFailed = false;
    const loadMcpPresets = (showLoading: boolean) => {
      if (showLoading) setMcpPresetsLoading(true);
      toolsCatalog.loadMcpPresets()
        .then(() => {
          if (cancelled) return;
          readFailed = false;
          if (toolsCatalog.getSnapshot().mcpPresets?.presets.some(mcpNeedsRefresh)) {
            retry = window.setTimeout(() => {
              retry = null;
              loadMcpPresets(false);
            }, MCP_RUNTIME_STATUS_REFRESH_MS);
          }
        })
        .catch((err) => {
          if (cancelled) return;
          if (!readFailed) setMcpError(catalogRequestErrorMessage(err, t));
          readFailed = true;
          if (mcpConnecting) retry = window.setTimeout(() => loadMcpPresets(false), 5_000);
        })
        .finally(() => {
          if (!cancelled && showLoading) setMcpPresetsLoading(false);
        });
    };
    const cached = toolsCatalog.getSnapshot().mcpPresets;
    setMcpPresetsLoading(!cached);
    if (!toolsCatalog.mcpFresh()) loadMcpPresets(!cached);
    else if (mcpConnecting) retry = window.setTimeout(() => loadMcpPresets(false), MCP_RUNTIME_STATUS_REFRESH_MS);
    return () => {
      cancelled = true;
      if (retry !== null) window.clearTimeout(retry);
    };
  }, [activeSection, toolsCatalog, toolsCatalogInvalidation, pageVisible, mcpConnecting, t]);

  const refreshAutomations = useCallback(
    async (showLoading = false) => {
      if (!mountedRef.current) return;
      const revision = automationRevision.current;
      const visits = settingsRevisits(client);
      const previous = visits.automations;
      if (showLoading) setAutomationsLoading(true);
      try {
        const payload = await fetchAutomations(getToken());
        if (automationRevision.current !== revision || visits.automations !== previous) return;
        setAutomations(rememberAutomations(client, payload));
        setAutomationsError(null);
      } catch (err) {
        if (automationRevision.current === revision) setAutomationsError((err as Error).message);
      } finally {
        if (showLoading && automationRevision.current === revision) setAutomationsLoading(false);
      }
    },
    [automationRevision, client, getToken, mountedRef, setAutomations, setAutomationsError, setAutomationsLoading],
  );

  useEffect(() => {
    if (activeSection !== "automations" || !pageVisible) return;
    let refreshing = false;
    const refresh = (showLoading = false) => {
      if (refreshing) return;
      refreshing = true;
      void refreshAutomations(showLoading).finally(() => { refreshing = false; });
    };
    const last = settingsRevisits(client).automations;
    if (last) {
      setAutomations(last.data);
      setAutomationsLoading(false);
    }
    if (!last || last.expires <= Date.now()) refresh(!last);
    const interval = window.setInterval(refresh, AUTOMATIONS_POLL_MS);
    const refreshOnFocus = () => refresh();
    window.addEventListener("focus", refreshOnFocus);
    return () => {
      automationRevision.current++;
      window.clearInterval(interval);
      window.removeEventListener("focus", refreshOnFocus);
    };
  }, [activeSection, automationRevision, client, pageVisible, refreshAutomations, setAutomations, setAutomationsLoading]);

  return { refreshAutomations };
}
