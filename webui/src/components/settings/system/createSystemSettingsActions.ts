import { channelApplyIssue } from "@/components/settings/channels/channelApplyIssue";
import type { TFunction } from "i18next";

import type { AutomationAction } from "@/components/settings/system/AutomationsSettings";
import { DEFAULT_CUSTOM_MCP_FORM } from "@/components/settings/system/AppsSettings";
import { catalogRequestErrorMessage } from "@/components/settings/system/catalog-request-error";
import { setNanobotFeatureErrorOwner } from "@/components/settings/system/systemSettingsHelpers";
import type { SystemSettingsState } from "@/components/settings/system/useSystemSettingsState";
import {
  authorizePluginWebuiViews,
  cancelMcpOAuth,
  changeAutomationChat,
  completeMcpOAuth,
  disableNanobotFeature,
  enableNanobotFeature,
  fetchMcpOAuthStatus,
  fetchMcpPresets,
  importMcpConfig,
  isRequestTimeout,
  runAutomationAction,
  runCliAppAction,
  runMcpPresetAction,
  saveCustomMcpServer,
  startMcpOAuth,
  updateAutomation,
  updateMcpServerTools,
} from "@/lib/api";
import { notifyCliAppsChanged } from "@/lib/cli-app-events";
import type { NanobotClient } from "@/lib/nanobot-client";
import type {
  AutomationUpdatePayload,
  AutomationChatUpdate,
  McpOAuthFlowPayload,
  McpPresetAction,
  McpPresetsPayload,
  NanobotFeatureInfo,
  NanobotFeaturesPayload,
  RestartState,
  SessionAutomationJob,
} from "@/lib/types";

function isExpectedMcpOAuthPendingReloadFailure(
  payload: McpPresetsPayload,
  expectedName?: string,
): boolean {
  if (
    !expectedName
    || payload.last_action?.ok === false
    || payload.hot_reload?.ok !== false
  ) return false;

  const normalizedName = expectedName.trim().toLowerCase();
  const failed = payload.hot_reload.failed ?? [];
  if (
    !normalizedName
    || failed.length !== 1
    || failed[0].trim().toLowerCase() !== normalizedName
  ) return false;

  return payload.presets.some((preset) => (
    preset.name.trim().toLowerCase() === normalizedName
    && preset.auth === "oauth"
    && preset.status === "authorization_required"
  ));
}

interface SystemSettingsActionsOptions {
  state: SystemSettingsState;
  featureCatalog: NanobotFeatureInfo[];
  client: NanobotClient;
  getToken: () => string;
  t: TFunction;
  applyRestartState: (payload: Partial<RestartState>) => void;
  refreshAutomations: (showLoading?: boolean) => Promise<void>;
}

