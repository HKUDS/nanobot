import { useCallback, useEffect, useMemo, useRef, useState, type Dispatch, type SetStateAction } from "react";
import { useTranslation } from "react-i18next";

import { createSettingsModel, initialSettingsState } from "@/application/settings/settings-model";
import { visitEdits, type SettingsSectionKey } from "@/application/settings/visit/navigation";
import {
  imageGenerationFormFromPayload, imageGenerationNumbersValid, networkSafetyFormFromPayload,
  transcriptionFormFromPayload, transcriptionNumbersValid, webSearchDraftState, webSearchFormFromPayload, webSearchNumbersValid,
} from "@/application/settings/editors/capabilities";
import { useCapabilitySettingsActions } from "./capabilities/useCapabilitySettingsActions";
import { useCapabilitySettingsState } from "./capabilities/useCapabilitySettingsState";
import { agentDraftFromPayload, modelDraftDirty } from "./models/ModelsSettings";
import { useModelSettingsActions } from "./models/useModelSettingsActions";
import { useProviderFormsSync, useProviderOAuthPolling } from "./models/useModelSettingsEffects";
import { useModelSettingsState } from "./models/useModelSettingsState";
import { useEditCompletion } from "./shared/useEditCompletion";
import { useRuntimeConfigSettings } from "./system/RuntimeConfigSettings";
import { createSystemSettingsActions } from "./system/createSystemSettingsActions";
import { useSystemSettingsEffects } from "./system/useSystemSettingsEffects";
import { useSystemSettingsState } from "./system/useSystemSettingsState";
import { getToolsCatalog } from "@/lib/tools-catalog-cache";
import { cancelProviderOAuth, fetchSettings } from "@/lib/api";
import { LOCAL_PREFS_CHANGED_EVENT, readLocalPreferences, writeLocalPreferences, type LocalPreferences } from "@/lib/local-preferences";
import { isLoopbackHost } from "@/lib/network";
import type { SettingsPayload } from "@/lib/types";
import { useClient } from "@/providers/ClientProvider";

interface SettingsControllerOptions {
  initialSection?: SettingsSectionKey;
  initialSettings?: SettingsPayload | null;
  onModelNameChange: (modelName: string | null) => void;
  onBackToChat?: () => void;
  onSettingsChange?: (payload: SettingsPayload) => void;
  onSectionChange?: (section: SettingsSectionKey) => void;
  onRestart?: () => void;
  onNativeEngineRestart?: () => Promise<string>;
}

function useCapabilityDraft<T extends object>(
  settings: SettingsPayload | null, fromPayload: (payload: SettingsPayload) => T,
  form: T, onChangeForm: Dispatch<SetStateAction<T>>, onSave: () => Promise<boolean>,
  saving: boolean, error?: string, valid = true,
) {
  const saved = useMemo(() => settings && fromPayload(settings), [settings, fromPayload]);
  const dirty = useMemo(() => {
    if (saved) for (const key in saved) if (saved[key] !== form[key]) return true;
    return false;
  }, [saved, form]);
  const editCompletion = useEditCompletion(form, dirty, onSave, valid);
  return { form, dirty, onChangeForm, onSave, saving, error, editCompletion };
}

function useLocalPreferences() {
  const [localPrefs, setLocalPrefs] = useState(() => readLocalPreferences());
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
  useEffect(() => { writeLocalPreferences(localPrefs); }, [localPrefs]);
  return { localPrefs, onChangeLocalPrefs: setLocalPrefs };
}

