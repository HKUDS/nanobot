import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";

import { createSettingsModel, initialSettingsState } from "@/application/settings/settings-model";
import { imageGenerationFormFromPayload, imageGenerationNumbersValid } from "@/components/settings/capabilities/ImageGenerationSettings";
import { networkSafetyFormFromPayload } from "@/components/settings/capabilities/SecuritySettings";
import { transcriptionFormFromPayload, transcriptionNumbersValid } from "@/components/settings/capabilities/TranscriptionSettings";
import { useCapabilitySettingsActions } from "@/components/settings/capabilities/useCapabilitySettingsActions";
import { useCapabilitySettingsState } from "@/components/settings/capabilities/useCapabilitySettingsState";
import { webSearchDraftState, webSearchFormFromPayload, webSearchNumbersValid } from "@/components/settings/capabilities/WebSettings";
import {
  isCapabilitySection,
  type SettingsSectionKey,
} from "@/components/settings/contracts";
import { agentDraftFromPayload } from "@/components/settings/models/ModelsSettings";
import { modelAPISelection } from "@/components/settings/models/modelAPI";
import { providerJsonValue } from "@/components/settings/models/providerForm";
import { useModelSettingsActions } from "@/components/settings/models/useModelSettingsActions";
import {
  useProviderFormsSync,
  useProviderOAuthPolling,
} from "@/components/settings/models/useModelSettingsEffects";
import { useModelSettingsState } from "@/components/settings/models/useModelSettingsState";
import { normalizeContextWindowTokens } from "@/components/settings/shared/ModelControls";
import { RUNTIME_CONFIG_GROUPS } from "@/components/settings/system/runtime-config-fields";
import { useRuntimeConfigSettings } from "@/components/settings/system/RuntimeConfigSettings";
import { createSystemSettingsActions } from "@/components/settings/system/createSystemSettingsActions";
import { useSystemSettingsEffects } from "@/components/settings/system/useSystemSettingsEffects";
import { useSystemSettingsState } from "@/components/settings/system/useSystemSettingsState";
import { getToolsCatalog } from "@/lib/tools-catalog-cache";
import { usePageVisibility } from "@/hooks/usePageVisibility";
import { useEditCompletion } from "@/components/settings/shared/useEditCompletion";
import { cancelProviderOAuth, fetchSettings } from "@/lib/api";
import {
  LOCAL_PREFS_CHANGED_EVENT,
  readLocalPreferences,
  writeLocalPreferences,
  type LocalPreferences,
} from "@/lib/local-preferences";
import { isLoopbackHost } from "@/lib/network";
import type { SettingsPayload } from "@/lib/types";
import { useClient } from "@/providers/ClientProvider";

interface SettingsControllerOptions {
  initialSection: SettingsSectionKey;
  initialSettings: SettingsPayload | null;
  onModelNameChange: (modelName: string | null) => void;
  onBackToChat?: () => void;
  onSettingsChange?: (payload: SettingsPayload) => void;
  onSectionChange?: (section: SettingsSectionKey) => void;
  onRestart?: () => void;
  onNativeEngineRestart?: () => Promise<string>;
}

function useCapabilityDirty<T extends object>(settings: SettingsPayload | null, draft: T, fromPayload: (payload: SettingsPayload) => T) {
  const saved = useMemo(() => settings && fromPayload(settings), [settings, fromPayload]);
  return useMemo(() => {
    if (!saved) return false;
    for (const key in saved) if (saved[key] !== draft[key]) return true;
    return false;
  }, [saved, draft]);
}

