import type { TFunction } from "i18next";
import { channelApplyIssue } from "../channels/channelApplyIssue";
import type { AutomationAction } from "./AutomationsSettings";
import { DEFAULT_CUSTOM_MCP_FORM } from "./AppsSettings";
import { catalogRequestErrorMessage } from "./catalog-request-error";
import { setNanobotFeatureErrorOwner } from "./systemSettingsHelpers";
import { emptyCallback, type SystemSettingsState } from "./useSystemSettingsState";
import {
  cancelMcpOAuth, changeAutomationChat, completeMcpOAuth, disableNanobotFeature, enableNanobotFeature,
  fetchMcpOAuthStatus, fetchMcpPresets, importMcpConfig, isRequestTimeout, runAutomationAction,
  runCliAppAction, runMcpPresetAction, saveCustomMcpServer, startMcpOAuth, updateAutomation, updateMcpServerTools,
} from "@/lib/api";
import { notifyCliAppsChanged } from "@/lib/cli-app-events";
import type { NanobotClient } from "@/lib/nanobot-client";
import type {
  AutomationUpdatePayload, AutomationChatUpdate, AutomationsPayload, McpOAuthFlowPayload, McpPresetAction,
  McpPresetsPayload, NanobotFeatureInfo, NanobotFeaturesPayload, RestartState, SessionAutomationJob,
} from "@/lib/types";

interface SystemSettingsActionsOptions {
  state: SystemSettingsState;
  featureCatalog: NanobotFeatureInfo[];
  client: NanobotClient;
  getToken: () => string;
  t: TFunction;
  applyRestartState: (payload: Partial<RestartState>) => void;
  refreshAutomations: (showLoading?: boolean) => Promise<void>;
}

const normalized = (name: string) => name.trim().toLowerCase();

function mcpActionError({ last_action, hot_reload, presets }: McpPresetsPayload, oauthName?: string) {
  if (last_action?.ok === false) return last_action.error || last_action.message;
  if (hot_reload?.ok !== false) return null;
  // A newly saved OAuth server cannot reload until the user finishes signing in.
  const name = oauthName && normalized(oauthName);
  const failed = hot_reload.failed ?? [];
  if (name && failed.length === 1 && normalized(failed[0]) === name && presets.some(preset =>
    normalized(preset.name) === name && preset.auth === "oauth" && preset.status === "authorization_required",
  )) return null;
  return hot_reload.message;
}

