import { useCallback, useEffect, useMemo, useRef, useState, type Dispatch, type SetStateAction } from "react";
import { useTranslation } from "react-i18next";
import { createSettingsModel, initialSettingsState } from "@/application/settings/settings-model";
import { visitEdits, type SettingsSectionKey } from "@/application/settings/visit/navigation";
import { imageGenerationFormFromPayload, imageGenerationNumbersValid, networkSafetyFormFromPayload, transcriptionFormFromPayload, transcriptionNumbersValid, webSearchDraftState, webSearchFormFromPayload, webSearchNumbersValid } from "@/application/settings/editors/capabilities";
import { agentDraftFromPayload, modelDraftDirty } from "./models/ModelsSettings";
import { useModelSettingsActions } from "./models/useModelSettingsActions";
import { useModelSettingsState, type ModelSettingsState } from "./models/useModelSettingsState";
import { useEditCompletion } from "./shared/useEditCompletion";
import { useRuntimeConfigSettings } from "./system/RuntimeConfigSettings";
import { createSystemSettingsActions } from "./system/createSystemSettingsActions";
import { useSystemSettingsEffects } from "./system/useSystemSettingsEffects";
import { useSystemSettingsState } from "./system/useSystemSettingsState";
import { getToolsCatalog } from "@/lib/tools-catalog-cache";
import { cancelProviderOAuth, fetchSettings, updateImageGenerationSettings, updateNetworkSafetySettings, updateTranscriptionSettings, updateWebSearchSettings, completeProviderOAuth } from "@/lib/api";
import { LOCAL_PREFS_CHANGED_EVENT, readLocalPreferences, writeLocalPreferences, type LocalPreferences } from "@/lib/local-preferences";
import { isLoopbackHost } from "@/lib/network";
import type { SettingsPayload, ImageGenerationSettingsUpdate } from "@/lib/types";
import { useClient } from "@/providers/ClientProvider";
import type { TFunction } from "i18next";
import type { ApplySettingsPayload } from "@/components/settings/contracts";
import type { NanobotClient } from "@/lib/nanobot-client";
import { useToast } from "@/components/ui/toast";
import { emitProviderToast } from "./models/providerToast";
type Section = "image" | "voice" | "safety" | "web";
function useCapabilitySettingsState(initial: SettingsPayload | null) {
  const [image, setImage] = useState(() => imageGenerationFormFromPayload(initial));
  const [safety, setSafety] = useState(() => networkSafetyFormFromPayload(initial));
  const [voice, setVoice] = useState(() => transcriptionFormFromPayload(initial));
  const [web, setWeb] = useState(() => ({ form: webSearchFormFromPayload(initial), editing: false, visible: false }));
  const [saving, setSaving] = useState<Partial<Record<Section, boolean>>>({});
  const [errors, setErrors] = useState<Partial<Record<Section, string>>>({});
  const webField = <K extends keyof typeof web>(key: K) => (next: SetStateAction<typeof web[K]>) =>
    setWeb(prev => ({ ...prev, [key]: typeof next === "function" ? next(prev[key]) : next }));
  const setWebForm = useCallback(webField("form"), []);
  const setWebEditing = useCallback(webField("editing"), []);
  const setWebVisible = useCallback(webField("visible"), []);
  const progress = (section: Section, pending: boolean, message?: string) => {
    setSaving(prev => ({ ...prev, [section]: pending }));
    setErrors(prev => ({ ...prev, [section]: message }));
  };
  return { image, setImage, safety, setSafety, voice, setVoice, web, setWeb, setWebForm, setWebEditing, setWebVisible, saving, errors, setErrors, progress };
}
function useProviderOAuthPolling(
  { providerOAuthFlow: flow, providerOAuthFlowRef: active }: ModelSettingsState,
  client: NanobotClient, applyPayload: ApplySettingsPayload,
  setError: (error: string | null) => void, closeProviderOAuthFlow: (cancelPending?: boolean) => void,
) {
  const showToast = useToast();
  useEffect(() => {
    if (!flow) return;
    const { provider, flow_id } = flow;
    let cancelled = false;
    const current = () => !cancelled && active.current?.flow_id === flow_id;
    const poll = async () => {
      try {
        const result = await completeProviderOAuth(client, provider, flow_id);
        if (!current()) return;
        if ("status" in result) { timer = window.setTimeout(poll, 1000); return; }
        applyPayload(result); setError(null); closeProviderOAuthFlow(false);
      } catch (err) {
        if (!current()) return;
        const message = (err as Error).message;
        if (!emitProviderToast({ tone: "error", message, dedupeKey: `settings:provider:oauth:${provider}` }, showToast)) setError(message);
        closeProviderOAuthFlow();
      }
    };
    let timer = window.setTimeout(poll, 1000);
    return () => {
      cancelled = true; window.clearTimeout(timer);
      if (flow.completion_input === "device_code" && active.current?.flow_id === flow_id) {
        active.current = null;
        void cancelProviderOAuth(client, provider, flow_id).catch(() => {});
      }
    };
  }, [active, applyPayload, client, closeProviderOAuthFlow, flow, setError, showToast]);
}
function useCapabilitySettingsActions(
  state: ReturnType<typeof useCapabilitySettingsState>, settings: SettingsPayload | null,
  client: NanobotClient, t: TFunction, applyPayload: ApplySettingsPayload,
  installCapabilities: (names: string[]) => Promise<boolean>,
) {
  const { image, voice, safety, web: { form: web, editing: webEditing } } = state;
  async function save(section: Section, request: () => Promise<SettingsPayload | null>, accept: (p: SettingsPayload) => void, inDialog = false) {
    state.progress(section, true);
    let error: string | undefined;
    try {
      const payload = await request();
      if (!payload) return false;
      applyPayload(payload); accept(payload);
      return true;
    } catch (err) {
      if (inDialog) throw err;
      const message = (err as Error).message;
      error = section === "image" && message === "image generation provider is not configured" ? t("settings.image.missingCredential") : message;
      return false;
    } finally { state.progress(section, false, error); }
  }
  // A response must not replace a draft edited while its request was in flight.
  const keepOrSync = <T,>(snap: T, set: Dispatch<SetStateAction<T>>, read: (p: SettingsPayload) => T) =>
    (payload: SettingsPayload) => set(cur => cur === snap ? read(payload) : cur);
  const persistImage = (overrides?: Pick<ImageGenerationSettingsUpdate, "extraHeaders" | "extraBody">) => save(
    "image", () => updateImageGenerationSettings(client, overrides ? { ...image, ...overrides } : image),
    keepOrSync(image, state.setImage, imageGenerationFormFromPayload), !!overrides,
  );
  return {
    async saveWebSearch() {
      if (!settings || !webSearchNumbersValid(settings, web)) return false;
      const { provider, missingCredential, update } = webSearchDraftState(settings, web, webEditing);
      if (!provider || missingCredential) return false;
      return save("web", async () => (provider.name === "olostep" && !(await installCapabilities(["olostep"]))) ? null : updateWebSearchSettings(client, update),
        payload => state.setWeb(cur => cur.form !== web ? cur : {
          form: { ...webSearchFormFromPayload(payload), baseUrl: payload.web_search.base_url ?? web.baseUrl ?? "" },
          visible: false, editing: false,
        }));
    },
    resetWebSearchDraft() { if (settings) state.setWeb({ form: webSearchFormFromPayload(settings), visible: false, editing: false }); },
    handleWebSearchProviderChange(provider: string) {
      if (!settings) return;
      const saved = webSearchFormFromPayload(settings);
      state.setWeb(({ form }) => ({
        form: {
          provider, apiKey: "", baseUrl: provider === saved.provider ? saved.baseUrl : "",
          maxResults: form.maxResults ?? saved.maxResults, timeout: form.timeout ?? saved.timeout,
          useJinaReader: form.useJinaReader ?? saved.useJinaReader,
        },
        visible: false, editing: false,
      }));
    },
    async saveImageRequestSettings(overrides: Pick<ImageGenerationSettingsUpdate, "extraHeaders" | "extraBody">) { await persistImage(overrides); },
    async saveImageGenerationSettings() {
      if (!settings || !imageGenerationNumbersValid(image)) return false;
      if (image.enabled && !settings.image_generation.providers.find(r => r.name === image.provider)?.configured) return false;
      return persistImage();
    },
    async saveTranscriptionSettings() {
      if (!settings || !transcriptionNumbersValid(voice)) return false;
      return save("voice", () => updateTranscriptionSettings(client, voice), keepOrSync(voice, state.setVoice, transcriptionFormFromPayload));
    },
    async saveNetworkSafetySettings() {
      if (!settings) return false;
      return save("safety", () => updateNetworkSafetySettings(client, safety), keepOrSync(safety, state.setSafety, networkSafetyFormFromPayload));
    },
  };
}
function useCapabilityDraft<T extends object>(
  settings: SettingsPayload | null, fromPayload: (p: SettingsPayload) => T,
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
  const [localPrefs, setLocalPrefs] = useState(readLocalPreferences);
  useEffect(() => {
    const sync = (e: Event) => setLocalPrefs((e as CustomEvent<LocalPreferences>).detail);
    const reload = () => setLocalPrefs(readLocalPreferences());
    const handlers: [string, EventListener][] = [[LOCAL_PREFS_CHANGED_EVENT, sync], ["storage", reload], ["focus", reload]];
    for (const [ev, fn] of handlers) window.addEventListener(ev, fn);
    return () => { for (const [ev, fn] of handlers) window.removeEventListener(ev, fn); };
  }, []);
  useEffect(() => { writeLocalPreferences(localPrefs); }, [localPrefs]);
  return { localPrefs, onChangeLocalPrefs: setLocalPrefs };
}
export function useSettingsController({
  initialSection = "overview", initialSettings = null, onModelNameChange, onBackToChat,
  onSettingsChange, onSectionChange, onRestart, onNativeEngineRestart,
}: {
  initialSection?: SettingsSectionKey; initialSettings?: SettingsPayload | null;
  onModelNameChange: (modelName: string | null) => void; onBackToChat?: () => void;
  onSettingsChange?: (payload: SettingsPayload) => void; onSectionChange?: (section: SettingsSectionKey) => void;
  onRestart?: () => void; onNativeEngineRestart?: () => Promise<string>;
}) {
  const { t } = useTranslation();
  const { client, getToken, token } = useClient();
  const remoteBrowserAccess = typeof window !== "undefined" && !isLoopbackHost(window.location.hostname);
  const [snapshot, publish] = useState(() => initialSettingsState(initialSettings));
  const { settings } = snapshot;
  const [error, setError] = useState<string | null>(null);
  const clearError = useCallback(() => setError(null), []);
  const [activeSection, setActiveSection] = useState(initialSection);
  const modelState = useModelSettingsState(initialSettings);
  const { form, modelPresetEditingName, providerOAuthFlowRef, patchModel } = modelState;
  const cap = useCapabilitySettingsState(initialSettings);
  const latest = useRef({ form, syncCapabilities, onSettingsChange });
  latest.current = { form, syncCapabilities, onSettingsChange };
  useEffect(() => { setActiveSection(initialSection); }, [initialSection]);
  const selectSection = useCallback((section: SettingsSectionKey) => {
    setActiveSection(section); setError(null); cap.setErrors({}); onSectionChange?.(section);
  }, [onSectionChange, cap.setErrors]);
  const model = useMemo(() => createSettingsModel(initialSettings, {
    read: (tok = getToken()) => fetchSettings(tok, "", client),
    agentDraft: () => latest.current.form, publish, setError,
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
  const restartViaSettingsSurface = useCallback(() => model.restart(onRestart, onNativeEngineRestart), [model, onRestart, onNativeEngineRestart]);
  const runtimeConfigState = useRuntimeConfigSettings(settings, client, applyPayload);
  const closeProviderOAuthFlow = useCallback((cancelPending = true) => {
    const flow = providerOAuthFlowRef.current;
    providerOAuthFlowRef.current = null;
    if (cancelPending && flow?.completion_input === "device_code") void cancelProviderOAuth(client, flow.provider, flow.flow_id).catch(() => {});
    patchModel({ providerOAuthFlow: null, providerOAuthResponse: "", providerOAuthCompleting: false, providerOAuthDialogError: null });
  }, [client, patchModel, providerOAuthFlowRef]);
  useProviderOAuthPolling(modelState, client, applyPayload, setError, closeProviderOAuthFlow);
  useEffect(() => model.receiveShellSnapshot(initialSettings), [model, initialSettings]);
  useEffect(() => { retryLoadSettings(); return model.cancelLoad; }, [model, retryLoadSettings]);
  const draftName = modelState.providerDraft?.name;
  useEffect(() => {
    if (draftName && settings && !settings.providers.some(r => r.name === draftName)) patchModel({ providerDraft: null });
  }, [patchModel, draftName, settings]);
  const systemState = useSystemSettingsState(getToolsCatalog(client, token), client);
  const featureCatalog = systemState.nanobotFeatures?.features ?? [];
  const refreshAutomations = useSystemSettingsEffects(systemState, activeSection, model.captureCatalogRestart);
  const systemActions = createSystemSettingsActions({
    state: systemState, featureCatalog, client, getToken, t, applyRestartState, refreshAutomations,
  });
  const preferences = useLocalPreferences();
  const configuredModelProviderOptions = useMemo(() => settings?.providers
    .filter(p => p.configured && p.model_selectable !== false).map(({ name, label }) => ({ name, label })) ?? [], [settings]);
  const modelActions = useModelSettingsActions({
    client, t, applyPayload, installCapabilities: systemActions.installCapabilities,
    state: modelState, getSettings, setError, onModelNameChange, onBackToChat,
    remoteBrowserAccess, closeProviderOAuthFlow, configuredModelProviderOptions,
  });
  const modelDirty = useMemo(() => modelDraftDirty(settings, form, modelPresetEditingName), [settings, form, modelPresetEditingName]);
  const modelEdits = useEditCompletion(form, modelDirty, modelActions.saveModelSettings,
    !modelState.modelPresetCreating && !!form.model.trim(), modelActions.modelEditIdentity);
  const actions = useCapabilitySettingsActions(cap, settings, client, t, applyPayload, systemActions.installCapabilities);
  const missingImageKey = cap.image.enabled && !settings?.image_generation.providers.find(p => p.name === cap.image.provider)?.configured;
  const imageValid = imageGenerationNumbersValid(cap.image);
  const voiceValid = transcriptionNumbersValid(cap.voice);
  const safety = useCapabilityDraft(settings, networkSafetyFormFromPayload, cap.safety, cap.setSafety,
    actions.saveNetworkSafetySettings, !!cap.saving.safety, cap.errors.safety);
  const image = useCapabilityDraft(settings, imageGenerationFormFromPayload, cap.image, cap.setImage,
    actions.saveImageGenerationSettings, !!cap.saving.image, cap.errors.image, !missingImageKey && imageValid);
  const voice = useCapabilityDraft(settings, transcriptionFormFromPayload, cap.voice, cap.setVoice,
    actions.saveTranscriptionSettings, !!cap.saving.voice, cap.errors.voice, voiceValid);
  const webDraft = settings && webSearchDraftState(settings, cap.web.form, cap.web.editing);
  const webValid = !settings || webSearchNumbersValid(settings, cap.web.form);
  const webEdits = useEditCompletion([cap.web.form, cap.web.editing], webDraft?.dirty ?? false, actions.saveWebSearch,
    !webDraft?.missingCredential && webValid && (cap.web.form.provider !== "olostep" || featureCatalog.some(f => f.name === "olostep" && f.installed)));
  const web = {
    form: cap.web.form, onChangeForm: cap.setWebForm, editCompletion: webEdits,
    saving: !!cap.saving.web, error: cap.errors.web || runtimeConfigState.errors.web,
    onChangeProvider: actions.handleWebSearchProviderChange, onReset: actions.resetWebSearchDraft, onSave: actions.saveWebSearch,
    keyVisible: cap.web.visible, keyEditing: cap.web.editing,
    onToggleKey: () => cap.setWebVisible(v => !v),
    onToggleKeyEditing() { cap.setWebEditing(e => !e); cap.setWebVisible(false); cap.setWebForm(p => ({ ...p, apiKey: "" })); },
  };
  // Compare each editor against the previous snapshot. Keeping a clean sibling's
  // old value would turn a server change into a local autosave.
  function syncCapabilities(payload: SettingsPayload) {
    if (!safety.dirty && !safety.saving) cap.setSafety(networkSafetyFormFromPayload(payload));
    if (!image.dirty && !image.saving) cap.setImage(imageGenerationFormFromPayload(payload));
    if (!voice.dirty && !voice.saving) cap.setVoice(transcriptionFormFromPayload(payload));
    if (!webDraft?.dirty && !web.saving) {
      cap.setWeb(prev => ({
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
    browser: webValid ? runtimeConfigState.errors.web || cap.errors.web : numberError,
  };
  const channel = useRef<(() => Promise<boolean>) | null>(null);
  const registerChannelCompletion = useCallback((handler: typeof channel.current) => { channel.current = handler; }, []);
  const { editOwner } = runtimeConfigState;
  const edits = visitEdits([
    {
      section: "models", editors: [modelEdits],
      restore() {
        const cur = getSettings();
        patchModel({ modelPresetNameError: null, ...(cur && { form: agentDraftFromPayload(cur, modelPresetEditingName), modelPresetCreating: false }) });
        clearError();
      },
    },
    { section: "runtime", editors: [editOwner("runtime")] },
    {
      section: "advanced", editors: [safety.editCompletion, editOwner("advanced")],
      restore() {
        const cur = getSettings();
        if (cur) cap.setSafety(networkSafetyFormFromPayload(cur));
        cap.setErrors(prev => ({ ...prev, safety: undefined }));
      },
    },
    {
      section: "capabilities", editors: [image.editCompletion, voice.editCompletion, webEdits, editOwner("capabilities")],
      restore() {
        const cur = getSettings();
        if (cur) {
          cap.setImage(imageGenerationFormFromPayload(cur));
          cap.setVoice(transcriptionFormFromPayload(cur));
          cap.setWeb({ form: webSearchFormFromPayload(cur), editing: false, visible: false });
        }
        cap.setErrors(prev => ({ safety: prev.safety }));
      },
    },
  ], () => channel.current);
  return {
    ...snapshot, preferences, activeSection, selectSection, t, token, error, clearError,
    modelState, modelActions, modelDirty, modelEdits, closeProviderOAuthFlow,
    safety, image, voice, web, featureErrors, onSaveImageRequest: actions.saveImageRequestSettings,
    systemState, systemActions, featureCatalog, runtimeConfigState, edits, registerChannelCompletion,
    remoteBrowserAccess, restartViaSettingsSurface, retryLoadSettings,
  };
}
export type SettingsController = ReturnType<typeof useSettingsController>;