export function useSettingsController({
  initialSection,
  initialSettings,
  onModelNameChange,
  onBackToChat,
  onSettingsChange,
  onSectionChange,
  onRestart,
  onNativeEngineRestart,
}: SettingsControllerOptions) {
  const { t } = useTranslation();
  const { client, getToken, token } = useClient();
  const pageVisible = usePageVisibility();
  const remoteBrowserAccess =
    typeof window !== "undefined" && !isLoopbackHost(window.location.hostname);
  const [{ settings, loading, loadError, hostEngineApplying }, publish] = useState(() => initialSettingsState(initialSettings));
  const [error, setError] = useState<string | null>(null);
  const [activeSection, setActiveSection] = useState<SettingsSectionKey>(initialSection);
  const [localPrefs, setLocalPrefs] = useState<LocalPreferences>(() => readLocalPreferences());
  const modelState = useModelSettingsState(initialSettings);
  const {
    form, modelPresetEditingName, providerOAuthFlowRef, setForm,
    setModelCallOrder, setModelPresetCreating, setModelPresetEditingName,
    setProviderOAuthCompleting, setProviderOAuthDialogError,
    setProviderOAuthFlow, setProviderOAuthResponse,
  } = modelState;
  const capabilityState = useCapabilitySettingsState(initialSettings);
  const {
    imageGenerationForm, networkSafetyForm, setCapabilityErrors,
    setImageGenerationForm, setNetworkSafetyForm, setTranscriptionForm, setWebSearchForm,
    setWebSearchKeyEditing, setWebSearchKeyVisible,
    transcriptionForm, webSearchForm, webSearchKeyEditing,
  } = capabilityState;
  const drafts = { agent: form, capabilities: [imageGenerationForm, networkSafetyForm, transcriptionForm, webSearchForm] };
  const latest = useRef({ drafts, onSettingsChange });
  latest.current = { drafts, onSettingsChange };
  const systemState = useSystemSettingsState(getToolsCatalog(client, token), client);
  const featureCatalog = systemState.nanobotFeatures?.features ?? [];

  useEffect(() => {
    setActiveSection(initialSection);
  }, [initialSection]);

  const clearError = useCallback(() => setError(null), []);

  const selectSection = useCallback(
    (section: SettingsSectionKey) => {
      setActiveSection(section);
      setError(null);
      setCapabilityErrors({});
      onSectionChange?.(section);
    },
    [onSectionChange, setCapabilityErrors],
  );

  const model = useMemo(() => createSettingsModel(initialSettings, {
    read: (token = getToken()) => fetchSettings(token, "", client),
    drafts: () => latest.current.drafts,
    publish,
    setError,
    onSettings(payload, reset) {
      if (reset?.agent) {
        const nextForm = agentDraftFromPayload(payload);
        setForm(nextForm);
        setModelPresetEditingName(nextForm.modelPreset);
        setModelPresetCreating(false);
      }
      if (reset) setModelCallOrder(payload.model_call_order ?? []);
      if (reset?.capabilities) {
        setWebSearchForm((prev) => webSearchFormFromPayload(payload, prev));
        setImageGenerationForm(imageGenerationFormFromPayload(payload));
        setTranscriptionForm(transcriptionFormFromPayload(payload));
        setNetworkSafetyForm(networkSafetyFormFromPayload(payload));
      }
      latest.current.onSettingsChange?.(payload);
    },
  }), [client, getToken]);
  const { applyMutation: applyPayload, applyRestartState } = model;
  const retryLoadSettings = useCallback(() => { void model.load(); }, [model]);

  const runtimeConfigState = useRuntimeConfigSettings(settings, client, applyPayload);

  const closeProviderOAuthFlow = useCallback((cancelPending = true) => {
    const flow = providerOAuthFlowRef.current;
    providerOAuthFlowRef.current = null;
    if (cancelPending && flow?.completion_input === "device_code") {
      void cancelProviderOAuth(client, flow.provider, flow.flow_id).catch(() => {});
    }
    setProviderOAuthFlow(null);
    setProviderOAuthResponse("");
    setProviderOAuthCompleting(false);
    setProviderOAuthDialogError(null);
  }, [client]);
  useProviderOAuthPolling({
    state: modelState,
    client,
    applyPayload,
    setError,
    closeProviderOAuthFlow,
  });

  useEffect(() => model.receiveShellSnapshot(initialSettings), [model, initialSettings]);
  useEffect(() => {
    void model.load();
    return model.cancelLoad;
  }, [model]);

  const { refreshAutomations } = useSystemSettingsEffects({
    state: systemState,
    activeSection,
    getToken,
    pageVisible,
    captureCatalogRestart: model.captureCatalogRestart,
  });

  useEffect(() => {
    const synchronize = (event: Event) => setLocalPrefs((event as CustomEvent<LocalPreferences>).detail);
    const reload = () => setLocalPrefs(readLocalPreferences());
    window.addEventListener(LOCAL_PREFS_CHANGED_EVENT, synchronize);
    window.addEventListener("storage", reload);
    window.addEventListener("focus", reload);
    return () => {
      window.removeEventListener(LOCAL_PREFS_CHANGED_EVENT, synchronize);
      window.removeEventListener("storage", reload);
      window.removeEventListener("focus", reload);
    };
  }, []);
  useEffect(() => {
    writeLocalPreferences(localPrefs);
  }, [localPrefs]);
  useProviderFormsSync(modelState, settings);

  const modelDirty = useMemo(() => {
    if (!settings) return false;
    const selectedPreset = settings.model_presets.find(
      (preset) => !preset.is_default && preset.name === modelPresetEditingName,
    );
    if (!selectedPreset) return false;
    return (
      form.modelPreset !== selectedPreset.name ||
      form.model !== selectedPreset.model ||
      form.provider !== selectedPreset.provider ||
      form.maxTokens !== selectedPreset.max_tokens ||
      form.contextWindowTokens !== normalizeContextWindowTokens(selectedPreset.context_window_tokens) ||
      form.temperature !== selectedPreset.temperature ||
      form.reasoningEffort !== (selectedPreset.reasoning_effort ?? "") ||
      form.codexFastMode !== (selectedPreset.codex_fast_mode ?? null) ||
      form.supportsImages !== (selectedPreset.supports_images ?? true) ||
      modelAPISelection(form.api) !== modelAPISelection(selectedPreset.api) ||
      form.extraHeaders !== providerJsonValue(selectedPreset.extra_headers) ||
      form.extraQuery !== providerJsonValue(selectedPreset.extra_query) ||
      form.extraBody !== providerJsonValue(selectedPreset.extra_body)
    );
  }, [form, modelPresetEditingName, settings]);

  const imageGenerationDirty = useCapabilityDirty(settings, imageGenerationForm, imageGenerationFormFromPayload);
  const transcriptionDirty = useCapabilityDirty(settings, transcriptionForm, transcriptionFormFromPayload);
  const networkSafetyDirty = useCapabilityDirty(settings, networkSafetyForm, networkSafetyFormFromPayload);

  const configuredModelProviderOptions = useMemo(
    () =>
      settings?.providers
        .filter((provider) => provider.configured && provider.model_selectable !== false)
        .map((provider) => ({ name: provider.name, label: provider.label })) ?? [],
    [settings],
  );

  const restartViaSettingsSurface = useCallback(
    () => model.restart(onRestart, onNativeEngineRestart), [model, onRestart, onNativeEngineRestart],
  );

  const systemActions = createSystemSettingsActions({
    state: systemState,
    featureCatalog,
    client,
    getToken,
    t,
    applyRestartState,
    refreshAutomations,
  });
  const { installCapabilities } = systemActions;
  const modelActions = useModelSettingsActions({
    state: modelState,
    getSettings: model.getSettings,
    client,
    t,
    applyPayload,
    setError,
    onModelNameChange,
    onBackToChat,
    remoteBrowserAccess,
    closeProviderOAuthFlow,
    installCapabilities,
    configuredModelProviderOptions,
  });
  const capabilityActions = useCapabilitySettingsActions({
    state: capabilityState,
    settings,
    client,
    t,
    applyPayload,
    installCapabilities,
  });
  const modelEdits = useEditCompletion(form, modelDirty, modelActions.saveModelSettings,
    !modelState.modelPresetCreating && !!form.model.trim(), modelActions.modelEditIdentity);
  const safetyEdits = useEditCompletion(networkSafetyForm, networkSafetyDirty, capabilityActions.saveNetworkSafetySettings);
  const imageEdits = useEditCompletion(imageGenerationForm, imageGenerationDirty, capabilityActions.saveImageGenerationSettings,
    (!imageGenerationForm.enabled || Boolean(settings?.image_generation.providers.find(
      (provider) => provider.name === imageGenerationForm.provider,
    )?.configured)) && imageGenerationNumbersValid(imageGenerationForm));
  const transcriptionEdits = useEditCompletion(transcriptionForm, transcriptionDirty, capabilityActions.saveTranscriptionSettings,
    transcriptionNumbersValid(transcriptionForm));
  const webDraft = settings ? webSearchDraftState(settings, webSearchForm, webSearchKeyEditing) : null;
  const webEdits = useEditCompletion([webSearchForm, webSearchKeyEditing], webDraft?.dirty ?? false, capabilityActions.saveWebSearch,
    !webDraft?.missingCredential && (!settings || webSearchNumbersValid(settings, webSearchForm)) &&
    (webSearchForm.provider !== "olostep" ||
      featureCatalog.some((feature) => feature.name === "olostep" && feature.installed)));

  const { setModelPresetNameError } = modelState;
  const discardAutoDrafts = useCallback((section?: SettingsSectionKey) => {
    const current = model.getSettings();
    const normalized = section && isCapabilitySection(section) ? "capabilities" : section;
    const discardRuntimeSection = (target: "runtime" | "advanced" | "capabilities") => {
      for (const group of RUNTIME_CONFIG_GROUPS) {
        const groupSection = group.page === "runtime" ? "runtime"
          : group.page === "advanced" ? "advanced" : "capabilities";
        if (groupSection === target) runtimeConfigState.discard(group.id);
      }
      if (target === "runtime") runtimeConfigState.discard("observability");
    };
    if (!normalized || normalized === "models") {
      modelEdits.reset();
      if (current) {
        setForm(agentDraftFromPayload(current, modelPresetEditingName));
        setModelPresetCreating(false);
      }
      setModelPresetNameError(null);
      setError(null);
    }
    if (!normalized || normalized === "capabilities") {
      imageEdits.reset();
      transcriptionEdits.reset();
      webEdits.reset();
      if (current) {
        setImageGenerationForm(imageGenerationFormFromPayload(current));
        setTranscriptionForm(transcriptionFormFromPayload(current));
        setWebSearchForm(webSearchFormFromPayload(current));
      }
      setWebSearchKeyEditing(false);
      setWebSearchKeyVisible(false);
      setCapabilityErrors((prev) => ({ safety: prev.safety }));
      discardRuntimeSection("capabilities");
    }
    if (!normalized || normalized === "advanced") {
      safetyEdits.reset();
      if (current) {
        setNetworkSafetyForm(networkSafetyFormFromPayload(current));
      }
      setCapabilityErrors((prev) => ({ ...prev, safety: undefined }));
      discardRuntimeSection("advanced");
    }
    if (!normalized || normalized === "runtime") {
      discardRuntimeSection("runtime");
    }
  }, [
    imageEdits,
    model,
    modelEdits,
    modelPresetEditingName,
    runtimeConfigState,
    safetyEdits,
    setCapabilityErrors,
    setForm,
    setImageGenerationForm,
    setModelPresetCreating,
    setModelPresetNameError,
    setNetworkSafetyForm,
    setTranscriptionForm,
    setWebSearchForm,
    setWebSearchKeyEditing,
    setWebSearchKeyVisible,
    transcriptionEdits,
    webEdits,
  ]);

  return {
    modelState,
    modelActions,
    capabilityState,
    capabilityActions,
    modelEdits,
    safetyEdits,
    imageEdits,
    transcriptionEdits,
    webEdits,
    systemState,
    systemActions,
    activeSection,
    runtimeConfigState,
    clearError,
    closeProviderOAuthFlow,
    discardAutoDrafts,
    error,
    featureCatalog,
    hostEngineApplying,
    imageGenerationDirty,
    loadError,
    loading,
    localPrefs,
    modelDirty,
    networkSafetyDirty,
    remoteBrowserAccess,
    restartViaSettingsSurface,
    retryLoadSettings,
    selectSection,
    setLocalPrefs,
    settings,
    t,
    token,
    transcriptionDirty,
  };
}

export type SettingsController = ReturnType<typeof useSettingsController>;