export function createSystemSettingsActions({
  state, featureCatalog, client, getToken, t, applyRestartState, refreshAutomations,
}: SystemSettingsActionsOptions) {
  const { visit, update, updateApps, toolsCatalog, features, cli, mcp, customMcpForm, mcpConfigImport } = state;

  function featureError(owner: string | null, message: string | null) {
    setNanobotFeatureErrorOwner(owner);
    update({ nanobotFeaturesError: message });
  }

  function applyFeatureAction(payload: NanobotFeaturesPayload, owner: string | null = null) {
    update({ nanobotFeatures: payload });
    applyRestartState(payload);
    const issue = channelApplyIssue(payload);
    featureError(issue ? owner : null, issue);
    return !issue;
  }

  async function installCapabilities(names: string[]) {
    const missing = names.filter(name => !featureCatalog.find(feature => feature.name === name)?.installed);
    if (!missing.length) return true;
    const owner = names.join("+");
    const key = `enable:${owner}`;
    if (!features.begin(key)) return false;
    featureError(null, null);
    try {
      for (const name of missing) {
        if (!applyFeatureAction(await enableNanobotFeature(client, name), name)) return false;
      }
      return true;
    } catch (err) {
      featureError(owner, (err as Error).message);
      return false;
    } finally {
      features.end(key);
    }
  }

  async function handleNanobotFeatureAction(
    action: "enable" | "disable", name: string, options: { confirmed?: boolean; installOnly?: boolean } = {},
  ) {
    const feature = featureCatalog.find(item => item.name === name);
    const installOnly = Boolean(options.installOnly);
    if (action === "enable" && !options.confirmed && feature && !feature.installed && feature.install_supported) {
      featureError(null, null);
      update({ nanobotFeatureConfirm: { feature, installOnly } });
      return;
    }
    const key = `${action === "enable" && installOnly ? "install" : action}:${name}`;
    if (!features.begin(key)) return;
    update({ nanobotFeatureConfirm: null });
    featureError(null, null);
    try {
      const payload = action === "enable"
        ? await enableNanobotFeature(client, name, { installOnly: options.installOnly })
        : await disableNanobotFeature(client, name);
      applyFeatureAction(payload, name);
    } catch (err) {
      console.error("nanobot feature action failed", { action, name, installOnly, error: err });
      featureError(name, err instanceof Error ? err.message : String(err));
    } finally {
      features.end(key);
    }
  }

  function confirmAutomations(automations: AutomationsPayload) {
    visit.automationRevision++;
    update({ automations });
  }

  async function mutateAutomation(
    job: SessionAutomationJob,
    action: AutomationAction | "update",
    submit: () => Promise<AutomationsPayload>,
    apply?: (job: SessionAutomationJob) => SessionAutomationJob | null,
  ) {
    const errorKey = action === "update" ? "automationDialogError" : "automationsError";
    update({ automationAction: `${action}:${job.id}`, [errorKey]: null, ...(apply && { preview: { id: job.id, apply } }) });
    try {
      confirmAutomations(await submit());
      if (action === "update") update({ automationPendingEdit: null });
      if (action === "run") {
        for (const delay of [1200, 4000]) window.setTimeout(() => void refreshAutomations(false), delay);
      }
    } catch (err) {
      if (action === "delete") throw err;
      update({ [errorKey]: err instanceof Error ? err.message : String(err) });
    } finally {
      update({ preview: null, automationAction: null });
    }
  }

  function handleAutomationAction(action: AutomationAction, job: SessionAutomationJob) {
    return mutateAutomation(job, action, () => runAutomationAction(client, action, job.id),
      action === "run" ? undefined : current => action === "delete" ? null : { ...current, enabled: action === "enable" });
  }

  function handleAutomationEdit(job: SessionAutomationJob, values: AutomationUpdatePayload) {
    return mutateAutomation(job, "update", () => updateAutomation(client, job.id, values), current => ({
      ...current, name: values.name ?? current.name, schedule: values.schedule ?? current.schedule,
      payload: { ...current.payload, message: values.message ?? current.payload.message },
    }));
  }

  async function handleAutomationChat(job: SessionAutomationJob, values: AutomationChatUpdate) {
    confirmAutomations(await changeAutomationChat(client, job.id, values));
  }

  async function handleCliAppAction(action: "install" | "update" | "uninstall" | "test", name: string) {
    const key = `${action}:${name}`;
    if (!cli.begin(key)) return;
    updateApps({ cliMessage: null, cliError: null });
    try {
      const payload = await runCliAppAction(client, action, name);
      toolsCatalog.setCliApps(payload);
      if (action !== "test") {
        notifyCliAppsChanged(payload);
        toolsCatalog.invalidateMcpPresets();
      }
      updateApps({ cliMessage: payload.last_action?.message ?? null, cliFocusName: action === "uninstall" ? null : name });
    } catch (err) {
      updateApps({ cliError: catalogRequestErrorMessage(err, t) });
    } finally {
      cli.end(key);
    }
  }

  function retireMcpProxyDrafts(names: string[]) {
    state.setMcpFieldValues(prev => {
      const next = { ...prev };
      for (const key of names.map(normalized)) {
        if (prev[key]?.use_proxy === undefined) continue;
        next[key] = { ...prev[key] };
        delete next[key].use_proxy;
      }
      return next;
    });
  }

  function reportMcpError(err: unknown) {
    updateApps({ mcpError: catalogRequestErrorMessage(err, t) });
  }

  async function withMcpAction(
    action: McpPresetAction | "import" | "custom" | "tools",
    name: string,
    submit: () => Promise<McpPresetsPayload>,
    onApplied?: () => void,
    oauthName?: string,
  ) {
    const key = action === "import" ? action : `${action}:${name}`;
    if (!mcp.begin(key)) return false;
    updateApps({ mcpMessage: null, mcpError: null });
    try {
      const payload = await submit();
      toolsCatalog.setMcpPresets(payload);
      applyRestartState(payload);
      const error = mcpActionError(payload, oauthName);
      updateApps({
        mcpError: error || null,
        mcpMessage: !error && action === "test" ? payload.last_action?.message ?? null : null,
      });
      if (payload.last_action?.ok !== false) onApplied?.();
      return !error;
    } catch (err) {
      reportMcpError(err);
      if (action === "proxy" && isRequestTimeout(err)) toolsCatalog.invalidateMcpPresets();
      return false;
    } finally {
      if (action === "proxy") retireMcpProxyDrafts([name]);
      mcp.end(key);
    }
  }

  async function handleMcpPresetAction(action: McpPresetAction, name: string, values: Record<string, string> = {}) {
    await withMcpAction(action, name, () => runMcpPresetAction(client, action, name, values), () => {
      if (action === "remove") retireMcpProxyDrafts([name]);
      if (action === "enable" || action === "reconnect") {
        state.setMcpFieldValues(prev => {
          if (!(name in prev)) return prev;
          const next = { ...prev };
          delete next[name];
          return next;
        });
      }
    });
  }

  function handleSaveCustomMcp() {
    const { transport, auth, headers, toolTimeout, useProxy, command, args, url, env } = customMcpForm;
    const name = customMcpForm.name.trim();
    const remote = transport !== "stdio";
    const oauth = remote && auth === "oauth";
    return withMcpAction("custom", name || "new", () => saveCustomMcpServer(client, {
      command, args, url, env, name, transport,
      auth: oauth ? "oauth" : "", tool_timeout: toolTimeout,
      headers: remote && auth === "headers" ? headers : "",
      ...(remote ? { use_proxy: String(useProxy) } : {}),
    }), () => {
      retireMcpProxyDrafts([name]);
      state.setCustomMcpForm(prev => prev === customMcpForm ? { ...DEFAULT_CUSTOM_MCP_FORM, transport } : prev);
    }, oauth ? name : undefined);
  }

  function handleImportMcpConfig() {
    return withMcpAction("import", "", () => importMcpConfig(client, mcpConfigImport), () => {
      const config: { mcpServers?: object } = JSON.parse(mcpConfigImport);
      retireMcpProxyDrafts(Object.keys(config.mcpServers ?? config));
      state.setMcpConfigImport(prev => prev === mcpConfigImport ? "" : prev);
    });
  }

  function handleMcpToolsChange(name: string, enabledTools: string[]) {
    return withMcpAction("tools", name, () => updateMcpServerTools(client, name, enabledTools));
  }

  function openPopup(url?: string) {
    let popup: Window | null = null;
    try {
      popup = window.open(url ?? "about:blank", "nanobot-mcp-oauth", "popup,width=560,height=720,resizable=yes,scrollbars=yes");
      if (popup) {
        visit.popup = popup;
        visit.navigatedUrl = url;
        if (!url) {
          try {
            popup.document.title = t("settings.oauth.signingIn", { defaultValue: "Preparing sign-in…" });
            popup.document.body.textContent = t("settings.mcp.preparingSignIn", { defaultValue: "Preparing secure sign-in…" });
          } catch {
            // A reused popup may have already navigated away from about:blank.
          }
        }
        popup.opener = null;
        popup.focus();
      }
    } catch {
      // Popup creation or access to a cross-origin window can be restricted.
    }
    updateApps({ mcpOAuthPopupBlocked: !popup });
  }

  function navigatePopup(url?: string | null) {
    const { popup, navigatedUrl } = visit;
    // COOP can make a navigated popup appear closed. Never open a second tab automatically.
    if (!url || (popup && navigatedUrl === url)) return;
    try {
      if (popup) {
        if (popup.closed) return;
        popup.location.replace(url);
        visit.navigatedUrl = url;
        popup.focus();
        updateApps({ mcpOAuthPopupBlocked: false });
        return;
      }
    } catch {
      // Fall through to the explicit Continue in browser action.
    }
    updateApps({ mcpOAuthPopupBlocked: true });
  }

  function closeOAuth(name: string) {
    const { popup } = visit;
    visit.popup = null;
    visit.navigatedUrl = undefined;
    visit.flow = null;
    window.clearTimeout(visit.poll);
    mcp.end(`oauth:${name}`);
    updateApps({ ...emptyCallback, mcpOAuthFlow: null });
    try {
      if (popup && !popup.closed) popup.close();
    } catch {
      // The authorization page may have navigated cross-origin.
    }
  }

  async function finishOAuth(flow: McpOAuthFlowPayload) {
    closeOAuth(flow.name);
    applyRestartState(flow);
    if (flow.status === "connected") {
      try {
        const payload = await fetchMcpPresets(getToken());
        if (!visit.mounted) return;
        toolsCatalog.setMcpPresets(payload);
        state.setMcpFieldValues(prev => {
          const next = { ...prev };
          for (const key of [flow.name, normalized(flow.name)]) if (prev[key] !== undefined) next[key] = {};
          return next;
        });
        updateApps({ mcpMessage: null, mcpError: null });
      } catch (err) {
        if (visit.mounted) reportMcpError(err);
      }
      return;
    }
    toolsCatalog.invalidate();
    if (flow.status === "authorized" && flow.hot_reload) {
      updateApps({ mcpError: flow.hot_reload.message || t("settings.mcp.reloadFailed", {
        defaultValue: "Signed in, but nanobot could not connect the tools. Try restarting nanobot.",
      }) });
    } else if (flow.status === "failed") {
      updateApps({ mcpError: flow.error || t("settings.mcp.oauthFailed", {
        defaultValue: "Unable to connect. Try signing in again.",
      }) });
    }
  }

  const active = (flow: McpOAuthFlowPayload) => visit.mounted && visit.flow?.flow_id === flow.flow_id;

  function publishFlow(flow: McpOAuthFlowPayload) {
    visit.flow = flow;
    updateApps({ mcpOAuthFlow: flow });
  }

  function monitorOAuth(flow: McpOAuthFlowPayload) {
    publishFlow(flow);
    navigatePopup(flow.authorization_url);
    if (["connected", "failed", "cancelled"].includes(flow.status) || (flow.status === "authorized" && flow.hot_reload)) {
      void finishOAuth(flow);
      return;
    }
    visit.poll = window.setTimeout(async () => {
      if (!active(flow)) return;
      try {
        const next = await fetchMcpOAuthStatus(getToken(), flow.flow_id);
        if (next.flow_id === flow.flow_id && active(flow)) monitorOAuth(next);
      } catch (err) {
        if (!active(flow)) return;
        closeOAuth(flow.name);
        reportMcpError(err);
      }
    }, 800);
  }

  async function handleMcpOAuthConnect(name: string, reset = false, values: Record<string, string> = {}) {
    if (visit.flow || !mcp.begin(`oauth:${name}`)) return;
    openPopup();
    updateApps({ mcpMessage: null, mcpError: null, ...emptyCallback });
    try {
      const flow = await startMcpOAuth(client, name, reset, values).finally(toolsCatalog.invalidate);
      if (visit.mounted) monitorOAuth(flow);
      else closeOAuth(name);
    } catch (err) {
      closeOAuth(name);
      if (visit.mounted) reportMcpError(err);
    }
  }

  async function handleMcpOAuthCancel() {
    const { flow } = visit;
    if (!flow) return;
    closeOAuth(flow.name);
    try {
      await cancelMcpOAuth(client, flow.flow_id);
    } catch (err) {
      reportMcpError(err);
    }
  }

  function handleMcpOAuthOpen() {
    const url = visit.flow?.authorization_url;
    if (url) openPopup(url);
  }

  async function handleMcpOAuthComplete() {
    const { flow } = visit;
    if (flow?.completion_input !== "callback_url") return;
    const callbackUrl = state.mcpOAuthCallbackUrl.trim();
    if (!callbackUrl) {
      updateApps({ mcpOAuthCallbackError: t("settings.oauth.pasteCallbackToContinue") });
      return;
    }
    updateApps({ mcpOAuthCompleting: true, mcpOAuthCallbackError: null });
    try {
      const next = await completeMcpOAuth(client, flow.flow_id, callbackUrl);
      if (active(flow)) publishFlow(next);
    } catch (err) {
      if (active(flow)) updateApps({ mcpOAuthCallbackError: (err as Error).message });
    } finally {
      if (active(flow)) updateApps({ mcpOAuthCompleting: false });
    }
  }

  return {
    applyFeatureAction, handleNanobotFeatureAction, installCapabilities,
    handleAutomationAction, handleAutomationChat, handleAutomationEdit,
    handleCliAppAction, handleImportMcpConfig, handleSaveCustomMcp, handleMcpPresetAction, handleMcpToolsChange,
    handleMcpOAuthCancel, handleMcpOAuthComplete, handleMcpOAuthConnect, handleMcpOAuthOpen,
  };
}
