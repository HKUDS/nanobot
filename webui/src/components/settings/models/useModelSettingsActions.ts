import { useCallback, useEffect, useRef } from "react";
import type { TFunction } from "i18next";
import type { ApplySettingsPayload } from "@/components/settings/contracts";
import { normalizeContextWindowTokens } from "@/components/settings/shared/ModelControls";
import { useToast } from "@/components/ui/toast";
import {
  ApiError, cancelProviderOAuth, completeProviderOAuth, createProviderSettings, deleteModelConfiguration, deleteProviderSettings,
  loginProviderOAuth, logoutProviderOAuth, migrateModelConfigurations, testProviderConnection,
  createModelConfiguration, updateModelCallOrder, updateModelConfiguration, updateProviderSettings,
} from "@/lib/api";
import type { NanobotClient } from "@/lib/nanobot-client";
import type { ProviderConnectionTestRequest, SettingsPayload } from "@/lib/types";
import type { RequestParameterDraft } from "./ProviderParameterFields";
import { agentDraftFromPayload, createPreset, namedPreset, presetChanges, providerDefaults, validBudgets } from "./presetForm";
import { localizedPresetNameError, validatePresetName } from "./presetValidation";
import {
  CUSTOM_PROVIDER_CREATION_KEY, providerFormFromRow, providerSupport, providerUpdate, testConnectionFields,
  type CustomProviderDraft, type ProviderForm, type ProviderRow,
} from "./providerForm";
import { emitProviderToast } from "./providerToast";
import type { ModelSettingsState, ProviderDraft } from "./useModelSettingsState";

interface ModelSettingsActionsOptions {
  state: ModelSettingsState;
  getSettings: () => SettingsPayload | null;
  client: NanobotClient;
  t: TFunction;
  applyPayload: ApplySettingsPayload;
  setError: (message: string | null) => void;
  onModelNameChange: (modelName: string | null) => void;
  onBackToChat?: () => void;
  remoteBrowserAccess: boolean;
  closeProviderOAuthFlow: (cancelPending?: boolean) => void;
  installCapabilities: (names: string[]) => Promise<boolean>;
  configuredModelProviderOptions: Array<{ name: string; label: string }>;
}

const sameOrder = (a: readonly string[], b: readonly string[]) =>
  a.length === b.length && a.every((name, i) => name === b[i]);

