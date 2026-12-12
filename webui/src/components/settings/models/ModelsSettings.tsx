import { SettingsSaveButton } from "@/components/settings/shared/SettingsSaveButton";
import "./preset-name.css";
import { LoadingRing } from "@/components/ui/loading-ring";

import { ProviderIcon } from "@/components/settings/shared/ProviderIcon";
import { ModelAPIControl } from "@/components/settings/models/ModelAPIControl";
import { useAutomaticModelAPI } from "@/components/settings/models/useAutomaticModelAPI";
import { useModelPresetDrag } from "@/components/settings/models/useModelPresetDrag";
import type { PresetListPreview } from "@/components/settings/models/useModelSettingsState";
import { ReasoningEffortPicker } from "@/components/settings/models/ReasoningEffortPicker";
import { RemoveActionButton } from "@/components/settings/shared/RemoveActionButton";
import { CodexSpeedControl } from "@/components/ui/codex-speed-control";
import { ToggleButton } from "@/components/ui/toggle-button";
import type { EditCompletion } from "@/components/settings/shared/useEditCompletion";
import { useEffect, useId, useRef, useState, type Dispatch, type SetStateAction } from "react";
import { ChevronRight, GripVertical, ListOrdered, Pencil, Plus } from "@/icons";
import { useTranslation } from "react-i18next";

import {
  ModelIdPicker,
  ProviderPicker,
  ProviderPickerIcon,
  formatContextWindow,
  formatContextWindowInput,
  parseContextWindowTokens,
  formatModelContextWindow,
  normalizeContextWindowTokens,
  settingsProviderConfigured,
} from "@/components/settings/shared/ModelControls";
import {
  SettingsGroup,
  SettingsRow,
  SettingsSectionTitle,
  SettingsStatusMessage,
  StatusPill,
} from "@/components/settings/shared/SettingsControls";
import { AnimatePresence, motion } from "motion/react";
import { Button } from "@/components/ui/button";
import { HoverHint } from "@/components/ui/hover-hint";
import { BLUR_MORPH_TRANSITION } from "@/components/ui/motion-presets";
import { AnimatedPresencePanel, useMotionAllowed } from "@/components/ui/motion-primitives";
import { TruncatedLabelsHint } from "@/components/ui/truncated-text-tooltip";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { cn } from "@/lib/utils";
import type { CodexFastMode, ModelAPIConfig, SettingsPayload } from "@/lib/types";
import { ProviderParameterFields, type RequestParameterDraft } from "@/components/settings/models/ProviderParameterFields";
import { parseProviderObject, providerJsonValue } from "@/components/settings/models/providerForm";

export interface AgentSettingsDraft {
  model: string;
  provider: string;
  modelPreset: string;
  description: string;
  maxTokens: number;
  contextWindowTokens: number;
  temperature: number;
  reasoningEffort: string;
  codexFastMode: CodexFastMode | null;
  supportsImages: boolean;
  api: ModelAPIConfig | null;
  extraHeaders: string;
  extraQuery: string;
  extraBody: string;
  timezone: string;
}

function modelPresetValue(payload: SettingsPayload): string {
  return (
    payload.model_call_order?.[0] ??
    payload.model_presets.find((preset) => !preset.is_default)?.name ??
    ""
  );
}

function suggestedPresetName(
  model: string,
  presets: SettingsPayload["model_presets"],
): string {
  const modelName = model.trim().split("/").filter(Boolean).at(-1) ?? "";
  const base = (modelName.toLowerCase() === "default" ? "model" : modelName).slice(0, 48);
  if (!base) return "";

  const existing = new Set(
    presets.filter((preset) => !preset.is_default).map((preset) => preset.name.toLowerCase()),
  );
  if (!existing.has(base.toLowerCase())) return base;

  for (let index = 2; ; index += 1) {
    const suffix = ` ${index}`;
    const candidate = `${base.slice(0, 48 - suffix.length)}${suffix}`;
    if (!existing.has(candidate.toLowerCase())) return candidate;
  }
}

export const DEFAULT_AGENT_SETTINGS_DRAFT: AgentSettingsDraft = {
  model: "",
  provider: "",
  modelPreset: "",
  description: "",
  maxTokens: 8192,
  contextWindowTokens: 200_000,
  temperature: 0.1,
  reasoningEffort: "",
  codexFastMode: null,
  supportsImages: true,
  api: null,
  extraHeaders: "",
  extraQuery: "",
  extraBody: "",
  timezone: "UTC",
};

export function agentDraftFromPayload(
  payload: SettingsPayload,
  preferredPresetName?: string,
): AgentSettingsDraft {
  const activePresetName = preferredPresetName ?? modelPresetValue(payload);
  const activePreset =
    payload.model_presets.find(
      (preset) => !preset.is_default && preset.name === activePresetName,
    ) ?? null;
  return {
    model: activePreset?.model ?? payload.agent.model,
    provider: activePreset?.provider ?? payload.agent.provider ?? payload.agent.resolved_provider ?? "",
    modelPreset: activePresetName,
    description: activePreset?.description ?? "",
    maxTokens: activePreset?.max_tokens ?? payload.agent.max_tokens,
    contextWindowTokens: normalizeContextWindowTokens(
      activePreset?.context_window_tokens ?? payload.agent.context_window_tokens,
    ),
    temperature: activePreset?.temperature ?? payload.agent.temperature,
    reasoningEffort: activePreset?.reasoning_effort ?? "",
    codexFastMode: activePreset?.codex_fast_mode ?? null,
    supportsImages: (activePreset ? activePreset.supports_images : payload.agent.supports_images) ?? true,
    api: activePreset ? activePreset.api ?? null : payload.agent.api ?? null,
    extraHeaders: providerJsonValue(activePreset?.extra_headers),
    extraQuery: providerJsonValue(activePreset?.extra_query),
    extraBody: providerJsonValue(activePreset?.extra_body),
    timezone: payload.agent.timezone,
  };
}