export function useSettingsController({
  initialSection = "overview", initialSettings = null, onModelNameChange, onBackToChat,
  onSettingsChange, onSectionChange, onRestart, onNativeEngineRestart,
}: SettingsControllerOptions) {
  const { t } = useTranslation();
  const { client, getToken, token, webuiCapabilities } = useClient();
  const devicesSupported = webuiCapabilities.includes("webui.mobile-devices.v1");
  const remoteBrowserAccess = typeof window !== "undefined" && !isLoopbackHost(window.location.hostname);
  const [snapshot, publish] = useState(() => initialSettingsState(initialSettings));
  const { settings } = snapshot;
  const [error, setError] = useState<string | null>(null);
  const clearError = useCallback(() => setError(null), []);
  const [requestedSection, setActiveSection] = useState(initialSection);
  const activeSection = requestedSection === "devices" && !devicesSupported ? "overview" : requestedSection;
  const modelState = useModelSettingsState(initialSettings);
  const { form, modelPresetEditingName, providerOAuthFlowRef, patchModel } = modelState;
  const capabilities = useCapabilitySettingsState(initialSettings);
  const {
    imageGenerationForm, networkSafetyForm, transcriptionForm, webSearchForm, webSearchKeyEditing,
    setImageGenerationForm, setNetworkSafetyForm, setTranscriptionForm, setWebSearchForm,
    setWebSearchKeyEditing, setWebSearchKeyVisible, capabilityErrors, setCapabilityErrors,
  } = capabilities;
  const latest = useRef({ form, syncCapabilities, onSettingsChange });
  latest.current = { form, syncCapabilities, onSettingsChange };

  useEffect(() => { setActiveSection(initialSection); }, [initialSection]);
  const selectSection = useCallback((section: SettingsSectionKey) => {
    setActiveSection(section);
    setError(null);
    setCapabilityErrors({});
    onSectionChange?.(section);
  }, [onSectionChange, setCapabilityErrors]);

  const model = useMemo(() => createSettingsModel(initialSettings, {
    read: (token = getToken()) => fetchSettings(token, "", client),
    agentDraft: () => latest.current.form,
    publish, setError,
    onSettings(payload, sync) {
      if (sync) {
        const next = sync.resetAgent && agentDraftFromPayload(payload);
        patchModel({
          modelCallOrder: payload.model_call_order ?? [],
          ...(next && { form: next, modelPresetEditingName: next.modelPreset, modelPresetCreating: false }),
        });
        latest.current.syncCapabilities(payload);
      }
      latest.current.onSettingsChange?.(payload);
    },
  }), [client, getToken]);
  const { applyMutation: applyPayload, applyRestartState, getSettings } = model;
  const retryLoadSettings = useCallback(() => { void model.load(); }, [model]);
  const restartViaSettingsSurface = useCallback(() => model.restart(onRestart, onNativeEngineRestart),
    [model, onRestart, onNativeEngineRestart]);
  const runtimeConfigState = useRuntimeConfigSettings(settings, client, applyPayload);
  const closeProviderOAuthFlow = useCallback((cancelPending = true) => {
    const flow = providerOAuthFlowRef.current;
    providerOAuthFlowRef.current = null;
    if (cancelPending && flow?.completion_input === "device_code") {
      void cancelProviderOAuth(client, flow.provider, flow.flow_id).catch(() => {});
    }
    patchModel({ providerOAuthFlow: null, providerOAuthResponse: "", providerOAuthCompleting: false, providerOAuthDialogError: null });
  }, [client, patchModel, providerOAuthFlowRef]);
  useProviderOAuthPolling({ state: modelState, client, applyPayload, setError, closeProviderOAuthFlow });
  useEffect(() => model.receiveShellSnapshot(initialSettings), [model, initialSettings]);
  useEffect(() => {
    retryLoadSettings();
    return model.cancelLoad;
  }, [model, retryLoadSettings]);

  const systemState = useSystemSettingsState(getToolsCatalog(client, token), client);
  const featureCatalog = systemState.nanobotFeatures?.features ?? [];
  const refreshAutomations = useSystemSettingsEffects(systemState, activeSection, model.captureCatalogRestart);
  const systemActions = createSystemSettingsActions({
    state: systemState, featureCatalog, client, getToken, t, applyRestartState, refreshAutomations,
  });
  const preferences = useLocalPreferences();
  useProviderFormsSync(modelState, settings);
  const configuredModelProviderOptions = useMemo(() => settings?.providers
    .filter(provider => provider.configured && provider.model_selectable !== false)
    .map(({ name, label }) => ({ name, label })) ?? [], [settings]);
  const shared = { client, t, applyPayload, installCapabilities: systemActions.installCapabilities };
  const modelActions = useModelSettingsActions({
    ...shared, state: modelState, getSettings, setError, onModelNameChange, onBackToChat,
    remoteBrowserAccess, closeProviderOAuthFlow, configuredModelProviderOptions,
  });
  const modelDirty = useMemo(() => modelDraftDirty(settings, form, modelPresetEditingName), [settings, form, modelPresetEditingName]);
  const modelEdits = useEditCompletion(form, modelDirty, modelActions.saveModelSettings,
    !modelState.modelPresetCreating && !!form.model.trim(), modelActions.modelEditIdentity);

  const actions = useCapabilitySettingsActions({ ...shared, state: capabilities, settings });
  const missingImageKey = imageGenerationForm.enabled && !settings?.image_generation.providers.find(
    provider => provider.name === imageGenerationForm.provider,
  )?.configured;
  const imageValid = imageGenerationNumbersValid(imageGenerationForm);
  const voiceValid = transcriptionNumbersValid(transcriptionForm);
  const safety = useCapabilityDraft(settings, networkSafetyFormFromPayload, networkSafetyForm, setNetworkSafetyForm,
    actions.saveNetworkSafetySettings, capabilities.networkSafetySaving, capabilityErrors.safety);
  const image = useCapabilityDraft(settings, imageGenerationFormFromPayload, imageGenerationForm, setImageGenerationForm,
    actions.saveImageGenerationSettings, capabilities.imageGenerationSaving, capabilityErrors.image, !missingImageKey && imageValid);
  const voice = useCapabilityDraft(settings, transcriptionFormFromPayload, transcriptionForm, setTranscriptionForm,
    actions.saveTranscriptionSettings, capabilities.transcriptionSaving, capabilityErrors.voice, voiceValid);
  const webDraft = settings && webSearchDraftState(settings, webSearchForm, webSearchKeyEditing);
  const webValid = !settings || webSearchNumbersValid(settings, webSearchForm);
  const webEdits = useEditCompletion([webSearchForm, webSearchKeyEditing], webDraft?.dirty ?? false, actions.saveWebSearch,
    !webDraft?.missingCredential && webValid && (webSearchForm.provider !== "olostep" ||
      featureCatalog.some(feature => feature.name === "olostep" && feature.installed)));
  const web = {
    form: webSearchForm, onChangeForm: setWebSearchForm, editCompletion: webEdits,
    saving: capabilities.webSearchSaving, error: capabilityErrors.web || runtimeConfigState.errors.web,
    onChangeProvider: actions.handleWebSearchProviderChange, onReset: actions.resetWebSearchDraft, onSave: actions.saveWebSearch,
    keyVisible: capabilities.webSearchKeyVisible, keyEditing: webSearchKeyEditing,
    onToggleKey: () => setWebSearchKeyVisible(visible => !visible),
    onToggleKeyEditing() {
      setWebSearchKeyEditing(editing => !editing);
      setWebSearchKeyVisible(false);
      setWebSearchForm(prev => ({ ...prev, apiKey: "" }));
      setCapabilityErrors(prev => prev.web ? { ...prev, web: undefined } : prev);
    },
  };
  // Compare each editor against the previous snapshot. Keeping a clean sibling's
  // old value would turn a server change into a local autosave.
  function syncCapabilities(payload: SettingsPayload) {
    if (!safety.dirty && !safety.saving) setNetworkSafetyForm(networkSafetyFormFromPayload(payload));
    if (!image.dirty && !image.saving) setImageGenerationForm(imageGenerationFormFromPayload(payload));
    if (!voice.dirty && !voice.saving) setTranscriptionForm(transcriptionFormFromPayload(payload));
    if (!webDraft?.dirty && !web.saving) {
      capabilities.setWeb(prev => ({
        form: webSearchFormFromPayload(payload, prev.form),
        editing: prev.editing && prev.form.provider === payload.web_search.provider,
        visible: prev.visible && prev.form.provider === payload.web_search.provider,
      }));
    }
  }

  const numberError = t("settings.runtimeConfig.numberError");
  const featureErrors = {
    image: missingImageKey ? t("settings.image.missingCredential") : imageValid ? image.error : numberError,
    voice: voiceValid ? voice.error : numberError,
    browser: webValid ? runtimeConfigState.errors.web || capabilityErrors.web : numberError,
  };

  const channel = useRef<(() => Promise<boolean>) | null>(null);
  const registerChannelCompletion = useCallback((handler: typeof channel.current) => { channel.current = handler; }, []);
  const { editOwner } = runtimeConfigState;
  const edits = visitEdits([
    {
      section: "models", editors: [modelEdits],
      restore() {
        const current = getSettings();
        patchModel({ modelPresetNameError: null, ...(current && {
          form: agentDraftFromPayload(current, modelPresetEditingName), modelPresetCreating: false,
        }) });
        clearError();
      },
    },
    { section: "runtime", editors: [editOwner("runtime")] },
    {
      section: "advanced", editors: [safety.editCompletion, editOwner("advanced")],
      restore() {
        const current = getSettings();
        if (current) setNetworkSafetyForm(networkSafetyFormFromPayload(current));
        setCapabilityErrors(prev => ({ ...prev, safety: undefined }));
      },
    },
    {
      section: "capabilities", editors: [image.editCompletion, voice.editCompletion, webEdits, editOwner("capabilities")],
      restore() {
        const current = getSettings();
        if (current) {
          setImageGenerationForm(imageGenerationFormFromPayload(current));
          setTranscriptionForm(transcriptionFormFromPayload(current));
          capabilities.setWeb({ form: webSearchFormFromPayload(current), editing: false, visible: false });
        }
        setCapabilityErrors(prev => ({ safety: prev.safety }));
      },
    },
  ], () => channel.current);

  return {
    ...snapshot, preferences, activeSection, selectSection, t, token, error, clearError,
    modelState, modelActions, modelDirty, modelEdits, closeProviderOAuthFlow,
    safety, image, voice, web, featureErrors, onSaveImageRequest: actions.saveImageRequestSettings,
    systemState, systemActions, featureCatalog, runtimeConfigState, edits, registerChannelCompletion,
    remoteBrowserAccess, devicesSupported, restartViaSettingsSurface, retryLoadSettings,
  };
}

export type SettingsController = ReturnType<typeof useSettingsController>;