export function createSystemSettingsActions({
  state,
  featureCatalog,
  client,
  getToken,
  t,
  applyRestartState,
  refreshAutomations,
}: SystemSettingsActionsOptions) {
  const {
    addCliAppsAction,
    addMcpPresetAction,
    customMcpForm,
    mcpConfigImport,
    mcpOAuthAbortRef,
    mcpOAuthCallbackUrl,
    mcpOAuthFlowRef,
    mcpOAuthNavigatedUrlRef,
    mcpOAuthPollTimerRef,
    mcpOAuthPopupRef,
    mountedRef,
    nanobotFeatureActionRef,
    removeCliAppsAction,
    removeMcpPresetAction,
    setAutomationAction,
    setAutomationDialogError,
    setAutomationPendingEdit,
    setAutomations,
    setAutomationsError,
    setCliApps,
    setCliAppsError,
    setCliAppsFocusName,
    setCliAppsMessage,
    setCustomMcpForm,
    setMcpConfigImport,
    setMcpError,
    setMcpFieldValues,
    setMcpMessage,
    setMcpOAuthCallbackError,
    setMcpOAuthCallbackUrl,
    setMcpOAuthCompleting,
    setMcpOAuthFlow,
    setMcpOAuthPopupBlocked,
    setMcpPresets,
    setNanobotFeatureAction,
    setNanobotFeatureConfirm,
    setNanobotFeatures,
    setNanobotFeaturesError,
  } = state;

  const beginNanobotFeatureAction = (key: string) => {
    if (nanobotFeatureActionRef.current) return false;
    nanobotFeatureActionRef.current = key;
    setNanobotFeatureAction(key);
    return true;
  };

  const endNanobotFeatureAction = (key: string) => {
    if (nanobotFeatureActionRef.current !== key) return;
    nanobotFeatureActionRef.current = null;
    setNanobotFeatureAction(null);
  };

  const applyFeatureAction = (payload: NanobotFeaturesPayload, owner: string | null = null) => {
    setNanobotFeatures(payload);
    applyRestartState(payload);
    const issue = channelApplyIssue(payload);
    setNanobotFeatureErrorOwner(issue ? owner : null);
    setNanobotFeaturesError(issue);
  };

  const installCapabilities = async (names: string[]): Promise<boolean> => {
    const missing = names.filter(
      (name) => !featureCatalog.find((feature) => feature.name === name)?.installed,
    );
    if (!missing.length) return true;
    const owner = names.length === 1 ? names[0] : names.join("+");
    const key = `enable:${names.join("+")}`;
    if (!beginNanobotFeatureAction(key)) return false;
    setNanobotFeatureErrorOwner(null);
    setNanobotFeaturesError(null);
    try {
      for (const name of missing) {
        const payload = await enableNanobotFeature(client, name);
        applyFeatureAction(payload, name);
        if (channelApplyIssue(payload)) return false;
      }
      return true;
    } catch (err) {
      setNanobotFeatureErrorOwner(owner);
      setNanobotFeaturesError((err as Error).message);
      return false;
    } finally {
      endNanobotFeatureAction(key);
    }
  };

  const handleCliAppAction = async (
    action: "install" | "update" | "uninstall" | "test",
    name: string,
  ) => {
    const key = `${action}:${name}`;
    if (!addCliAppsAction(key)) return;
    setCliAppsMessage(null);
    setCliAppsError(null);
    try {
      const payload = await runCliAppAction(client, action, name);
      setCliApps(payload);
      if (action !== "test") {
        notifyCliAppsChanged(payload);
        state.toolsCatalog.invalidateMcpPresets();
      }
      setCliAppsMessage(payload.last_action?.message ?? null);
      setCliAppsFocusName(action === "uninstall" ? null : name);
    } catch (err) {
      setCliAppsError(catalogRequestErrorMessage(err, t));
    } finally {
      removeCliAppsAction(key);
    }
  };

  const handleNanobotFeatureAction = async (
    action: "enable" | "disable",
    name: string,
    options: { confirmed?: boolean; installOnly?: boolean } = {},
  ) => {
    const feature = featureCatalog.find((item) => item.name === name);
    if (
      action === "enable"
      && !options.confirmed
      && feature
      && !feature.installed
      && feature.install_supported
    ) {
      setNanobotFeatureErrorOwner(null);
      setNanobotFeaturesError(null);
      setNanobotFeatureConfirm({ feature, installOnly: Boolean(options.installOnly) });
      return;
    }
    const key = `${action === "enable" && options.installOnly ? "install" : action}:${name}`;
    if (!beginNanobotFeatureAction(key)) return;
    setNanobotFeatureConfirm(null);
    setNanobotFeatureErrorOwner(null);
    setNanobotFeaturesError(null);
    try {
      const payload = action === "enable"
        ? await enableNanobotFeature(client, name, { installOnly: options.installOnly })
        : await disableNanobotFeature(client, name);
      applyFeatureAction(payload, name);
    } catch (err) {
      console.error("nanobot feature action failed", {
        action,
        name,
        installOnly: Boolean(options.installOnly),
        error: err,
      });
      setNanobotFeatureErrorOwner(name);
      setNanobotFeaturesError(err instanceof Error ? err.message : String(err));
    } finally {
      endNanobotFeatureAction(key);
    }
  };

  const handleAutomationAction = async (
    action: AutomationAction,
    job: SessionAutomationJob,
  ) => {
    const key = `${action}:${job.id}`;
    setAutomationAction(key);
    setAutomationsError(null);
    if (action !== "run") state.setAutomationPreview({ id: job.id, apply: current => action === "delete" ? null : { ...current, enabled: action === "enable" } });
    try {
      const payload = await runAutomationAction(client, action, job.id);
      state.automationRevision.current++;
      setAutomations(payload);
      if (action === "run") {
        window.setTimeout(() => void refreshAutomations(false), 1200);
        window.setTimeout(() => void refreshAutomations(false), 4000);
      }
    } catch (err) {
      if (action === "delete") throw err;
      setAutomationsError(err instanceof Error ? err.message : String(err));
    } finally {
      state.setAutomationPreview(null);
      setAutomationAction(null);
    }
  };

  const handleAutomationEdit = async (
    job: SessionAutomationJob,
    values: AutomationUpdatePayload,
  ) => {
    const key = `update:${job.id}`;
    setAutomationAction(key);
    setAutomationDialogError(null);
    state.setAutomationPreview({ id: job.id, apply: current => ({
      ...current, name: values.name ?? current.name, schedule: values.schedule ?? current.schedule,
      payload: { ...current.payload, message: values.message ?? current.payload.message },
    }) });
    try {
      const payload = await updateAutomation(client, job.id, values);
      state.automationRevision.current++;
      setAutomations(payload);
      setAutomationPendingEdit(null);
    } catch (err) {
      setAutomationDialogError(err instanceof Error ? err.message : String(err));
    } finally {
      state.setAutomationPreview(null);
      setAutomationAction(null);
    }
  };

  const handleAutomationChat = async (job: SessionAutomationJob, values: AutomationChatUpdate) => {
    // The dialog owns the draft and error. Publish only the server acknowledgement.
    const payload = await changeAutomationChat(client, job.id, values);
    state.automationRevision.current++;
    setAutomations(payload);
  };

  const retireMcpProxyDrafts = (names: string[]) => {
    setMcpFieldValues((prev) => {
      const next = { ...prev };
      for (const name of names) {
        const key = name.trim().toLowerCase();
        if (prev[key]?.use_proxy === undefined) continue;
        const fields = { ...prev[key] };
        delete fields.use_proxy;
        next[key] = fields;
      }
      return next;
    });
  };

  const closeMcpOAuthPopup = () => {
    const popup = mcpOAuthPopupRef.current;
    mcpOAuthPopupRef.current = null;
    mcpOAuthNavigatedUrlRef.current = null;
    if (!popup) return;
    try {
      if (!popup.closed) popup.close();
    } catch {
      // The authorization page may have navigated cross-origin before it closed itself.
    }
  };

  const openMcpOAuthPopup = (authorizationUrl?: string): Window | null => {
    let popup: Window | null = null;
    try {
      popup = window.open(
        authorizationUrl ?? "about:blank",
        "nanobot-mcp-oauth",
        "popup,width=560,height=720,resizable=yes,scrollbars=yes",
      );
      if (popup) {
        mcpOAuthPopupRef.current = popup;
        mcpOAuthNavigatedUrlRef.current = authorizationUrl ?? null;
        if (!authorizationUrl) {
          try {
            popup.document.title = t("settings.oauth.signingIn", { defaultValue: "Preparing sign-in…" });
            popup.document.body.textContent = t("settings.mcp.preparingSignIn", {
              defaultValue: "Preparing secure sign-in…",
            });
          } catch {
            // about:blank can become unavailable if the window is reused mid-navigation.
          }
        }
        try {
          popup.opener = null;
          popup.focus();
        } catch {
          // A cross-origin authorization page can restrict window access.
        }
      }
    } catch {
      // Browsers can reject popup creation before returning a window handle.
    }
    setMcpOAuthPopupBlocked(!popup);
    return popup;
  };

  const navigateMcpOAuthPopup = (flow: McpOAuthFlowPayload) => {
    const authorizationUrl = flow.authorization_url;
    if (!authorizationUrl) return;
    const popup = mcpOAuthPopupRef.current;
    // OAuth pages can use Cross-Origin-Opener-Policy, which severs the
    // WindowProxy and makes an open tab appear closed. Once navigation was
    // requested, do not mistake that browser isolation for a blocked popup.
    if (popup && mcpOAuthNavigatedUrlRef.current === authorizationUrl) return;
    try {
      if (popup && !popup.closed) {
        popup.location.replace(authorizationUrl);
        mcpOAuthNavigatedUrlRef.current = authorizationUrl;
        popup.focus();
        setMcpOAuthPopupBlocked(false);
        return;
      }
      if (popup) return;
    } catch {
      // Fall through to the explicit Continue in browser action.
    }
    setMcpOAuthPopupBlocked(true);
  };

  const clearMcpOAuthFlow = (actionKey?: string) => {
    const activeName = mcpOAuthFlowRef.current?.name;
    mcpOAuthFlowRef.current = null;
    if (mcpOAuthPollTimerRef.current !== null) {
      window.clearTimeout(mcpOAuthPollTimerRef.current);
      mcpOAuthPollTimerRef.current = null;
    }
    mcpOAuthAbortRef.current?.abort();
    mcpOAuthAbortRef.current = null;
    setMcpOAuthFlow(null);
    if (actionKey) removeMcpPresetAction(actionKey);
    else if (activeName) removeMcpPresetAction(`oauth:${activeName}`);
    setMcpOAuthCallbackUrl("");
    setMcpOAuthCompleting(false);
    setMcpOAuthCallbackError(null);
  };

  const finishMcpOAuthFlow = async (flow: McpOAuthFlowPayload) => {
    if (!mountedRef.current || mcpOAuthFlowRef.current?.flow_id !== flow.flow_id) return;
    closeMcpOAuthPopup();
    clearMcpOAuthFlow(`oauth:${flow.name}`);

    applyRestartState(flow);
    if (flow.status === "connected") {
      try {
        const payload = await fetchMcpPresets(getToken());
        if (!mountedRef.current) return;
        setMcpPresets(payload);
        setMcpFieldValues((prev) => {
          const normalized = flow.name.trim().toLowerCase();
          if (prev[flow.name] === undefined && prev[normalized] === undefined) return prev;
          return {
            ...prev,
            ...(prev[flow.name] !== undefined ? { [flow.name]: {} } : {}),
            ...(prev[normalized] !== undefined ? { [normalized]: {} } : {}),
          };
        });
        setMcpMessage(null);
        setMcpError(null);
      } catch (err) {
        if (mountedRef.current) setMcpError(catalogRequestErrorMessage(err, t));
      }
      return;
    }

    state.toolsCatalog.invalidate();
    if (flow.status === "authorized" && flow.hot_reload) {
      setMcpError(
        flow.hot_reload.message
        || t("settings.mcp.reloadFailed", {
          defaultValue: "Signed in, but nanobot could not connect the tools. Try restarting nanobot.",
        }),
      );
      return;
    }

    if (flow.status === "failed") {
      setMcpError(
        flow.error
        || t("settings.mcp.oauthFailed", {
          defaultValue: "Unable to connect. Try signing in again.",
        }),
      );
    }
  };

  const monitorMcpOAuthFlow = async (initial: McpOAuthFlowPayload) => {
    mcpOAuthAbortRef.current?.abort();
    const controller = new AbortController();
    mcpOAuthAbortRef.current = controller;
    let current = initial;
    while (
      mountedRef.current
      && !controller.signal.aborted
      && mcpOAuthFlowRef.current?.flow_id === current.flow_id
    ) {
      navigateMcpOAuthPopup(current);
      const terminal =
        current.status === "connected"
        || current.status === "failed"
        || current.status === "cancelled"
        || (current.status === "authorized" && Boolean(current.hot_reload));
      if (terminal) {
        await finishMcpOAuthFlow(current);
        return;
      }

      await new Promise<void>((resolve) => {
        const onAbort = () => {
          if (mcpOAuthPollTimerRef.current !== null) {
            window.clearTimeout(mcpOAuthPollTimerRef.current);
            mcpOAuthPollTimerRef.current = null;
          }
          resolve();
        };
        if (controller.signal.aborted) {
          resolve();
          return;
        }
        controller.signal.addEventListener("abort", onAbort, { once: true });
        mcpOAuthPollTimerRef.current = window.setTimeout(() => {
          mcpOAuthPollTimerRef.current = null;
          controller.signal.removeEventListener("abort", onAbort);
          resolve();
        }, 800);
      });
      if (
        !mountedRef.current
        || controller.signal.aborted
        || mcpOAuthFlowRef.current?.flow_id !== current.flow_id
      ) {
        return;
      }
      try {
        current = await fetchMcpOAuthStatus(getToken(), current.flow_id);
        if (
          !mountedRef.current
          || controller.signal.aborted
          || mcpOAuthFlowRef.current?.flow_id !== current.flow_id
        ) {
          return;
        }
        mcpOAuthFlowRef.current = current;
        setMcpOAuthFlow(current);
      } catch (err) {
        if (
          !mountedRef.current
          || controller.signal.aborted
          || mcpOAuthFlowRef.current?.flow_id !== current.flow_id
        ) {
          return;
        }
        closeMcpOAuthPopup();
        clearMcpOAuthFlow(`oauth:${current.name}`);
        setMcpError(catalogRequestErrorMessage(err, t));
        return;
      }
    }
  };

  const handleMcpOAuthConnect = async (
    name: string,
    reset = false,
    values: Record<string, string> = {},
  ) => {
    if (mcpOAuthFlowRef.current) return;
    const key = `oauth:${name}`;
    if (!addMcpPresetAction(key)) return;
    openMcpOAuthPopup();
    setMcpMessage(null);
    setMcpError(null);
    setMcpOAuthCallbackUrl("");
    setMcpOAuthCompleting(false);
    setMcpOAuthCallbackError(null);
    try {
      const flow = await startMcpOAuth(client, name, reset, values)
        .finally(() => state.toolsCatalog.invalidate());
      if (!mountedRef.current) {
        closeMcpOAuthPopup();
        removeMcpPresetAction(key);
        return;
      }
      mcpOAuthFlowRef.current = flow;
      setMcpOAuthFlow(flow);
      navigateMcpOAuthPopup(flow);
      void monitorMcpOAuthFlow(flow);
    } catch (err) {
      closeMcpOAuthPopup();
      clearMcpOAuthFlow(key);
      if (mountedRef.current) setMcpError(catalogRequestErrorMessage(err, t));
    }
  };

  const handleMcpOAuthCancel = async () => {
    const flow = mcpOAuthFlowRef.current;
    if (!flow) return;
    clearMcpOAuthFlow(`oauth:${flow.name}`);
    closeMcpOAuthPopup();
    try {
      await cancelMcpOAuth(client, flow.flow_id);
    } catch (err) {
      setMcpError(catalogRequestErrorMessage(err, t));
    }
  };

  const handleMcpOAuthOpen = () => {
    const authorizationUrl = mcpOAuthFlowRef.current?.authorization_url;
    if (!authorizationUrl) return;
    openMcpOAuthPopup(authorizationUrl);
  };

  const handleMcpOAuthComplete = async () => {
    const flow = mcpOAuthFlowRef.current;
    const callbackUrl = mcpOAuthCallbackUrl.trim();
    if (!flow || flow.completion_input !== "callback_url") return;
    if (!callbackUrl) {
      setMcpOAuthCallbackError(t("settings.oauth.pasteCallbackToContinue"));
      return;
    }
    setMcpOAuthCompleting(true);
    setMcpOAuthCallbackError(null);
    try {
      const next = await completeMcpOAuth(client, flow.flow_id, callbackUrl);
      if (mcpOAuthFlowRef.current?.flow_id !== flow.flow_id) return;
      mcpOAuthFlowRef.current = next;
      setMcpOAuthFlow(next);
    } catch (err) {
      if (mcpOAuthFlowRef.current?.flow_id !== flow.flow_id) return;
      setMcpOAuthCallbackError((err as Error).message);
    } finally {
      if (mcpOAuthFlowRef.current?.flow_id === flow.flow_id) {
        setMcpOAuthCompleting(false);
      }
    }
  };

  const beginMcpAction = (key: string) => {
    if (!addMcpPresetAction(key)) return false;
    setMcpMessage(null);
    setMcpError(null);
    return true;
  };

  const withMcpAction = async (key: string, action: () => Promise<boolean | void>): Promise<boolean> => {
    if (!beginMcpAction(key)) return false;
    try {
      return (await action()) !== false;
    } catch (err) {
      setMcpError(catalogRequestErrorMessage(err, t));
      return false;
    } finally {
      removeMcpPresetAction(key);
    }
  };

  const applyMcpActionResult = (
    payload: McpPresetsPayload,
    announceSuccess = false,
    expectedOAuthPendingName?: string,
  ): boolean => {
    setMcpPresets(payload);
    applyRestartState(payload);
    const expectedOAuthPending = isExpectedMcpOAuthPendingReloadFailure(
      payload,
      expectedOAuthPendingName,
    );
    const actionError = payload.last_action?.ok === false
      ? payload.last_action.error || payload.last_action.message
      : payload.hot_reload?.ok === false && !expectedOAuthPending
        ? payload.hot_reload.message
        : null;
    setMcpError(actionError || null);
    setMcpMessage(
      actionError || !announceSuccess
        ? null
        : payload.last_action?.message ?? null,
    );
    return !actionError;
  };

  const handleMcpPresetAction = async (
    action: McpPresetAction,
    name: string,
    values: Record<string, string> = {},
  ) => {
    const key = `${action}:${name}`;
    if (!beginMcpAction(key)) return;
    try {
      const payload = await runMcpPresetAction(client, action, name, values);
      applyMcpActionResult(payload, action === "test");
      if (action === "remove" && payload.last_action?.ok !== false) {
        retireMcpProxyDrafts([name]);
      }
      if ((action === "enable" || action === "reconnect") && payload.last_action?.ok !== false) {
        setMcpFieldValues((prev) => {
          if (!(name in prev)) return prev;
          const next = { ...prev };
          delete next[name];
          return next;
        });
      }
    } catch (err) {
      setMcpError(catalogRequestErrorMessage(err, t));
      if (action === "proxy" && isRequestTimeout(err)) {
        // Losing the reply does not mean the save failed. Read back; never replay it.
        state.toolsCatalog.invalidateMcpPresets();
      }
    } finally {
      if (action === "proxy") retireMcpProxyDrafts([name]);
      removeMcpPresetAction(key);
    }
  };

  const handleSaveCustomMcp = () => {
    const name = customMcpForm.name.trim();
    const expectsOAuthAuthorization = (
      customMcpForm.transport !== "stdio" && customMcpForm.auth === "oauth"
    );
    return withMcpAction(`custom:${name || "new"}`, async () => {
      const payload = await saveCustomMcpServer(client, {
        name,
        transport: customMcpForm.transport,
        auth: expectsOAuthAuthorization ? "oauth" : "",
        command: customMcpForm.command,
        args: customMcpForm.args,
        url: customMcpForm.url,
        env: customMcpForm.env,
        headers:
          customMcpForm.transport !== "stdio" && customMcpForm.auth === "headers"
            ? customMcpForm.headers
            : "",
        tool_timeout: customMcpForm.toolTimeout,
        ...(customMcpForm.transport !== "stdio" ? { use_proxy: String(customMcpForm.useProxy) } : {}),
      });
      applyMcpActionResult(payload, false, expectsOAuthAuthorization ? name : undefined);
      if (payload.last_action?.ok !== false) {
        retireMcpProxyDrafts([name]);
        setCustomMcpForm(prev => prev === customMcpForm ? { ...DEFAULT_CUSTOM_MCP_FORM, transport: prev.transport } : prev);
      }
    });
  };

  const handleImportMcpConfig = () => {
    return withMcpAction("import", async () => {
      const payload = await importMcpConfig(client, mcpConfigImport);
      applyMcpActionResult(payload);
      if (payload.last_action?.ok !== false) {
        // The accepted import has been validated by the server; its response has no name list.
        const config: { mcpServers?: object } = JSON.parse(mcpConfigImport);
        retireMcpProxyDrafts(Object.keys(config.mcpServers ?? config));
        setMcpConfigImport(prev => prev === mcpConfigImport ? "" : prev);
      }
    });
  };

  const handleMcpToolsChange = (name: string, enabledTools: string[]) => {
    return withMcpAction(`tools:${name}`, async () => {
      const payload = await updateMcpServerTools(client, name, enabledTools);
      return applyMcpActionResult(payload);
    });
  };

  const refreshMcpPresetsCatalog = async () => {
    state.toolsCatalog.invalidateMcpPresets();
    try {
      const refreshed = await fetchMcpPresets(getToken());
      if (mountedRef.current) setMcpPresets(refreshed);
    } catch {
      // Keep current snapshot on transient refresh errors.
    }
  };

  const handlePluginWebuiAuthorize = (
    pluginName: string,
    enabled: boolean,
    options: { fingerprint?: string; views?: string[]; displayName?: string } = {},
  ) => {
    const cleanName = pluginName.startsWith("plugin-")
      ? pluginName.slice("plugin-".length)
      : pluginName;
    return withMcpAction(`webui:${cleanName}`, async () => {
      await authorizePluginWebuiViews(client, {
        plugin: cleanName,
        enabled,
        fingerprint: options.fingerprint,
        views: options.views,
      });
      state.toolsCatalog.invalidateMcpPresets();
      const refreshed = await fetchMcpPresets(getToken());
      if (mountedRef.current) {
        setMcpPresets(refreshed);
        setMcpMessage(
          t(
            enabled ? "settings.apps.pagesGrantedToast" : "settings.apps.pagesRevokedToast",
            { name: options.displayName || cleanName },
          ),
        );
      }
      return true;
    });
  };

  return {
    applyFeatureAction,
    handleAutomationAction,
    handleAutomationEdit,
    handleAutomationChat,
    handleCliAppAction,
    handleImportMcpConfig,
    handleMcpOAuthCancel,
    handleMcpOAuthComplete,
    handleMcpOAuthConnect,
    handleMcpOAuthOpen,
    handleMcpPresetAction,
    handleMcpToolsChange,
    handleNanobotFeatureAction,
    handlePluginWebuiAuthorize,
    handleSaveCustomMcp,
    installCapabilities,
    refreshMcpPresetsCatalog,
  };
}