export function useModelSettingsActions(options: ModelSettingsActionsOptions) {
  const { state, client, getSettings, applyPayload, t, setError, onModelNameChange, onBackToChat } = options;
  const { form, modelPresetCreating: creating, modelPresetEditingName: editing, modelCallOrder, patchModel } = state;
  const showToast = useToast();
  const settings = getSettings();
  const providerActions = useProviderActions(options, settings);
  const busy = state.saving || state.modelCallOrderSaving || state.modelConfigurationSaving;
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => { mountedRef.current = false; };
  }, []);
  const latestOrderRef = useRef(modelCallOrder);
  const confirmedOrderRef = useRef(settings?.model_call_order ?? modelCallOrder);
  const orderInFlightRef = useRef(false);
  const orderQueuedRef = useRef<string[] | null>(null);
  if (!orderInFlightRef.current) {
    latestOrderRef.current = modelCallOrder;
    confirmedOrderRef.current = settings?.model_call_order ?? modelCallOrder;
  }
  const takeQueuedOrder = (): string[] | null => {
    const queued = orderQueuedRef.current;
    orderQueuedRef.current = null;
    return queued;
  };
  // Keep the same edit identity when a save renames the target. A queued edit must
  // follow that rename, but must never follow a selection change.
  const target = useRef({ name: editing, identity: 0 });
  if (target.current.name !== editing) target.current = { name: editing, identity: target.current.identity + 1 };
  const edit = target.current;

  function nameError(message: string) {
    patchModel({ modelPresetNameError: message });
    setError(null);
    return false;
  }
  function saveError(reason: unknown) {
    const message = reason instanceof Error ? reason.message : String(reason);
    if (reason instanceof ApiError && reason.status === 409) {
      if (message === "configuration already exists") return nameError(t("settings.models.presetNameDuplicate"));
      if (showToast && message === "convert the existing model configuration to presets first") {
        showToast({ tone: "error", message: t("settings.models.convertHelp") });
        return false;
      }
    }
    const validation = localizedPresetNameError(message, t);
    if (validation) return nameError(validation);
    setError(message);
    return false;
  }
  function acceptPreset(result: SettingsPayload, name: string, create = false) {
    const payload = { ...result, usage: result.usage ?? getSettings()?.usage ?? settings?.usage };
    applyPayload(payload, { preserveAgentForm: !create });
    if (create) {
      const created = payload.created_model_preset;
      if (created) patchModel({ form: agentDraftFromPayload(payload, created), modelPresetEditingName: created });
      const first = !settings?.model_presets.some((preset) => !preset.is_default);
      showToast?.({
        tone: "success",
        message: t("settings.models.presetCreated", { defaultValue: "Preset saved" }),
        detail: created || name,
        dedupeKey: "settings:models:preset-created",
        action: first && onBackToChat ? { label: t("settings.backToChat", "Back to chat"), run: onBackToChat } : undefined,
      });
    } else {
      patchModel((current) => current.form === form ? { form: agentDraftFromPayload(payload, name) } : {});
    }
    setError(null);
  }
  async function saveModelSettings() {
    if (!settings || state.modelCallOrderSaving || state.modelConfigurationSaving || !validBudgets(form)) return false;
    const current = getSettings();
    const selected = !creating && current ? namedPreset(current, edit.name) : undefined;
    if (!creating && !selected) return false;
    const name = form.modelPreset.trim();
    const invalid = validatePresetName(form.modelPreset, t);
    if (invalid) return nameError(invalid);
    if (creating && (!form.provider.trim() || !form.model.trim())) return false;
    const previousName = selected?.name ?? null;
    if (name !== previousName && current?.model_presets.some(row =>
      !row.is_default && row.name !== previousName && row.name.toLowerCase() === name.toLowerCase())) {
      return nameError(t("settings.models.presetNameDuplicate"));
    }
    const flag = creating ? "modelConfigurationSaving" : "saving";
    patchModel({
      modelPresetNameError: null,
      [flag]: true,
      presetPreview: {
        previousName,
        preset: {
          name, provider: form.provider, model: form.model,
          context_window_tokens: form.contextWindowTokens, max_tokens: form.maxTokens,
          temperature: form.temperature, reasoning_effort: form.reasoningEffort || null,
          is_default: false, active: false,
        },
      },
    });
    try {
      const result = selected
        ? await updateModelConfiguration(client, presetChanges(form, selected))
        : await createModelConfiguration(client, createPreset(form));
      if (selected) edit.name = name;
      acceptPreset(result, name, creating);
      if (selected && target.current === edit) patchModel({ modelPresetEditingName: name });
      onModelNameChange(result.agent.model || null);
      patchModel({ modelPresetNameError: null });
      return true;
    } catch (reason) {
      return saveError(reason);
    } finally {
      patchModel({ [flag]: false, presetPreview: null });
    }
  }
  async function saveModelRequestSettings(values: Partial<RequestParameterDraft>) {
    if (!settings) return;
    patchModel({ saving: true });
    try {
      acceptPreset(await updateModelConfiguration(client, { name: editing, ...values }), editing);
    } finally {
      patchModel({ saving: false });
    }
  }
  function beginModelPresetCreation() {
    if (!settings || busy) return;
    const { agent } = settings;
    const primary = namedPreset(settings, settings.model_call_order?.[0]);
    const preferred = primary?.provider === "auto"
      ? primary.resolved_provider ?? agent.resolved_provider : primary?.provider ?? agent.provider;
    const providers = options.configuredModelProviderOptions;
    const provider = providers.find((row) => row.name === preferred)?.name ?? providers[0]?.name ?? "";
    patchModel({
      modelPresetNameError: null,
      modelPresetCreating: true,
      form: {
        ...providerDefaults,
        provider,
        modelPreset: "",
        supportsImages: true,
        maxTokens: primary?.max_tokens ?? agent.max_tokens,
        contextWindowTokens: normalizeContextWindowTokens(primary?.context_window_tokens ?? agent.context_window_tokens),
        temperature: primary?.temperature ?? agent.temperature,
        reasoningEffort: primary?.reasoning_effort ?? agent.reasoning_effort ?? "",
      },
    });
  }
  function cancelModelPresetCreation() {
    if (!settings || state.modelConfigurationSaving) return;
    patchModel({ modelPresetCreating: false, modelPresetNameError: null, form: agentDraftFromPayload(settings, editing) });
  }
  function applyModelSetup(payload: SettingsPayload, migrated = false) {
    if (migrated) applyPayload(payload, { preserveAgentForm: false });
    else applyPayload(payload);
    onModelNameChange(payload.agent.model || null);
    setError(null);
  }
  async function flushModelCallOrder(initialOrder: string[]) {
    orderInFlightRef.current = true;
    let nextOrder: string[] | null = initialOrder;
    try {
      while (nextOrder && mountedRef.current) {
        const order = nextOrder;
        orderQueuedRef.current = null;
        try {
          const payload = await updateModelCallOrder(client, order);
          confirmedOrderRef.current = payload.model_call_order ?? order;
          const queued = takeQueuedOrder();
          if (queued && !sameOrder(queued, confirmedOrderRef.current)) {
            nextOrder = queued;
            continue;
          }
          nextOrder = null;
          if (mountedRef.current) {
            latestOrderRef.current = confirmedOrderRef.current;
            applyModelSetup(payload);
          }
        } catch (err) {
          const queued = takeQueuedOrder();
          if (queued && mountedRef.current && !sameOrder(queued, confirmedOrderRef.current)) {
            nextOrder = queued;
            continue;
          }
          nextOrder = null;
          if (mountedRef.current) {
            latestOrderRef.current = confirmedOrderRef.current;
            patchModel({ modelCallOrder: confirmedOrderRef.current });
            if (showToast && err instanceof ApiError && (err.status === 503 || err.status === 504)) {
              showToast({
                tone: "error",
                message: t("message.agentActivity.updateAgentSettingsFailed"),
                dedupeKey: "settings:models:call-order",
              });
            } else setError((err as Error).message);
          }
        }
      }
    } finally {
      orderInFlightRef.current = false;
      if (mountedRef.current) patchModel({ modelCallOrderSaving: false });
    }
  }
  async function changeModelCallOrder(order: string[]) {
    if (!settings || state.saving || state.modelConfigurationSaving || !order.length
      || sameOrder(order, latestOrderRef.current)) return;
    latestOrderRef.current = order;
    patchModel({ modelCallOrder: order, modelCallOrderSaving: true });
    if (orderInFlightRef.current) {
      orderQueuedRef.current = order;
      return;
    }
    await flushModelCallOrder(order);
  }
  async function handleMigrateModelConfigurations() {
    if (state.modelMigrationSaving) return;
    patchModel({ modelMigrationSaving: true });
    try {
      applyModelSetup(await migrateModelConfigurations(client), true);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      patchModel({ modelMigrationSaving: false });
    }
  }
  async function handleDeleteModelConfiguration() {
    const preset = state.modelPresetPendingDelete;
    if (!preset || busy) return false;
    patchModel({ saving: true, modelPresetDeleteError: null, presetPreview: { previousName: preset.name, preset: null } });
    try {
      applyPayload(await deleteModelConfiguration(client, preset.name), { preserveAgentForm: false });
      patchModel({ modelPresetPendingDelete: null });
      return true;
    } catch (err) {
      patchModel({ modelPresetDeleteError: err instanceof Error ? err.message : String(err) });
      return false;
    } finally {
      patchModel({ presetPreview: null, saving: false });
    }
  }
  return {
    ...providerActions,
    modelEditIdentity: String(edit.identity),
    beginModelPresetCreation, cancelModelPresetCreation, changeModelCallOrder,
    handleDeleteModelConfiguration, handleMigrateModelConfigurations, saveModelSettings, saveModelRequestSettings,
  };
}

