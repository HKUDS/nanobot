import { useCallback, useEffect, type RefObject } from "react";
import { useTranslation } from "react-i18next";

import type { SettingsSectionKey } from "@/components/settings/contracts";
import { catalogRequestErrorMessage } from "@/components/settings/system/catalog-request-error";
import type { SystemSettingsState } from "@/components/settings/system/useSystemSettingsState";
import {
  fetchAutomations,
  fetchNanobotFeatures,
} from "@/lib/api";
import type { AppCard, RestartState, SettingsPayload } from "@/lib/types";

interface SystemSettingsEffectsOptions {
  latestSettings: RefObject<SettingsPayload>;
  applyRestartState: (payload: Partial<RestartState>) => void;
  state: SystemSettingsState;
  activeSection: SettingsSectionKey;
  getToken: () => string;
  pageVisible: boolean;
}

const MCP_RUNTIME_STATUS_REFRESH_MS = 1_000;
const mcpNeedsRefresh = (card: AppCard) => card.kind === "mcp" && (
  card.preset.proxy_apply_status === "applying" || card.preset.runtime_status === "connecting"
);

export function useSystemSettingsEffects({
  state,
  activeSection,
  getToken,
  pageVisible,
  latestSettings,
  applyRestartState,
}: SystemSettingsEffectsOptions) {
  const { t } = useTranslation();
  const {
    automationRevision,
    setAutomations,
    setAutomationsError,
    setAutomationsLoading,
    toolsCatalog,
    toolsCatalogInvalidation,
    setCliAppsError,
    setCatalogLoading,
    setMcpError,
    setNanobotFeatures,
    setNanobotFeaturesError,
    setNanobotFeaturesLoading,
  } = state;

  useEffect(() => {
    setCliAppsError(null);
    setMcpError(null);
  }, [toolsCatalog]);

  const mcpConnecting = Boolean(state.catalog?.items.some(mcpNeedsRefresh));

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
    const loadApps = (showLoading: boolean) => {
      toolsCatalog.loadApps()
        .then(() => {
          if (cancelled) return;
          readFailed = false;
          if (toolsCatalog.getSnapshot().catalog?.items.some(mcpNeedsRefresh)) {
            retry = window.setTimeout(() => {
              retry = null;
              loadApps(false);
            }, MCP_RUNTIME_STATUS_REFRESH_MS);
          }
        })
        .catch((err) => {
          if (cancelled) return;
          if (!readFailed) setMcpError(catalogRequestErrorMessage(err, t));
          readFailed = true;
          if (mcpConnecting) retry = window.setTimeout(() => loadApps(false), 5_000);
        })
        .finally(() => {
          if (!cancelled && showLoading) setCatalogLoading(false);
        });
    };
    const cached = toolsCatalog.getSnapshot().catalog;
    setCatalogLoading(!cached);
    if (!toolsCatalog.appsFresh()) loadApps(!cached);
    else if (mcpConnecting) retry = window.setTimeout(() => loadApps(false), MCP_RUNTIME_STATUS_REFRESH_MS);
    return () => {
      cancelled = true;
      if (retry !== null) window.clearTimeout(retry);
    };
  }, [activeSection, toolsCatalog, toolsCatalogInvalidation, pageVisible, mcpConnecting, t]);

  const refreshAutomations = useCallback(
    async (showLoading = false) => {
      if (showLoading) setAutomationsLoading(true);
      try {
        const revision = automationRevision.current;
        const payload = await fetchAutomations(getToken());
        if (automationRevision.current !== revision) return;
        setAutomations(payload);
        setAutomationsError(null);
      } catch (err) {
        setAutomationsError((err as Error).message);
      } finally {
        if (showLoading) setAutomationsLoading(false);
      }
    },
    [automationRevision, getToken],
  );

  useEffect(() => {
    if (activeSection !== "automations" || !pageVisible) return;
    let cancelled = false;
    let refreshing = false;
    const refresh = async (showLoading = false) => {
      if (cancelled || refreshing) return;
      refreshing = true;
      if (showLoading) setAutomationsLoading(true);
      try {
        const revision = automationRevision.current;
        const payload = await fetchAutomations(getToken());
        if (cancelled || automationRevision.current !== revision) return;
        setAutomations(payload);
        setAutomationsError(null);
      } catch (err) {
        if (!cancelled) setAutomationsError((err as Error).message);
      } finally {
        refreshing = false;
        if (!cancelled && showLoading) setAutomationsLoading(false);
      }
    };
    void refresh(true);
    const interval = window.setInterval(() => void refresh(false), 5000);
    const refreshOnFocus = () => void refresh(false);
    window.addEventListener("focus", refreshOnFocus);
    return () => {
      cancelled = true;
      window.clearInterval(interval);
      window.removeEventListener("focus", refreshOnFocus);
    };
  }, [activeSection, automationRevision, getToken, pageVisible]);

  return { refreshAutomations };
}