export function ModelPresetDeleteDialog({
  preset,
  deleting,
  error,
  onOpenChange,
  onConfirm,
}: {
  preset: SettingsPayload["model_presets"][number] | null;
  deleting: boolean;
  error?: string | null;
  onOpenChange: (open: boolean) => void;
  onConfirm: () => void;
}) {
  const { t } = useTranslation();
  const tx = (key: string, fallback: string, values?: Record<string, unknown>) =>
    t(key, { defaultValue: fallback, ...(values ?? {}) });
  return (
    <Dialog open={preset !== null} onOpenChange={(open) => { if (open || !deleting) onOpenChange(open); }}>
      <DialogContent showCloseButton={!deleting} className="max-w-[440px]">
        <DialogHeader className="text-left">
          <DialogTitle>
            {tx("settings.models.deletePresetTitle", "Delete model preset?")}
          </DialogTitle>
          <DialogDescription className="leading-5">
            {tx(
              "settings.models.deletePresetHelp",
              "Delete “{{name}}” and remove it from the fallback list. Provider credentials will be kept.",
              { name: preset?.name ?? "" },
            )}
          </DialogDescription>
        </DialogHeader>
        <AnimatedPresencePanel open={Boolean(error)}>
          <p role="alert" className="break-words text-sm text-destructive">{error}</p>
        </AnimatedPresencePanel>
        <DialogFooter>
          <Button
            type="button"
            variant="ghost"
            disabled={deleting}
            onClick={() => onOpenChange(false)}
          >
            {tx("settings.actions.cancel", "Cancel")}
          </Button>
          <Button
            type="button"
            variant="destructive"
            disabled={deleting}
            onClick={onConfirm}
          >
            {deleting ? (
              <LoadingRing className="mr-1.5 h-3.5 w-3.5" />
            ) : null}
            {deleting
              ? tx("settings.actions.deleting", "Deleting...")
              : tx("settings.actions.delete", "Delete")}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

export function ModelsSettings({
  editCompletion: edits,
  token,
  form,
  setForm,
  editingPresetName,
  presetPreview,
  imageInputPreset,
  presetNameError,
  error,
  settings,
  dirty,
  creating,
  creatingSaving,
  callOrder,
  saving,
  orderSaving,
  migrationSaving,
  showBrandLogos,
  providerSaving,
  onChangeCallOrder,
  onProviderOAuthLogin,
  onAddProvider,
  onConfigureProvider,
  onManageProviders,
  onSave,
  onSaveRequestSettings,
  onMigrate,
  onBeginCreate,
  onCancelCreate,
  onClearPresetNameError,
  onSelectConfiguration,
  onDeleteConfiguration,
}: {
  editCompletion: EditCompletion;
  token: string;
  form: AgentSettingsDraft;
  setForm: Dispatch<SetStateAction<AgentSettingsDraft>>;
  editingPresetName: string;
  presetPreview?: PresetListPreview | null;
  imageInputPreset?: string;
  presetNameError: string | null;
  error?: string | null;
  settings: SettingsPayload;
  dirty: boolean;
  creating: boolean;
  creatingSaving: boolean;
  callOrder: string[];
  saving: boolean;
  orderSaving: boolean;
  migrationSaving: boolean;
  showBrandLogos: boolean;
  providerSaving: string | null;
  onChangeCallOrder: (order: string[]) => void;
  onProviderOAuthLogin: (provider: string) => void;
  onAddProvider: (trigger: HTMLButtonElement | null, onAdded: (provider: string) => void) => void;
  onConfigureProvider: (provider: string, trigger: HTMLButtonElement | null) => void;
  onManageProviders: (trigger: HTMLButtonElement) => void;
  onSave: () => boolean | void | Promise<boolean | void>;
  onSaveRequestSettings: (values: Partial<RequestParameterDraft>) => Promise<void>;
  onMigrate: () => void;
  onBeginCreate: () => void;
  onCancelCreate: () => void;
  onClearPresetNameError: () => void;
  onSelectConfiguration: (name: string) => void;
  onDeleteConfiguration: (preset: SettingsPayload["model_presets"][number], onDeleted: () => void) => void;
}) {
  const { t } = useTranslation();
  const motionAllowed = useMotionAllowed();
  const tx = (key: string, fallback: string, values?: Record<string, unknown>) =>
    t(key, { defaultValue: fallback, ...(values ?? {}) });
  const [editorOpen, setEditorOpen] = useState(false);
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const resolvedAutomaticAPI = useAutomaticModelAPI({
    token,
    provider: form.provider,
    model: form.model,
    reasoningEffort: form.reasoningEffort,
    providers: settings.providers,
    supported: settings.model_api_resolution_supported === true,
    editorOpen: editorOpen && advancedOpen,
  });
  const editorTriggerRef = useRef<HTMLElement | null>(null);
  const presetNameInputRef = useRef<HTMLInputElement>(null);
  const imageInputRef = useRef<HTMLButtonElement>(null);
  const openedImagePreset = useRef<string>();
  const focusImageInput = useRef(false);
  const suggestedPresetNameRef = useRef<string | null>(null);
  const presetContextInitializedRef = useRef(false);
  const presetMaxTokensEditedRef = useRef(false);
  const [editorRowKey, setEditorRowKey] = useState<string | null>(null);

  useEffect(() => {
    if (presetNameError) presetNameInputRef.current?.focus();
  }, [presetNameError]);
  useEffect(() => {
    if (!creating) {
      suggestedPresetNameRef.current = null;
      presetContextInitializedRef.current = false;
      presetMaxTokensEditedRef.current = false;
    }
  }, [creating]);
  const namedPresets = settings.model_presets.filter((preset) => !preset.is_default);
  const namedPresetsByName = new Map(namedPresets.map((preset) => [preset.name, preset]));
  const selectedPreset = namedPresetsByName.get(editingPresetName) ?? null;
  let visibleOrder = callOrder;
  if (presetPreview) {
    const { previousName, preset } = presetPreview;
    if (previousName) namedPresetsByName.delete(previousName);
    if (preset) namedPresetsByName.set(preset.name, preset);
    visibleOrder = previousName === null && preset && !callOrder.includes(preset.name)
      ? [...callOrder, preset.name]
      : callOrder.flatMap(name => name !== previousName ? [name] : preset ? [preset.name] : []);
  }
  const unorderedPresets = [...namedPresetsByName.values()].filter((preset) => !visibleOrder.includes(preset.name));
  const callOrderOccurrences = new Map<string, number>();
  const presetRows = [
    ...visibleOrder.map((name, orderIndex) => {
      const occurrence = callOrderOccurrences.get(name) ?? 0;
      callOrderOccurrences.set(name, occurrence + 1);
      return {
        key: `ordered:${name}:${occurrence}`,
        name,
        orderIndex,
        preset: namedPresetsByName.get(name),
      };
    }),
    ...unorderedPresets.map((preset) => ({
      key: `disabled:${preset.name}`,
      name: preset.name,
      orderIndex: -1,
      preset,
    })),
  ];
  const activeEditorRowKey =
    editorRowKey ??
    presetRows.find((row) => row.name === selectedPreset?.name)?.key ??
    null;
  useEffect(() => {
    setAdvancedOpen(false);
  }, [editorOpen, edits.identity]);

  const configuredProviders = settings.providers.filter((provider) => provider.configured);
  const selectedProvider = settings.providers.find((provider) => provider.name === form.provider);
  const savedSpeed = form.provider === selectedPreset?.provider && form.model === selectedPreset.model
    ? selectedPreset.model_options?.codex_fast_mode : undefined;
  const speedProvider = selectedProvider ?? (savedSpeed
    ? settings.providers.find((provider) => provider.name === selectedPreset?.resolved_provider)
    : undefined);
  const supportsCodexSpeed = selectedProvider?.codex_fast_mode_supported || !!savedSpeed;
  const speedTier = supportsCodexSpeed
    ? { ...speedProvider?.extra_body, ...parseProviderObject(form.extraBody) }.service_tier
    : undefined;
  const shownSpeed = form.codexFastMode ?? (speedTier === "ultrafast" ? speedTier : speedTier === "priority");
  const supportsUltrafast = (model: string) => selectedProvider?.codex_ultrafast_models?.includes(
    model.trim().toLowerCase().replace(/^openai[-_]codex\//, ""),
  );
  const selectableProviders = uniqueProviders([
    ...configuredProviders,
    ...(selectedProvider ? [selectedProvider] : []),
  ]);
  const showAutoProvider = selectedPreset?.provider === "auto" || form.provider === "auto";
  const providerOptions = showAutoProvider
    ? [{ name: "auto", label: tx("settings.values.auto", "Auto") }, ...selectableProviders]
    : selectableProviders;
  const providerValue = providerOptions.some((provider) => provider.name === form.provider)
    ? form.provider
    : "";
  const selectProvider = (provider: string) => {
    edits.complete();
    const clearSuggestedName =
      creating &&
      provider !== form.provider &&
      suggestedPresetNameRef.current !== null &&
      form.modelPreset === suggestedPresetNameRef.current;
    if (clearSuggestedName) suggestedPresetNameRef.current = null;
    setForm((prev) => ({
      ...prev,
      provider,
      model: provider === prev.provider ? prev.model : "",
      api: provider === prev.provider ? prev.api : null,
      extraHeaders: provider === prev.provider ? prev.extraHeaders : "",
      extraQuery: provider === prev.provider ? prev.extraQuery : "",
      extraBody: provider === prev.provider ? prev.extraBody : "",
      codexFastMode: provider === prev.provider ? prev.codexFastMode : null,
      modelPreset: clearSuggestedName ? "" : prev.modelPreset,
    }));
  };
  const selectedProviderNeedsSignIn =
    selectedProvider?.auth_type === "oauth" && !selectedProvider.configured;
  const selectedProviderSigningIn = providerSaving === selectedProvider?.name;
  const selectedProviderConfigured = settingsProviderConfigured(
    settings,
    form.provider,
    selectedPreset?.resolved_provider,
  );
  const modelFieldsMissing =
    !form.model.trim() ||
    !form.provider.trim() ||
    !form.modelPreset.trim() ||
    !Number.isSafeInteger(form.maxTokens) ||
    form.maxTokens <= 0 ||
    !Number.isSafeInteger(form.contextWindowTokens) ||
    form.contextWindowTokens <= 0 ||
    !Number.isFinite(form.temperature) ||
    form.temperature < 0 ||
    form.temperature > 2;
  const selectedPresetReferenced = Boolean(
    selectedPreset && callOrder[0] === selectedPreset.name,
  );
  const callOrderBusy = orderSaving || saving;
  const presetDrag = useModelPresetDrag({
    keys: presetRows.filter((row) => row.orderIndex >= 0).map((row) => row.key),
    disabled: callOrderBusy,
    onReorder: (keys) => onChangeCallOrder(keys.map((key) => presetRows.find((row) => row.key === key)!.name)),
  });
  const openPreset = (
    preset: SettingsPayload["model_presets"][number],
    rowKey: string,
  ) => {
    if (preset === presetPreview?.preset) return;
    onSelectConfiguration(preset.name);
    setForm((prev) => ({
      ...prev,
      modelPreset: preset.name,
      description: preset.description ?? "",
      model: preset.model,
      provider: preset.provider,
      maxTokens: preset.max_tokens,
      contextWindowTokens: normalizeContextWindowTokens(preset.context_window_tokens),
      temperature: preset.temperature,
      reasoningEffort: preset.reasoning_effort ?? "",
      codexFastMode: preset.codex_fast_mode ?? null,
      supportsImages: preset.supports_images ?? true,
      api: preset.api ?? null,
      extraHeaders: providerJsonValue(preset.extra_headers),
      extraQuery: providerJsonValue(preset.extra_query),
      extraBody: providerJsonValue(preset.extra_body),
    }));
    setEditorRowKey(rowKey);
    setEditorOpen(true);
  };
  const selectPreset = async (
    preset: SettingsPayload["model_presets"][number],
    rowKey: string,
  ) => {
    editorTriggerRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    if (edits.needsCompletion() && !(await edits.commit())) return;
    if (!creating && selectedPreset?.name === preset.name && activeEditorRowKey === rowKey) {
      setEditorOpen((open) => !open);
    } else {
      openPreset(preset, rowKey);
    }
  };

  useEffect(() => {
    if (openedImagePreset.current === imageInputPreset) return;
    const row = presetRows.find(({ name }) => name === imageInputPreset);
    openedImagePreset.current = imageInputPreset;
    if (!row?.preset) return;
    focusImageInput.current = true;
    openPreset(row.preset, row.key);
  });

  const moveCallOrderItem = (index: number, offset: -1 | 1) => {
    if (callOrderBusy) return;
    const nextIndex = index + offset;
    if (nextIndex < 0 || nextIndex >= callOrder.length) return;
    const next = [...callOrder];
    [next[index], next[nextIndex]] = [next[nextIndex], next[index]];
    onChangeCallOrder(next);
  };

  const removeCallOrderItem = (index: number) => {
    if (callOrderBusy || callOrder.length <= 1) return;
    onChangeCallOrder(callOrder.filter((_, itemIndex) => itemIndex !== index));
  };

  const renderPresetEditor = () => (
    <div
      id="model-preset-editor"
      data-testid="model-preset-editor"
      className="space-y-1 pb-4 [&_.settings-row>div:first-child]:pl-3"
    >
      <SettingsRow
        title={tx("settings.models.presetName", "Preset name")}
        description={tx(
          "settings.models.presetNameHelp",
          "Used everywhere, including /model commands. Names must be unique.",
        )}
      >
        <div
          className={cn(
            "w-full motion-reduce:animate-none",
            presetNameError && "animate-[preset-name-shake_180ms_ease-in-out]",
          )}
        >
          <Input
            ref={presetNameInputRef}
            autoFocus={creating}
            aria-label={tx("settings.models.presetName", "Preset name")}
            aria-invalid={Boolean(presetNameError)}
            aria-describedby={presetNameError ? "model-preset-name-error" : undefined}
            value={form.modelPreset}
            placeholder={tx("settings.models.presetNamePlaceholder", "e.g. Fast writing")}
            onChange={(event) => {
              suggestedPresetNameRef.current = null;
              onClearPresetNameError();
              setForm((prev) => ({ ...prev, modelPreset: event.target.value }));
            }}
            className={cn(
              "h-9 rounded-full text-[13px]",
              presetNameError &&
                "border-destructive/70 focus-visible:border-destructive focus-visible:ring-destructive/25",
            )}
          />
          <AnimatedPresencePanel open={Boolean(presetNameError)}>
            <p
              id="model-preset-name-error"
              role="alert"
              className="mt-1.5 px-1 text-[12px] leading-4 text-destructive"
            >
              {presetNameError}
            </p>
          </AnimatedPresencePanel>
        </div>
      </SettingsRow>
      <SettingsRow
        title={t("settings.models.presetDescription")}
        description={t("settings.models.presetDescriptionHelp")}
      >
        <Textarea
          aria-label={t("settings.models.presetDescription")}
          aria-describedby="model-preset-description-help"
          value={form.description}
          rows={2}
          onChange={(event) => setForm((prev) => ({ ...prev, description: event.target.value }))}
          className="text-[13px]"
        />
        <span id="model-preset-description-help" className="sr-only">
          {t("settings.models.presetDescriptionHelp")}
        </span>
      </SettingsRow>
      <SettingsRow title={t("settings.rows.provider")}>
        <ProviderPicker
          providers={providerOptions}
          value={providerValue}
          emptyLabel={t("settings.byok.noConfiguredProviders")}
          showProviderLogos={showBrandLogos}
          onAddProvider={(trigger) => onAddProvider(trigger, selectProvider)}
          onConfigureProvider={selectedProvider ? onConfigureProvider : undefined}
          onChange={selectProvider}
        />
      </SettingsRow>
      <AnimatedPresencePanel open={Boolean(selectedProviderNeedsSignIn)}>
        <SettingsRow
          title={tx("settings.oauth.signInRequired", "Sign in required")}
          description={tx(
            "settings.oauth.signInBeforeSaving",
            "Sign in before saving this provider in the preset.",
          )}
        >
          <Button
            size="sm"
            variant="outline"
            onClick={() => selectedProvider && onProviderOAuthLogin(selectedProvider.name)}
            disabled={!selectedProvider?.oauth_login_supported || selectedProviderSigningIn}
            className="rounded-full"
          >
            {selectedProviderSigningIn ? (
              <LoadingRing className="mr-1.5 h-3.5 w-3.5" />
            ) : null}
            {selectedProviderSigningIn
              ? tx("settings.oauth.signingIn", "Signing in...")
              : tx("settings.oauth.signIn", "Sign in")}
          </Button>
        </SettingsRow>
      </AnimatedPresencePanel>
      <SettingsRow title={t("settings.rows.model")}>
        <ModelIdPicker
          token={token}
          settings={settings}
          provider={form.provider}
          value={form.model}
          showProviderLogos={showBrandLogos}
          onProviderOAuthLogin={onProviderOAuthLogin}
          providerSigningIn={selectedProviderSigningIn}
          onChange={(model, info) => {
            edits.complete();
            const contextWindow = info?.context_window;
            const maxOutputTokens = info?.max_output_tokens;
            const initializeContext = creating && !presetContextInitializedRef.current
              && typeof contextWindow === "number" && Number.isSafeInteger(contextWindow) && contextWindow > 0;
            if (creating) presetContextInitializedRef.current = true;
            const canSuggestName =
              creating &&
              (!form.modelPreset.trim() || form.modelPreset === suggestedPresetNameRef.current);
            const suggestion = canSuggestName
              ? suggestedPresetName(model, settings.model_presets)
              : "";
            if (canSuggestName) suggestedPresetNameRef.current = suggestion;
            setForm((prev) => ({
              ...prev,
              model,
              contextWindowTokens: initializeContext ? contextWindow : prev.contextWindowTokens,
              maxTokens: creating && !presetMaxTokensEditedRef.current
                && typeof maxOutputTokens === "number" && Number.isSafeInteger(maxOutputTokens) && maxOutputTokens > 0
                ? Math.min(prev.maxTokens, maxOutputTokens) : prev.maxTokens,
              api: model === prev.model ? prev.api : null,
              codexFastMode: prev.codexFastMode === "ultrafast" && model !== prev.model && !supportsUltrafast(model)
                ? null : prev.codexFastMode,
              modelPreset: canSuggestName ? suggestion : prev.modelPreset,
            }));
          }}
        />
      </SettingsRow>
      <SettingsRow
        title={t("settings.models.imageInput")}
        description={t("settings.models.imageInputHelp")}
      >
        <ToggleButton
          ref={imageInputRef}
          checked={form.supportsImages}
          label={t("settings.models.imageInput")}
          disabled={saving || creatingSaving}
          onChange={(supportsImages) => {
            edits.complete();
            setForm((prev) => ({ ...prev, supportsImages }));
          }}
        />
      </SettingsRow>
      <SettingsRow title={tx("settings.models.reasoningEffort", "Reasoning effort")}>
        <ReasoningEffortPicker
          onSelect={edits.complete}
          token={token}
          provider={selectedProvider ?? settings.providers.find((provider) => provider.name === selectedPreset?.resolved_provider)}
          model={form.model}
          savedValues={form.model === selectedPreset?.model && form.provider === selectedPreset.provider
            ? selectedPreset.reasoning_effort_values : undefined}
          value={form.reasoningEffort}
          onChange={(reasoningEffort) => setForm((prev) => ({ ...prev, reasoningEffort }))}
        />
      </SettingsRow>
      <AnimatedPresencePanel open={Boolean(supportsCodexSpeed)}>
        <SettingsRow
          title={t("thread.composer.modelOptions.codexFast")}
          description={t("settings.providers.capabilityFastModeHelp")}
        >
          <CodexSpeedControl
            value={shownSpeed}
            ultrafastSupported={supportsUltrafast(form.model) || savedSpeed?.ultrafast_supported}
            onChange={(codexFastMode) => {
              edits.complete();
              setForm((prev) => ({ ...prev, codexFastMode }));
            }}
          />
        </SettingsRow>
      </AnimatedPresencePanel>
      <Dialog open={advancedOpen} onOpenChange={(open) => {
        if (!open && !creating && edits.needsCompletion()) {
          void edits.commit().then((saved) => { if (saved) setAdvancedOpen(false); });
        } else setAdvancedOpen(open);
      }}>
        <DialogTrigger asChild>
          <button
            type="button"
            className="settings-disclosure-row w-full text-left transition-colors settings-hover"
          >
            <span className="min-w-0 pl-3">
              <span className="block text-[14px] font-medium text-foreground">
                {tx("settings.models.advancedOptions", "Advanced options")}
              </span>
              <span className="mt-0.5 flex flex-wrap gap-x-3 text-[12px] tabular-nums text-muted-foreground">
                <span>{tx("settings.models.contextSummary", "Context {{context}}", {
                  context: Number.isFinite(form.contextWindowTokens) ? formatModelContextWindow(form.contextWindowTokens) : "-",
                })}</span>{" "}
                <span>{tx("settings.models.outputSummary", "Max {{max}} tokens", {
                  max: Number.isFinite(form.maxTokens) ? formatContextWindow(form.maxTokens) : "-",
                })}</span>
              </span>
            </span>
            <span className="settings-control">
              <span className="control-layout justify-end border-transparent">
                <Pencil className="h-4 w-4 text-muted-foreground" aria-hidden />
              </span>
            </span>
          </button>
        </DialogTrigger>
        <DialogContent aria-describedby={undefined}
          className="max-h-[85dvh] w-[min(calc(100vw-2rem),40rem)] max-w-none gap-0 overflow-y-auto p-0">
          <DialogHeader className="px-6 pb-2 pt-6 pr-12 text-left">
            <DialogTitle>{tx("settings.models.advancedOptions", "Advanced options")}</DialogTitle>
          </DialogHeader>
          <div className="settings-grid !px-0 pb-4 [&_.settings-row>div:first-child]:pl-3">
            <ModelAPIControl
              provider={selectedProvider ?? settings.providers.find(
                (provider) => provider.name === (resolvedAutomaticAPI?.provider ?? selectedPreset?.resolved_provider),
              )}
              automaticAPI={resolvedAutomaticAPI?.api}
              value={form.api}
              onChange={(api) => setForm((prev) => ({ ...prev, api }))}
            />
            <ModelAdvancedFields
              maxTokens={form.maxTokens}
              contextWindowTokens={form.contextWindowTokens}
              temperature={form.temperature}
              onChange={(value) => {
                if (creating && value.contextWindowTokens !== undefined) presetContextInitializedRef.current = true;
                if (creating && value.maxTokens !== undefined) presetMaxTokensEditedRef.current = true;
                setForm((prev) => ({ ...prev, ...value }));
              }}
            />
            {settings.model_request_overrides_supported && (
              <div className="settings-list-inset space-y-3 py-3">
                <p className="text-[13px] text-muted-foreground">{t("settings.models.requestOverridesHint")}</p>
                <ProviderParameterFields
                  inherit
                  draft={creating}
                  disabled={saving || (!creating && dirty)}
                  onSave={creating ? undefined : onSaveRequestSettings}
                  fields={(selectedProvider ?? settings.providers.find(
                    (provider) => provider.name === (resolvedAutomaticAPI?.provider ?? selectedPreset?.resolved_provider),
                  ))?.advanced_fields ?? []}
                  form={form}
                  onChange={(value) => setForm((prev) => ({ ...prev, ...value }))}
                />
              </div>
            )}
          </div>
          <AnimatedPresencePanel open={Boolean(error)}>
            <p role="alert" className="settings-list-inset pb-4 text-[13px] text-destructive">{error}</p>
          </AnimatedPresencePanel>
        </DialogContent>
      </Dialog>
      <div className="settings-list-inset flex min-h-[58px] flex-col gap-3 py-3 sm:flex-row sm:items-center sm:justify-between">
        {creating ? (
          <Button
            size="sm"
            variant="ghost"
            className="self-start rounded-full text-muted-foreground"
            disabled={creatingSaving}
            onClick={() => {
              setEditorOpen(false);
              onCancelCreate();
            }}
          >
            {tx("settings.actions.cancel", "Cancel")}
          </Button>
        ) : selectedPreset ? (
          <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
            <HoverHint
              enabled={selectedPresetReferenced}
              content={tx("settings.models.removeBeforeDelete", "Cannot delete the primary model")}
            >
              <span className="inline-flex">
                <RemoveActionButton
                  disabled={selectedPresetReferenced || saving || orderSaving}
                  aria-describedby={
                    selectedPresetReferenced ? "model-preset-delete-hint" : undefined
                  }
                  onClick={() => onDeleteConfiguration(selectedPreset, () => {
                    setEditorOpen(false);
                    setEditorRowKey(null);
                  })}
                >
                  {tx("settings.actions.delete", "Delete")}
                </RemoveActionButton>
              </span>
            </HoverHint>
            {selectedPresetReferenced ? (
              <span
                id="model-preset-delete-hint"
                className="sr-only"
              >
                {tx(
                  "settings.models.removeBeforeDelete",
                  "Cannot delete the primary model",
                )}
              </span>
            ) : null}
          </div>
        ) : null}
        <div className="flex flex-wrap items-center justify-end gap-3">
          <SettingsSaveButton
            size="sm"
            variant="outline"
            className="rounded-full"
            disabled={saving || orderSaving || creatingSaving}
            reason={presetNameError || (!creating && !dirty ? t("common.noChanges", "No changes to save.")
              : !selectedProviderConfigured ? t("settings.models.providerSetupRequired")
              : modelFieldsMissing && t("settings.models.checkPresetFields", "Check the preset name, provider, model, token limits, and temperature."))}
            onSave={async () => {
              const saved = await onSave();
              if (creating && saved) {
                setEditorOpen(false);
                setEditorRowKey(null);
              }
            }}
          >
            {saving || creatingSaving
              ? tx("settings.actions.saving", "Saving...")
              : tx("settings.actions.savePreset", "Save")}
          </SettingsSaveButton>
        </div>
      </div>
    </div>
  );

  const showMigration = !settings.model_call_order_editable
    && settings.model_configuration_migratable !== false;
  const openNewPreset = (trigger: HTMLElement) => {
    editorTriggerRef.current = trigger;
    setEditorRowKey(null);
    setEditorOpen(true);
    onBeginCreate();
  };

  return (
    <div className="settings-stack">
      <section>
        <SettingsSectionTitle>{t("settings.models.presets")}</SettingsSectionTitle>
        {showMigration ? (
          <SettingsGroup>
            <div className="flex flex-col gap-4 px-4 py-4 sm:flex-row sm:items-center sm:justify-between sm:px-5">
              <div className="flex min-w-0 items-start gap-3">
                <span className="grid h-9 w-9 shrink-0 place-items-center rounded-control bg-muted text-muted-foreground">
                  <ListOrdered className="h-4 w-4" aria-hidden />
                </span>
                <div className="min-w-0">
                  <p className="text-[14px] font-medium text-foreground">
                    {tx("settings.models.convertTitle", "Convert the current model setup")}
                  </p>
                  <p className="mt-0.5 max-w-[34rem] text-[12px] leading-5 text-muted-foreground">
                    {tx(
                      "settings.models.convertHelp",
                      "Turn the existing primary and fallback models into presets so their order can be managed here.",
                    )}
                  </p>
                </div>
              </div>
              <Button
                size="sm"
                variant="outline"
                className="shrink-0 rounded-full"
                disabled={migrationSaving}
                onClick={onMigrate}
              >
                {migrationSaving ? (
                  <LoadingRing className="mr-1.5 h-3.5 w-3.5" />
                ) : null}
                {migrationSaving
                  ? tx("settings.models.converting", "Converting...")
                  : tx("settings.models.convertAction", "Convert to presets")}
              </Button>
            </div>
          </SettingsGroup>
        ) : presetRows.length ? (
          <div ref={presetDrag.listRef} {...presetDrag.listProps} className="flex flex-col"
            role="list" aria-label={t("settings.models.callOrder")}>
            {callOrder.length > 0 && presetRows.length > 1 ? (
              <div role="presentation" className="order-1 mt-6">
                <SettingsSectionTitle>{t("settings.models.otherPresets")}</SettingsSectionTitle>
              </div>
            ) : null}
            {/* Keep card nodes stable while previewing their order. */}
            {presetRows.map(({ key, name, preset }, rowIndex) => {
              const orderIndex = presetDrag.previewKeys.indexOf(key);
              const ordered = orderIndex >= 0;
              const primary = orderIndex === 0;
              const provider = preset ? modelPresetProviderKey(preset, settings) : "";
              const presetConfigured = preset
                ? settingsProviderConfigured(settings, preset.provider, preset.resolved_provider)
                : true;
              const isDragging = key === presetDrag.draggedKey;
              const isSelected = editorOpen && !creating && activeEditorRowKey === key
                && selectedPreset?.name === name;
              return (
                <div key={key} role="listitem" data-call-order-index={orderIndex} data-preset-sort-key={key}
                  style={{ order: (ordered ? orderIndex : rowIndex) * 2 }} className={cn(!primary && "mb-2")}>
                  <div data-preset-sort-surface={key}
                    className={cn("relative origin-top-left rounded-panel", isDragging && "z-10 shadow-md ring-1 ring-border/50")}>
                    <SettingsGroup>
                      <div
                        tabIndex={ordered ? 0 : -1}
                        onDragStart={(event) => event.preventDefault()}
                        aria-label={ordered ? `${name}. ${t("settings.models.dragToReorder")}` : name}
                        data-testid={`model-call-order-row-${name}`}
                        onPointerDown={(event) => {
                          presetDrag.start(event, key);
                        }}
                        onKeyDown={(event) => {
                          if (event.currentTarget !== event.target) return;
                          if (ordered && event.key === "ArrowUp") {
                            event.preventDefault();
                            moveCallOrderItem(orderIndex, -1);
                          } else if (ordered && event.key === "ArrowDown") {
                            event.preventDefault();
                            moveCallOrderItem(orderIndex, 1);
                          } else if ((event.key === "Enter" || event.key === " ") && preset) {
                            event.preventDefault();
                            selectPreset(preset, key);
                          }
                        }}
                        className={cn(
                          "settings-list-inset group relative grid grid-cols-[auto_minmax(0,1fr)_auto_auto_auto] items-center gap-x-3 select-none outline-none transition-colors [transition-duration:240ms] motion-reduce:transition-none",
                          primary ? "py-5 [--preset-title-size:1.375rem] sm:py-6 sm:[--preset-title-size:1.625rem]" : "py-4",
                          ordered && (callOrderBusy ? "cursor-wait" : "cursor-grab active:cursor-grabbing"),
                          !isDragging && "settings-hover",
                          isSelected && "bg-muted/45",
                          "focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
                        )}
                      >
                        <div className="contents">
                          <TruncatedLabelsHint>
                          <button
                            type="button"
                            aria-pressed={selectedPreset?.name === name}
                            aria-haspopup="dialog"
                            disabled={!preset}
                            onClick={() => preset && selectPreset(preset, key)}
                            className="col-span-2 grid min-w-0 grid-cols-subgrid items-center rounded-control text-left outline-none focus-visible:ring-2 focus-visible:ring-ring"
                          >
                            {presetConfigured ? (
                              <span className={cn("relative aspect-square min-w-8", primary ? "w-[calc(var(--preset-title-size)*1.375+1.5rem)]" : "h-8")}>
                                <span className="absolute inset-0">
                                  <ProviderIcon provider={provider} showBrandLogos={showBrandLogos} fill />
                                </span>
                              </span>
                            ) : (
                              <span className="grid h-8 w-8 shrink-0 place-items-center">
                                <ProviderPickerIcon provider={provider} showBrandLogos={showBrandLogos} unconfigured />
                              </span>
                            )}
                            <span className="min-w-0 flex-1">
                              <span className="flex min-w-0 items-center gap-x-2">
                                <span className={cn("min-w-0 truncate font-medium text-foreground",
                                  primary ? "text-[length:var(--preset-title-size)] leading-snug tracking-tight" : "text-[14px]")}>{name}</span>
                                {motionAllowed ? (
                                  <AnimatePresence mode="popLayout" initial={false}>
                                    {primary ? (
                                      <motion.span
                                        key="primary"
                                        initial={{ opacity: 0, scale: 0.96, filter: "blur(3px)" }}
                                        animate={{ opacity: 1, scale: 1, filter: "blur(0px)" }}
                                        exit={{ opacity: 0, scale: 0.96, filter: "blur(3px)" }}
                                        transition={BLUR_MORPH_TRANSITION}
                                        className="shrink-0 whitespace-nowrap"
                                      >
                                        <StatusPill tone="success">{t("settings.models.primary")}</StatusPill>
                                      </motion.span>
                                    ) : !ordered ? (
                                      <motion.span
                                        key="disabled"
                                        initial={{ opacity: 0, scale: 0.96, filter: "blur(3px)" }}
                                        animate={{ opacity: 1, scale: 1, filter: "blur(0px)" }}
                                        exit={{ opacity: 0, scale: 0.96, filter: "blur(3px)" }}
                                        transition={BLUR_MORPH_TRANSITION}
                                        className="shrink-0 text-[11px] leading-5 text-muted-foreground"
                                      >
                                        {t("settings.models.disabled")}
                                      </motion.span>
                                    ) : null}
                                  </AnimatePresence>
                                ) : primary ? (
                                  <span className="shrink-0 whitespace-nowrap"><StatusPill tone="success">{t("settings.models.primary")}</StatusPill></span>
                                ) : !ordered ? (
                                  <span className="text-[11px] leading-5 text-muted-foreground">
                                    {t("settings.models.disabled")}
                                  </span>
                                ) : null}
                              </span>
                              {preset?.description?.trim() ? (
                                <span className="mt-1 block min-w-0 truncate text-[12px] text-muted-foreground">
                                  {preset.description}
                                </span>
                              ) : null}
                              {preset ? (
                                <span className={cn("mt-1 flex min-w-0 items-baseline gap-2 text-muted-foreground", primary ? "text-[13px] leading-5" : "text-[12px]")}>
                                  <span className="min-w-0 truncate">{preset.model}</span>
                                  <span className="max-w-[75%] shrink-0 truncate whitespace-pre">{formatModelContextWindow(preset.context_window_tokens)}{"  "}{preset.reasoning_effort || t("settings.values.default")}</span>
                                </span>
                              ) : null}
                            </span>
                          </button>
                          </TruncatedLabelsHint>
                          <Button type="button" variant="link" size="sm"
                            className="[@media(pointer:coarse)]:min-h-12 [@media(pointer:coarse)]:min-w-12 h-auto px-0 text-[13px] font-normal text-muted-foreground hover:text-foreground hover:no-underline"
                            disabled={!preset}
                            onClick={() => preset && selectPreset(preset, key)}>
                            <span className="sr-only sm:not-sr-only">{t("settings.configure")}</span>
                            <Pencil className="h-4 w-4 sm:hidden" aria-hidden />
                          </Button>
                          {ordered ? (
                            <GripVertical
                              className="h-4 w-4 shrink-0 touch-none text-muted-foreground/40 transition-colors group-hover:text-muted-foreground"
                              aria-hidden
                            />
                          ) : (
                            <span className="h-4 w-4 shrink-0" aria-hidden />
                          )}
                          <ToggleButton
                            checked={ordered}
                            label={t(ordered ? "settings.models.removeFromOrder" : "settings.models.addToOrder")}
                            disabled={callOrderBusy || (ordered && callOrder.length <= 1)}
                            onChange={() => {
                              if (ordered) removeCallOrderItem(orderIndex);
                              else if (preset) onChangeCallOrder([...callOrder, preset.name]);
                            }}
                          />
                        </div>
                        {!presetConfigured ? (
                          <p className="col-[2/-1] mt-1 text-[11px] font-medium text-amber-700 dark:text-amber-300">
                            {t("settings.models.providerSetupRequired")}
                          </p>
                        ) : null}
                      </div>
                    </SettingsGroup>
                  </div>
                </div>
              );
            })}
          </div>
        ) : (
          <SettingsGroup>
            <button
              type="button"
              disabled={callOrderBusy}
              aria-label={tx("settings.models.newPreset", "New preset")}
              onClick={(event) => openNewPreset(event.currentTarget)}
              className="settings-list-inset group flex w-full items-center gap-4 py-7 text-left transition-colors settings-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-50"
            >
              <span className="grid h-12 w-12 shrink-0 place-items-center rounded-2xl border border-dashed border-border/80 bg-muted/40 text-muted-foreground transition-colors group-hover:border-foreground/30 group-hover:bg-muted/70 group-hover:text-foreground">
                <Plus className="h-5 w-5" aria-hidden />
              </span>
              <span className="min-w-0 flex-1">
                <span className="block text-[15px] font-medium text-foreground">
                  {tx("settings.models.newPreset", "New preset")}
                </span>
                <span className="mt-1 block text-[13px] leading-5 text-muted-foreground">
                  {t("settings.models.newPresetHelp")}
                </span>
              </span>
              <ChevronRight
                className="h-4 w-4 shrink-0 text-muted-foreground/60 transition-transform duration-150 group-hover:translate-x-0.5 group-hover:text-foreground motion-reduce:transition-none"
                aria-hidden
              />
            </button>
          </SettingsGroup>
        )}
        <div className="settings-footer flex flex-wrap justify-end gap-2">
          <AnimatedPresencePanel open={orderSaving} className="order-last w-full">
            <span role="status" className="block w-full text-[12px] text-muted-foreground">
              <SettingsStatusMessage>
                <span className="inline-flex items-center gap-1.5">
                  <LoadingRing className="h-3.5 w-3.5" />
                  {t("settings.actions.saving")}
                </span>
              </SettingsStatusMessage>
            </span>
          </AnimatedPresencePanel>
          {!showMigration && presetRows.length > 0 ? (
            <Button
              type="button"
              variant="link"
              size="sm"
              className="mr-auto h-11 gap-2 text-[13px] font-normal text-muted-foreground hover:font-semibold hover:text-orange-700 hover:no-underline dark:hover:text-orange-400 sm:h-9"
              disabled={callOrderBusy}
              onClick={(event) => openNewPreset(event.currentTarget)}
            >
              {tx("settings.models.newPreset", "New preset")}
            </Button>
          ) : null}
          <Button type="button" variant="link" size="sm"
            className="h-11 shrink-0 text-[13px] font-normal text-muted-foreground hover:font-semibold hover:text-orange-700 hover:no-underline dark:hover:text-orange-400 sm:h-9"
            onClick={(event) => onManageProviders(event.currentTarget)}>
            {t("settings.providers.manageProviders")}
          </Button>
        </div>
      </section>
      <Dialog open={editorOpen && (creating || selectedPreset !== null)} onOpenChange={(open) => {
        if (!open && !creating && edits.needsCompletion()) {
          void edits.commit().then((saved) => { if (saved) setEditorOpen(false); });
        } else {
          setEditorOpen(open);
          if (!open && creating) onCancelCreate();
        }
      }}>
        <DialogContent aria-describedby={undefined}
          onChangeCapture={edits.onChangeCapture} onFocusCapture={edits.onFocusCapture}
          onBlurCapture={edits.onBlurCapture}
          className="relative max-h-[85dvh] w-[min(calc(100vw-2rem),40rem)] max-w-none gap-0 overflow-y-auto p-0"
          onOpenAutoFocus={focusImageInput.current ? (event) => {
            focusImageInput.current = false;
            event.preventDefault();
            imageInputRef.current?.focus();
          } : undefined}
          onCloseAutoFocus={(event) => {
            event.preventDefault();
            editorTriggerRef.current?.focus();
          }}>
          <DialogTitle className="sr-only">
            {creating ? tx("settings.models.newPreset", "New model preset") : selectedPreset?.name}
          </DialogTitle>
          <div className="settings-grid !px-0 pt-8">{renderPresetEditor()}</div>
          <AnimatedPresencePanel open={Boolean(error && !advancedOpen)}>
            <p role="alert" className="settings-list-inset pb-4 text-[13px] text-destructive">{error}</p>
          </AnimatedPresencePanel>
        </DialogContent>
      </Dialog>
    </div>
  );
}

function ModelAdvancedFields({
  maxTokens,
  contextWindowTokens,
  temperature,
  onChange,
}: {
  maxTokens: number;
  contextWindowTokens: number;
  temperature: number;
  onChange: (
    value: Partial<
      Pick<
        AgentSettingsDraft,
        "maxTokens" | "contextWindowTokens" | "temperature"
      >
    >,
  ) => void;
}) {
  const { t } = useTranslation();
  const tx = (key: string, fallback: string) => t(key, { defaultValue: fallback });
  const [temperatureDraft, setTemperatureDraft] = useState<{ text: string; value: number } | null>(null);
  return (
    <>
      <ModelTokenBudgetRow
        label={tx("settings.models.maxTokens", "Max output tokens")}
        value={maxTokens}
        onChange={(value) => onChange({ maxTokens: value })}
      />
      <SettingsRow title={tx("settings.models.temperature", "Temperature")}>
        <Input
          aria-label={tx("settings.models.temperature", "Temperature")}
          type="number"
          min={0}
          max={2}
          step={0.1}
          value={temperatureDraft && Object.is(temperatureDraft.value, temperature) ? temperatureDraft.text : temperature}
          aria-invalid={!Number.isFinite(temperature) || temperature < 0 || temperature > 2}
          onChange={(event) => {
            const text = event.target.value;
            const value = text.trim() ? Number(text) : Number.NaN;
            setTemperatureDraft({ text, value });
            onChange({ temperature: value });
          }}
          className="h-9 text-[13px]"
        />
      </SettingsRow>
      <ModelTokenBudgetRow
        label={tx("settings.rows.contextWindow", "Context window")}
        value={contextWindowTokens}
        onChange={(value) => onChange({ contextWindowTokens: value })}
      />
    </>
  );
}

function ModelTokenBudgetRow({ label, value, onChange }: {
  label: string;
  value: number;
  onChange: (value: number) => void;
}) {
  const { t } = useTranslation();
  const [draft, setDraft] = useState<{ text: string; tokens: number } | null>(null);
  const hintId = useId();
  const valid = Number.isSafeInteger(value) && value > 0;
  const hint = valid
    ? t("settings.models.contextWindowHint", { tokens: value.toLocaleString() })
    : t("settings.models.contextWindowError");
  return (
    <SettingsRow title={label} description={valid ? hint : undefined}>
      <div className="w-full">
        <Input
          aria-label={label}
          type="text"
          autoCapitalize="none"
          spellCheck={false}
          required
          value={draft && Object.is(draft.tokens, value) ? draft.text : formatContextWindowInput(value)}
          onChange={(event) => {
            const text = event.target.value;
            const tokens = parseContextWindowTokens(text);
            setDraft({ text, tokens });
            onChange(tokens);
          }}
          aria-invalid={!valid}
          aria-describedby={hintId}
          className="h-9 text-[13px]"
        />
        <p id={hintId} className={valid ? "sr-only" : "mt-1.5 px-3 text-[12px] text-destructive"}>
          {hint}
        </p>
      </div>
    </SettingsRow>
  );
}

function uniqueProviders(
  providers: SettingsPayload["providers"],
): SettingsPayload["providers"] {
  const seen = new Set<string>();
  return providers.filter((provider) => {
    if (seen.has(provider.name)) return false;
    seen.add(provider.name);
    return true;
  });
}

function modelPresetProviderKey(
  preset: SettingsPayload["model_presets"][number],
  settings: SettingsPayload,
): string {
  if (preset.provider === "auto") {
    return (
      preset.resolved_provider ||
      settings.agent.resolved_provider ||
      settings.agent.provider ||
      preset.provider
    );
  }
  return preset.provider;
}