function initialProviderDraft(row: ProviderRow): ProviderDraft {
  return { name: row.name, form: providerFormFromRow(row), editing: false, visible: false };
}

function useProviderActions(options: ModelSettingsActionsOptions, settings: SettingsPayload | null) {
  const { state, client, t, applyPayload, setError, installCapabilities, closeProviderOAuthFlow, remoteBrowserAccess } = options;
  const { providerDraft: draft, patchModel, providerOAuthFlowRef, providerSaving, providerOperation } = state;
  const showToast = useToast();
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  const find = useCallback((name: string) => settings?.providers.find((row) => row.name === name), [settings]);
  const resetProviderDraft = useCallback((name: string) => {
    const row = find(name);
    if (row) patchModel({ providerDraft: initialProviderDraft(row) });
  }, [find, patchModel]);
  function editProvider(name: string, change: (current: ProviderDraft) => Partial<ProviderDraft>) {
    const row = find(name);
    if (!row) return;
    patchModel(({ providerDraft }) => {
      const current = providerDraft?.name === name ? providerDraft : initialProviderDraft(row);
      return { providerDraft: { ...current, ...change(current) } };
    });
  }
  function report(message: string, key: string) {
    if (!emitProviderToast({ tone: "error", message, dedupeKey: `settings:provider:${key}` }, showToast)) setError(message);
  }
  async function persist(provider: string, request: () => Promise<SettingsPayload | null>, action: "save" | "create" | "delete") {
    if (providerSaving) return null;
    patchModel({ providerOperation: { provider, action } });
    try {
      const payload = await request();
      if (payload) {
        applyPayload(payload);
        if (action === "save") patchModel({ providerDraft: null });
        setError(null);
      }
      return payload;
    } catch (err) {
      report((err as Error).message, action === "create" ? action : `${action}:${provider}`);
      return null;
    } finally {
      patchModel({ providerOperation: null });
    }
  }
  async function onSaveProvider(name: string) {
    const row = find(name);
    if (!row || providerSaving) return false;
    const form = draft?.name === name ? draft.form : providerFormFromRow(row);
    if (row.auth_type !== "oauth" && !row.configured && (row.api_key_required ?? true) && !form.apiKey.trim()) {
      report(t("settings.byok.apiKeyRequired"), `save:${name}`);
      return false;
    }
    return !!await persist(name, async () => {
      const support = providerSupport(name);
      if (support && !await installCapabilities([support])) return null;
      return updateProviderSettings(client, providerUpdate(row, form));
    }, "save");
  }
  function onCreateCustomProvider(draft: CustomProviderDraft) {
    return persist(CUSTOM_PROVIDER_CREATION_KEY, () => createProviderSettings(client, {
      ...testConnectionFields(draft),
      name: draft.name.trim(),
      extraBody: draft.extraBody.trim(),
      thinkingStyle: draft.thinkingStyle.trim(),
    }), "create");
  }
  async function runProviderOAuth(provider: string, action: "login" | "logout") {
    if (providerSaving) return;
    let popup: Window | null = null;
    if (action === "login" && provider === "xai_grok" && !remoteBrowserAccess) {
      try {
        popup = window.open("about:blank", "_blank");
        if (popup) popup.opener = null;
      } catch {
        popup = null;
      }
    }
    patchModel({ providerOperation: { provider, action } });
    try {
      const payload = action === "login"
        ? await loginProviderOAuth(client, provider, provider === "openai_codex" && remoteBrowserAccess)
        : await logoutProviderOAuth(client, provider);
      if ("status" in payload) {
        if (payload.completion_input === "device_code" && !mounted.current) {
          await cancelProviderOAuth(client, payload.provider, payload.flow_id).catch(() => {});
          return;
        }
        try {
          if (popup && !popup.closed) popup.location.href = payload.authorization_url;
        } catch {
          // The dialog keeps the authorization link available when the popup was closed.
        }
        providerOAuthFlowRef.current = payload;
        patchModel({ providerOAuthFlow: payload, providerOAuthResponse: "", providerOAuthDialogError: null });
      } else {
        popup?.close();
        closeProviderOAuthFlow(false);
        applyPayload(payload);
      }
      setError(null);
    } catch (err) {
      popup?.close();
      report((err as Error).message, `oauth:${provider}`);
    } finally {
      patchModel({ providerOperation: null });
    }
  }
  async function completeProviderOAuthResponse() {
    const flow = providerOAuthFlowRef.current;
    const response = state.providerOAuthResponse.trim();
    if (!flow || !response || state.providerOAuthCompleting) return;
    patchModel({ providerOAuthCompleting: true, providerOAuthDialogError: null });
    try {
      const payload = await completeProviderOAuth(client, flow.provider, flow.flow_id, response);
      if (providerOAuthFlowRef.current?.flow_id !== flow.flow_id || "status" in payload) return;
      applyPayload(payload);
      setError(null);
      closeProviderOAuthFlow(false);
    } catch (err) {
      if (providerOAuthFlowRef.current?.flow_id === flow.flow_id) patchModel({ providerOAuthDialogError: (err as Error).message });
    } finally {
      patchModel({ providerOAuthCompleting: false });
    }
  }
  const providerEditor = {
    providerForms: draft ? { [draft.name]: draft.form } : {},
    visibleProviderKeys: draft ? { [draft.name]: draft.visible } : {},
    editingProviderKeys: draft ? { [draft.name]: draft.editing } : {},
    providerSaving, providerOperation, onSaveProvider, onCreateCustomProvider,
    onDeleteProvider: (name: string) => persist(name, () => deleteProviderSettings(client, name), "delete"),
    onResetProviderDraft: resetProviderDraft,
    onChangeProviderForm(name: string, values: Partial<ProviderForm>) {
      editProvider(name, ({ form }) => ({ form: { ...form, ...values } }));
    },
    onToggleProviderKeyEditing(name: string) {
      editProvider(name, ({ editing, form }) => editing
        ? { editing: false, visible: false, form: { ...form, apiKey: "" } }
        : { editing: true });
    },
    onToggleProviderKey(name: string) {
      editProvider(name, ({ visible }) => ({ visible: !visible }));
    },
    onTestProvider: (params: ProviderConnectionTestRequest) => testProviderConnection(client, params),
    onProviderOAuthLogin: (name: string) => runProviderOAuth(name, "login"),
    onProviderOAuthLogout: (name: string) => runProviderOAuth(name, "logout"),
  };
  return { providerEditor, resetProviderDraft, runProviderOAuth, completeProviderOAuthResponse };
}
