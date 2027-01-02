import { Fragment, useCallback, useEffect, useId, useLayoutEffect, useRef, useState, type KeyboardEvent, type MouseEvent } from "react";
import { useTranslation } from "react-i18next";
import { AnimatePresence, m } from "motion/react";
import { ChevronDown, ChevronRight, ChevronUp, GripVertical, ListOrdered, Pencil, Plus } from "@/icons";
import { ProviderIcon } from "@/components/settings/shared/ProviderIcon";
import { RemoveActionButton } from "@/components/settings/shared/RemoveActionButton";
import { SettingsSaveButton } from "@/components/settings/shared/SettingsSaveButton";
import { useUnsavedDialogGuard } from "@/components/settings/shared/useUnsavedDialogGuard";
import type { EditCompletion } from "@/components/settings/shared/useEditCompletion";
import {
  ModelIdPicker, ProviderPicker, ProviderPickerIcon, formatContextWindow, formatContextWindowInput,
  parseContextWindowTokens, formatModelContextWindow, settingsProviderConfigured,
} from "@/components/settings/shared/ModelControls";
import {
  SettingsGroup, SettingsRow, SettingsSectionTitle, SettingsStatusMessage, StatusPill,
} from "@/components/settings/shared/SettingsControls";
import { Button } from "@/components/ui/button";
import { CodexSpeedControl } from "@/components/ui/codex-speed-control";
import {
  Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle, DialogTrigger,
} from "@/components/ui/dialog";
import { floatingItemClassName, floatingItemFocusClassName } from "@/components/ui/floating-surface";
import { HoverHint } from "@/components/ui/hover-hint";
import { Input } from "@/components/ui/input";
import { LoadingRing } from "@/components/ui/loading-ring";
import { BLUR_MORPH_TRANSITION } from "@/components/ui/motion-presets";
import { AnimatedPresencePanel, useMotionAllowed } from "@/components/ui/motion-primitives";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { ToggleButton } from "@/components/ui/toggle-button";
import { TruncatedLabelsHint } from "@/components/ui/truncated-text-tooltip";
import { useProviderModelCatalog } from "@/hooks/useProviderModelCatalog";
import { codexModelKey, codexUltrafastSupported } from "@/lib/provider-model-catalog";
import { cn } from "@/lib/utils";
import type { ProviderModelsPayload, SettingsPayload } from "@/lib/types";
import { suggestedPresetName } from "../../../../../packages/client-events/provider-catalog";
import { ModelAPIControl } from "./ModelAPIControl";
import { ProviderParameterFields } from "./ProviderParameterFields";
import { ReasoningEffortPicker } from "./ReasoningEffortPicker";
import { parseProviderObject, type ProviderRow } from "./providerForm";
import { validatePresetName } from "./presetValidation";
import {
  advancedDraft, draftDirty, positiveTokens, presetDraft, providerDefaults, validBudgets, validTemperature,
  type AgentSettingsDraft, type Preset,
} from "./presetForm";
import { useAutomaticModelAPI } from "./useAutomaticModelAPI";
import { useModelPresetDrag } from "./useModelPresetDrag";
import type { ModelSettingsState } from "./useModelSettingsState";
import type { useModelSettingsActions } from "./useModelSettingsActions";
import "./preset-name.css";

export { agentDraftFromPayload, modelDraftDirty } from "./presetForm";

const spinner = <LoadingRing className="mr-1.5 h-3.5 w-3.5" />;
const outlineButton = { size: "sm", variant: "outline", className: "rounded-full" } as const;
const invalidInput = "border-destructive/70 focus-visible:border-destructive focus-visible:ring-destructive/25";

function presetError(message?: string | null, className = "mt-1.5 px-1 text-[12px] leading-4", id?: string) {
  return (
    <AnimatedPresencePanel open={!!message}>
      <p id={id} role="alert" className={cn(className, "text-destructive")}>{message}</p>
    </AnimatedPresencePanel>
  );
}

export function ModelPresetDeleteDialog({ preset, deleting, error, onOpenChange, onConfirm }: {
  preset: Preset | null;
  deleting: boolean;
  error?: string | null;
  onOpenChange: (open: boolean) => void;
  onConfirm: () => void;
}) {
  const { t } = useTranslation();
  return (
    <Dialog open={preset !== null} onOpenChange={open => { if (open || !deleting) onOpenChange(open); }}>
      <DialogContent showCloseButton={!deleting} className="max-w-[440px]">
        <DialogHeader className="text-left">
          <DialogTitle>{t("settings.models.deletePresetTitle")}</DialogTitle>
          <DialogDescription className="leading-5">
            {t("settings.models.deletePresetHelp", { name: preset?.name ?? "" })}
          </DialogDescription>
        </DialogHeader>
        {presetError(error, "break-words text-sm")}
        <DialogFooter>
          <Button type="button" variant="ghost" disabled={deleting} onClick={() => onOpenChange(false)}>
            {t("settings.actions.cancel")}
          </Button>
          <Button type="button" variant="destructive" disabled={deleting} onClick={onConfirm}>
            {deleting && spinner}
            {t(deleting ? "settings.actions.deleting" : "settings.actions.delete")}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

interface ModelProps {
  modelState: ModelSettingsState;
  modelActions: ReturnType<typeof useModelSettingsActions>;
  editCompletion: EditCompletion;
  token: string;
  imageInputPreset?: string;
  error?: string | null;
  settings: SettingsPayload;
  dirty: boolean;
  onAddProvider: (trigger: HTMLButtonElement | null, onAdded: (provider: string) => void) => void;
  onConfigureProvider: (provider: string, trigger: HTMLButtonElement | null) => void;
  onManageProviders: (trigger: HTMLButtonElement) => void;
  onDeleteConfiguration: (preset: Preset, onDeleted: () => void) => void;
}

function presetList(settings: SettingsPayload, state: ModelSettingsState) {
  const { modelCallOrder: order, presetPreview } = state;
  const named = settings.model_presets.filter(preset => !preset.is_default);
  const byName = new Map(named.map(preset => [preset.name, preset]));
  // The editor stays bound to the saved preset while the list previews a rename or removal.
  const selectedPreset = byName.get(state.modelPresetEditingName);
  let visibleOrder = order;
  if (presetPreview) {
    const { previousName, preset } = presetPreview;
    if (previousName) byName.delete(previousName);
    if (preset) byName.set(preset.name, preset);
    visibleOrder = previousName === null && preset && !order.includes(preset.name)
      ? [...order, preset.name]
      : order.flatMap(name => name !== previousName ? [name] : preset ? [preset.name] : []);
  }
  const occurrences = new Map<string, number>();
  const rows = visibleOrder.map(name => {
    const occurrence = occurrences.get(name) ?? 0;
    occurrences.set(name, occurrence + 1);
    return { key: `ordered:${name}:${occurrence}`, name, preset: byName.get(name) };
  });
  for (const [name, preset] of byName) {
    if (!occurrences.has(name)) rows.push({ key: `disabled:${name}`, name, preset });
  }
  return { named, selectedPreset, visibleOrder, rows };
}

export function ModelsSettings(props: ModelProps) {
  const { modelState, modelActions, token, settings, editCompletion: edits, dirty, error, imageInputPreset } = props;
  const { form, patchModel, saving, modelCallOrder: callOrder, modelPresetCreating: creating,
    modelConfigurationSaving: creatingSaving, modelMigrationSaving: migrationSaving, modelPresetNameError } = modelState;
  const { changeModelCallOrder, providerEditor: { onProviderOAuthLogin } } = modelActions;
  const { t } = useTranslation();
  const motion = useMotionAllowed();
  const orderSaving = modelState.modelCallOrderSaving || creatingSaving;
  const busy = orderSaving || saving;
  const reorderDisabled = saving || creatingSaving;
  const { named, selectedPreset, visibleOrder, rows } = presetList(settings, modelState);
  const [editorOpen, setEditorOpen] = useState(false);
  const [editorRowKey, setEditorRowKey] = useState<string | null>(null);
  const [reorderMenuKey, setReorderMenuKey] = useState<string | null>(null);
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const [attemptedSave, setAttemptedSave] = useState(false);
  const editorTrigger = useRef<HTMLElement | null>(null);
  const presetNameInput = useRef<HTMLInputElement>(null);
  const modelPickerWrap = useRef<HTMLDivElement>(null);
  const imageInput = useRef<HTMLButtonElement>(null);
  const openedImagePreset = useRef<string>();
  const focusImageInput = useRef(false);
  const activeRow = editorRowKey ?? rows.find(row => row.name === selectedPreset?.name)?.key;
  const creation = useRef<{ suggestion?: string; contextInitialized?: boolean; outputEdited?: boolean }>({});
  const createBaseline = useRef<AgentSettingsDraft | null>(null);
  if (creating && !createBaseline.current) createBaseline.current = form;
  else if (!creating && createBaseline.current) createBaseline.current = null;
  const createDirty = editorOpen && creating && !!createBaseline.current && draftDirty(form, createBaseline.current);
  const discardCreation = useCallback(() => {
    setAttemptedSave(false);
    setEditorOpen(false);
    modelActions.cancelModelPresetCreation();
  }, [modelActions]);
  const createGuard = useUnsavedDialogGuard({ dirty: createDirty, busy: creatingSaving, onDiscard: discardCreation });
  useEffect(() => {
    if (!creating) creation.current = {};
  }, [creating]);
  useEffect(() => {
    if (modelPresetNameError) presetNameInput.current?.focus();
  }, [modelPresetNameError]);
  useEffect(() => setAdvancedOpen(false), [editorOpen, edits.identity]);

  const automatic = useAutomaticModelAPI({
    token, provider: form.provider, model: form.model, reasoningEffort: form.reasoningEffort,
    providers: settings.providers, editorOpen: editorOpen && advancedOpen,
  });
  const findProvider = (name?: string | null) => settings.providers.find(provider => provider.name === name);
  const selectedProvider = findProvider(form.provider);
  const resolvedProvider = findProvider(selectedPreset?.resolved_provider);
  const savedModel = selectedPreset?.provider === form.provider && selectedPreset.model === form.model ? selectedPreset : undefined;
  const effectiveProvider = selectedProvider ?? findProvider(automatic?.provider ?? selectedPreset?.resolved_provider);
  const outputLimit = effectiveProvider?.supports_output_limit === false ? undefined : form.maxTokens;
  const savedSpeed = savedModel?.model_options?.codex_fast_mode;
  const speedProvider = selectedProvider ?? (savedSpeed ? resolvedProvider : undefined);
  const supportsCodexSpeed = selectedProvider?.codex_fast_mode_supported || !!savedSpeed;
  const speedTier = supportsCodexSpeed
    ? { ...speedProvider?.extra_body, ...parseProviderObject(form.extraBody) }.service_tier
    : undefined;
  const shownSpeed = form.codexFastMode ?? (speedTier === "ultrafast" ? speedTier : speedTier === "priority");
  const { payload: speedCatalog } = useProviderModelCatalog({
    revision: speedProvider ?? settings, token, provider: speedProvider?.name ?? "", enabled: false,
  });
  const supportsUltrafast = (model: string) => codexUltrafastSupported(speedCatalog, model,
    speedProvider?.codex_ultrafast_models?.includes(codexModelKey(model))
      ?? (model === form.model ? savedSpeed?.ultrafast_supported : undefined),
  );
  const providers = new Map<string, Pick<ProviderRow, "name" | "label">>();
  if (selectedPreset?.provider === "auto" || form.provider === "auto") {
    providers.set("auto", { name: "auto", label: t("settings.values.auto") });
  }
  for (const row of settings.providers) {
    if (row.configured && !providers.has(row.name)) providers.set(row.name, row);
  }
  if (selectedProvider && !providers.has(form.provider)) providers.set(form.provider, selectedProvider);
  const signingIn = modelState.providerOperation?.action === "login" && modelState.providerSaving === selectedProvider?.name;
  const configured = settingsProviderConfigured(settings, form.provider, selectedPreset?.resolved_provider);
  const editing = !creating && selectedPreset;
  const invalidName = validatePresetName(form.modelPreset, t);
  const nameError = modelPresetNameError ?? (attemptedSave || (editing && form.modelPreset !== editing.name) ? invalidName : null);
  const missingModel = !form.model.trim();
  const modelError = (editing || attemptedSave) && missingModel ? t("settings.models.modelRequired") : null;
  const advanced = editing && advancedDraft(editing);
  const invalidBudget = !validBudgets(form);
  const showDiscardAdvanced = !creating && (invalidBudget || (advanced && draftDirty(form, advanced)));
  const missingFields = missingModel || !form.provider.trim() || !!invalidName || invalidBudget;
  const saveReason = nameError || modelError || (!configured ? t("settings.models.providerSetupRequired")
    : missingFields && t("settings.models.checkPresetFields"));
  const primarySelected = !!selectedPreset && callOrder[0] === selectedPreset.name;
  const deleteHint = t("settings.models.removeBeforeDelete");
  const presetSaved = !creating && !dirty;

  type Changes = Partial<AgentSettingsDraft>;
  function change(values: Changes | ((current: AgentSettingsDraft) => Changes)) {
    patchModel(({ form }) => ({ form: { ...form, ...(typeof values === "function" ? values(form) : values) } }));
  }
  function select(values: Parameters<typeof change>[0]) {
    edits.complete();
    change(values);
  }
  function selectProvider(provider: string) {
    const clearName = creating && provider !== form.provider && form.modelPreset === creation.current.suggestion;
    if (clearName) creation.current.suggestion = undefined;
    select(current => ({
      ...(provider !== current.provider && providerDefaults),
      provider,
      ...(clearName && { modelPreset: "" }),
    }));
  }
  function selectModel(model: string, info?: ProviderModelsPayload["models"][number]) {
    const draft = creation.current;
    const context = info?.context_window;
    const output = info?.max_output_tokens;
    const initialize = creating && !draft.contextInitialized && positiveTokens(context);
    const limit = creating && !draft.outputEdited && positiveTokens(output);
    const suggest = creating && (!form.modelPreset.trim() || form.modelPreset === draft.suggestion);
    const suggestion = suggest ? suggestedPresetName(model, named.map(row => row.name)) : "";
    if (suggest) draft.suggestion = suggestion;
    if (creating) draft.contextInitialized = true;
    select(current => ({
      model,
      ...(initialize && { contextWindowTokens: context }),
      ...(limit && current.maxTokens !== "auto" && { maxTokens: Math.min(current.maxTokens, output) }),
      ...(model !== current.model && { api: null }),
      ...(model !== current.model && current.codexFastMode === "ultrafast" && !supportsUltrafast(model) && { codexFastMode: null }),
      ...(suggest && { modelPreset: suggestion }),
    }));
  }
  function changeMaxTokens(maxTokens: number | "auto") {
    if (creating) creation.current.outputEdited = true;
    change({ maxTokens });
  }
  function openPreset(preset: Preset, key: string) {
    if (preset === modelState.presetPreview?.preset) return;
    setAttemptedSave(false);
    patchModel({
      modelPresetCreating: false, modelPresetEditingName: preset.name, modelPresetNameError: null,
      form: presetDraft(preset),
    });
    setEditorRowKey(key);
    setEditorOpen(true);
  }
  async function selectPreset(preset: Preset, key: string) {
    editorTrigger.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    if (edits.needsCompletion() && !await edits.commit()) return;
    if (editing && editing.name === preset.name && activeRow === key) setEditorOpen(open => !open);
    else openPreset(preset, key);
  }
  useEffect(() => {
    if (openedImagePreset.current === imageInputPreset) return;
    const row = rows.find(({ name }) => name === imageInputPreset);
    openedImagePreset.current = imageInputPreset;
    if (!row?.preset) return;
    focusImageInput.current = true;
    openPreset(row.preset, row.key);
  });

  function closeEditor() {
    setEditorOpen(false);
    setEditorRowKey(null);
  }
  function changeDialog(open: boolean, nested = false) {
    const setOpen = nested ? setAdvancedOpen : setEditorOpen;
    if (!nested && !open && creating) {
      createGuard.requestDismiss();
      return;
    }
    if (open || creating || !edits.needsCompletion()) {
      if (!nested) setAttemptedSave(false);
      setOpen(open);
      return;
    }
    void edits.commit().then(saved => {
      if (!nested) setAttemptedSave(!saved);
      if (saved) setOpen(false);
      else if (!nested) {
        const target = invalidName ? presetNameInput.current
          : missingModel && modelPickerWrap.current?.querySelector<HTMLElement>('[role="combobox"]');
        if (target) target.focus({ preventScroll: true });
      }
    });
  }
  function discard(nested: boolean) {
    if (!nested) {
      setAttemptedSave(false);
      patchModel({ modelPresetNameError: null });
    }
    if (selectedPreset) change(nested ? advancedDraft(selectedPreset) : presetDraft(selectedPreset));
    setAdvancedOpen(false);
    if (!nested) setEditorOpen(false);
  }
  const discardButton = (nested: boolean) => (
    <Button type="button" size="sm" variant={nested ? "secondary" : "ghost"}
      className={cn("rounded-full", !nested && "text-muted-foreground")}
      disabled={nested ? saving : busy} onClick={() => discard(nested)}>
      {t("settings.actions.discardChanges")}
    </Button>
  );
  const newPreset = {
    "data-settings-target": "models:new-preset",
    disabled: busy,
    onClick(event: MouseEvent<HTMLButtonElement>) {
      setAttemptedSave(false);
      editorTrigger.current = event.currentTarget;
      setEditorRowKey(null);
      setEditorOpen(true);
      modelActions.beginModelPresetCreation();
    },
  };

  const [reorderAnnouncement, setReorderAnnouncement] = useState("");
  const pendingFocus = useRef<{ key: string; targetOrder: string } | null>(null);
  const presetDrag = useModelPresetDrag({
    keys: rows.slice(0, visibleOrder.length).map(row => row.key),
    disabled: reorderDisabled,
    onReorder: keys => changeModelCallOrder(keys.map(key => rows.find(row => row.key === key)!.name)),
  });
  const { listRef } = presetDrag;
  useEffect(() => {
    if (presetDrag.draggedKey || callOrder.length <= 1) setReorderMenuKey(null);
  }, [callOrder.length, presetDrag.draggedKey]);
  const signature = visibleOrder.join("\0");
  const restoreReorderFocus = useCallback((clearWhenIdle: boolean) => {
    const pending = pendingFocus.current;
    if (!pending) return;
    const moved = signature === pending.targetOrder;
    if (moved) {
      const handle = Array.from(listRef.current?.querySelectorAll<HTMLElement>("[data-preset-reorder-handle]") ?? [])
        .find(node => node.dataset.presetReorderHandle === pending.key);
      const active = document.activeElement;
      if (!active || active === document.body || active === handle) handle?.focus({ preventScroll: true });
      if (clearWhenIdle) pendingFocus.current = null;
    } else if (clearWhenIdle && !busy) {
      pendingFocus.current = null;
    }
  }, [busy, signature, listRef]);
  useLayoutEffect(() => restoreReorderFocus(false), [restoreReorderFocus]);
  useEffect(() => restoreReorderFocus(true), [restoreReorderFocus]);

  function movePreset(index: number, delta: -1 | 1, key: string) {
    if (reorderDisabled) return false;
    const target = index + delta;
    if (target < 0 || target >= callOrder.length) return false;
    const next = [...callOrder];
    [next[index], next[target]] = [next[target], next[index]];
    pendingFocus.current = { key, targetOrder: next.join("\0") };
    setReorderAnnouncement(t("settings.models.reorderedAnnouncement", {
      name: callOrder[index], position: target + 1, total: next.length,
    }));
    changeModelCallOrder(next);
    return true;
  }

  function reorder(event: KeyboardEvent, index: number, key: string) {
    if (reorderDisabled || (event.key !== "ArrowUp" && event.key !== "ArrowDown")) return;
    event.preventDefault();
    movePreset(index, event.key === "ArrowUp" ? -1 : 1, key);
  }

  const advancedTitle = t("settings.models.advancedOptions");
  const nameLabel = t("settings.models.presetName");
  const imageLabel = t("settings.models.imageInput");
  const newLabel = t("settings.models.newPreset");
  const renderPresetEditor = () => (
    <div id="model-preset-editor" data-testid="model-preset-editor"
      className="space-y-1 pb-4 [&_.settings-row>div:first-child]:pl-3">
      <SettingsRow title={nameLabel} description={t("settings.models.presetNameHelp")}>
        <div className={cn("w-full motion-reduce:animate-none", nameError && "animate-[preset-name-shake_180ms_ease-in-out]")}>
          <Input ref={presetNameInput} autoFocus={creating} value={form.modelPreset}
            aria-label={nameLabel} aria-invalid={!!nameError} aria-describedby={nameError ? "model-preset-name-error" : undefined}
            placeholder={t("settings.models.presetNamePlaceholder")}
            onChange={event => {
              creation.current.suggestion = undefined;
              patchModel({ modelPresetNameError: null });
              change({ modelPreset: event.target.value });
            }}
            className={cn("h-9 rounded-full text-[13px]", nameError && invalidInput)} />
          {presetError(nameError, undefined, "model-preset-name-error")}
        </div>
      </SettingsRow>
      <SettingsRow title={t("settings.rows.provider")}>
        <ProviderPicker providers={[...providers.values()]} value={providers.has(form.provider) ? form.provider : ""}
          emptyLabel={form.provider || t("settings.byok.noConfiguredProviders")} showProviderLogos
          onAddProvider={trigger => props.onAddProvider(trigger, selectProvider)}
          onConfigureProvider={selectedProvider ? props.onConfigureProvider : undefined}
          onChange={selectProvider} />
      </SettingsRow>
      <AnimatedPresencePanel open={selectedProvider?.auth_type === "oauth" && !selectedProvider.configured}>
        <SettingsRow title={t("settings.oauth.signInRequired")} description={t("settings.oauth.signInBeforeSaving")}>
          <Button {...outlineButton} disabled={!selectedProvider?.oauth_login_supported || signingIn}
            onClick={() => selectedProvider && onProviderOAuthLogin(selectedProvider.name)}>
            {signingIn && spinner}
            {t(signingIn ? "settings.oauth.signingIn" : "settings.oauth.signIn")}
          </Button>
        </SettingsRow>
      </AnimatedPresencePanel>
      <SettingsRow title={t("settings.rows.model")}>
        <div ref={modelPickerWrap} className="w-full">
          <ModelIdPicker token={token} settings={settings} provider={form.provider} value={form.model}
            onProviderOAuthLogin={onProviderOAuthLogin}
            providerSigningIn={signingIn} onChange={selectModel} />
          {presetError(modelError, undefined, "model-preset-model-error")}
        </div>
      </SettingsRow>
      <SettingsRow title={imageLabel} description={t("settings.models.imageInputHelp")}>
        <ToggleButton ref={imageInput} checked={form.supportsImages} label={imageLabel}
          disabled={saving || creatingSaving} onChange={supportsImages => select({ supportsImages })} />
      </SettingsRow>
      <SettingsRow title={t("settings.models.reasoningEffort")}>
        <ReasoningEffortPicker onSelect={edits.complete} token={token} provider={selectedProvider ?? resolvedProvider}
          model={form.model} savedValues={savedModel?.reasoning_effort_values}
          value={form.reasoningEffort} onChange={reasoningEffort => change({ reasoningEffort })} />
      </SettingsRow>
      <AnimatedPresencePanel open={!!supportsCodexSpeed}>
        <SettingsRow title={t("thread.composer.modelOptions.codexFast")} description={t("settings.providers.capabilityFastModeHelp")}>
          <CodexSpeedControl value={shownSpeed} ultrafastSupported={supportsUltrafast(form.model)}
            onChange={codexFastMode => select({ codexFastMode })} />
        </SettingsRow>
      </AnimatedPresencePanel>
      <Dialog open={advancedOpen} onOpenChange={open => changeDialog(open, true)}>
        <DialogTrigger asChild>
          <button type="button" className="settings-disclosure-row w-full text-left transition-colors settings-hover">
            <span className="min-w-0 pl-3">
              <span className="block text-[14px] font-medium text-foreground">{advancedTitle}</span>
              <span className="mt-0.5 flex flex-wrap gap-x-3 text-[12px] tabular-nums text-muted-foreground">
                <span>{t("settings.models.contextSummary", {
                  context: Number.isFinite(form.contextWindowTokens) ? formatModelContextWindow(form.contextWindowTokens) : "-",
                })}</span>{" "}
                {outputLimit !== undefined && <span>{t("settings.models.outputSummary", {
                  max: outputLimit === "auto" ? "auto" : Number.isFinite(outputLimit) ? formatContextWindow(outputLimit) : "-",
                })}</span>}
              </span>
            </span>
            <span className="settings-control">
              <span className="control-layout justify-end border-transparent">
                <Pencil className="h-4 w-4 text-muted-foreground" aria-hidden />
              </span>
            </span>
          </button>
        </DialogTrigger>
        <DialogContent padding="none" showCloseButton={false} aria-describedby={undefined}
          className="flex max-h-[85dvh] w-[min(calc(100vw-2rem),40rem)] max-w-none flex-col">
          <DialogHeader chrome showCloseButton className="pb-2">
            <DialogTitle>{advancedTitle}</DialogTitle>
          </DialogHeader>
          <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain">
            <div className="settings-grid !px-0 pb-4 [&_.settings-row>div:first-child]:pl-3">
              <ModelAPIControl provider={effectiveProvider} automaticAPI={automatic?.api}
                value={form.api} onChange={api => change({ api })} />
              {outputLimit !== undefined && <ModelNumberRow label={t("settings.models.maxTokens")} value={outputLimit}
                onAuto={() => changeMaxTokens("auto")} onChange={changeMaxTokens} />}
              <ModelNumberRow temperature label={t("settings.models.temperature")}
                value={form.temperature} onChange={temperature => change({ temperature })} />
              <ModelNumberRow label={t("settings.rows.contextWindow")} value={form.contextWindowTokens}
                onChange={contextWindowTokens => {
                  if (creating) creation.current.contextInitialized = true;
                  change({ contextWindowTokens });
                }} />
              <div className="settings-list-inset space-y-3 py-3">
                <p className="text-[13px] text-muted-foreground">{t("settings.models.requestOverridesHint")}</p>
                <ProviderParameterFields inherit draft={creating} disabled={saving || (!creating && dirty)}
                  disabledReason={!creating && dirty && !saving ? t("settings.models.savePresetBeforeParameters") : undefined}
                  onSave={creating ? undefined : modelActions.saveModelRequestSettings}
                  fields={effectiveProvider?.advanced_fields ?? []} form={form} onChange={change} />
              </div>
            </div>
            {presetError(error, "px-6 pb-4 text-[13px]")}
          </div>
          {showDiscardAdvanced && <DialogFooter chrome className="justify-end">{discardButton(true)}</DialogFooter>}
        </DialogContent>
      </Dialog>
      <div className="settings-list-inset flex min-h-[58px] flex-col gap-3 py-3 sm:flex-row sm:items-center sm:justify-between">
        {creating ? (
          <Button size="sm" variant="ghost" className="self-start rounded-full text-muted-foreground"
            disabled={creatingSaving} onClick={() => {
              setEditorOpen(false);
              modelActions.cancelModelPresetCreation();
            }}>
            {t("settings.actions.cancel")}
          </Button>
        ) : selectedPreset && (
          <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
            <HoverHint enabled={primarySelected} content={deleteHint}>
              <span className="inline-flex">
                <RemoveActionButton disabled={primarySelected || busy}
                  aria-describedby={primarySelected ? "model-preset-delete-hint" : undefined}
                  onClick={() => props.onDeleteConfiguration(selectedPreset, closeEditor)}>
                  {t("settings.actions.delete")}
                </RemoveActionButton>
              </span>
            </HoverHint>
            {primarySelected && <span id="model-preset-delete-hint" className="sr-only">{deleteHint}</span>}
          </div>
        )}
        <div className="flex flex-wrap items-center justify-end gap-3">
          {!creating && dirty && discardButton(false)}
          <SettingsSaveButton {...outlineButton} disabled={busy || presetSaved} reason={saveReason}
            onSave={async () => {
              setAttemptedSave(true);
              if (!creating) await edits.commit();
              else if (await modelActions.saveModelSettings()) {
                setAttemptedSave(false);
                closeEditor();
              }
            }}>
            {saving || creatingSaving ? t("settings.actions.saving")
              : presetSaved ? t("settings.models.presetCreated") : t("settings.actions.savePreset")}
          </SettingsSaveButton>
        </div>
      </div>
    </div>
  );

  const showMigration = !settings.model_call_order_editable && settings.model_configuration_migratable !== false;
  const footerLink = "h-11 text-[13px] font-normal text-muted-foreground hover:font-semibold hover:text-orange-700 hover:no-underline dark:hover:text-orange-400 sm:h-9";
  return (
    <div className="settings-stack">
      <section data-settings-target="models:presets">
        <SettingsSectionTitle>{t("settings.models.presets")}</SettingsSectionTitle>
        {showMigration ? (
          <SettingsGroup>
            <div className="flex flex-col gap-4 px-4 py-4 sm:flex-row sm:items-center sm:justify-between sm:px-5">
              <div className="flex min-w-0 items-start gap-3">
                <span className="grid h-9 w-9 shrink-0 place-items-center rounded-control bg-muted text-muted-foreground">
                  <ListOrdered className="h-4 w-4" aria-hidden />
                </span>
                <div className="min-w-0">
                  <p className="text-[14px] font-medium text-foreground">{t("settings.models.convertTitle")}</p>
                  <p className="mt-0.5 max-w-[34rem] text-[12px] leading-5 text-muted-foreground">{t("settings.models.convertHelp")}</p>
                </div>
              </div>
              <Button {...outlineButton} className="shrink-0 rounded-full" disabled={migrationSaving}
                onClick={modelActions.handleMigrateModelConfigurations}>
                {migrationSaving && spinner}
                {t(migrationSaving ? "settings.models.converting" : "settings.models.convertAction")}
              </Button>
            </div>
          </SettingsGroup>
        ) : rows.length ? (
          <>
          <div aria-live="polite" aria-atomic="true" className="sr-only">{reorderAnnouncement}</div>
          <div ref={listRef} {...presetDrag.listProps} className="flex flex-col" role="list" aria-label={t("settings.models.callOrder")}>
            {rows.map(({ key, name, preset }, rowIndex) => {
              const orderIndex = presetDrag.previewKeys.indexOf(key);
              const ordered = orderIndex >= 0;
              const primary = orderIndex === 0;
              const provider = preset?.provider === "auto"
                ? preset.resolved_provider || settings.agent.resolved_provider || settings.agent.provider || preset.provider
                : preset?.provider ?? "";
              const presetConfigured = !preset || settingsProviderConfigured(settings, preset.provider, preset.resolved_provider);
              const isDragging = key === presetDrag.draggedKey;
              const isSelected = editorOpen && activeRow === key && !!editing && editing.name === name;
              const canKeyboardReorder = ordered && callOrder.length > 1;
              const configure = { disabled: !preset, onClick: () => preset && selectPreset(preset, key) };
              return (
                <Fragment key={key}>
                <div role="listitem" data-call-order-index={orderIndex} data-preset-sort-key={key}
                  style={{ order: (ordered ? orderIndex : rowIndex) * 2 }} className={cn(!primary && "mb-2")}>
                  <div data-preset-sort-surface={key}
                    className={cn("relative origin-top-left rounded-panel", isDragging && "z-10 shadow-md ring-1 ring-border/50")}>
                    <SettingsGroup>
                      <div
                        onDragStart={event => event.preventDefault()}
                        data-testid={`model-call-order-row-${name}`}
                        data-preset-name={name}
                        data-settings-target={`models:preset:${name}`}
                        data-settings-highlight-host=""
                        className={cn(
                          "settings-list-inset group relative grid grid-cols-[auto_minmax(0,1fr)_auto_auto_auto] items-center gap-x-2 outline-none transition-colors [transition-duration:240ms] motion-reduce:transition-none sm:gap-x-3",
                          primary ? "py-5 [--preset-title-size:1.125rem] sm:py-6 sm:[--preset-title-size:1.625rem]" : "py-4",
                          !isDragging && "settings-hover",
                          isSelected && "bg-muted/45",
                        )}
                      >
                        <div className="contents">
                          <TruncatedLabelsHint>
                          <button type="button" aria-pressed={isSelected} aria-haspopup="dialog" {...configure}
                            className="col-span-2 grid min-w-0 grid-cols-subgrid items-center rounded-control text-left outline-none focus-visible:ring-2 focus-visible:ring-ring">
                            <span className={cn("relative aspect-square min-w-8", primary ? "w-9 sm:w-[calc(var(--preset-title-size)*1.375+1.5rem)]" : "h-8")}>
                              <span className="absolute inset-0 grid place-items-center">
                                {presetConfigured ? <ProviderIcon provider={provider} fill />
                                  : <ProviderPickerIcon provider={provider} unconfigured />}
                              </span>
                            </span>
                            <span className="min-w-0 flex-1">
                              <span className="sm:flex sm:items-center sm:gap-2">
                                <span className={cn("flex min-w-0 items-center gap-x-1.5 sm:gap-x-2", primary && "min-h-[30.25px] sm:min-h-0")}>
                                  <span className={cn("min-w-0 truncate font-medium text-foreground",
                                    primary ? "text-[length:var(--preset-title-size)] leading-snug tracking-tight" : "text-[14px]")}>{name}</span>
                                  <PresetStatus index={orderIndex} motion={motion} />
                                </span>
                                {!presetConfigured && (
                                  <span className={cn("block truncate text-[11px] font-medium text-amber-700 dark:text-amber-300 max-sm:mt-1 sm:max-w-[60%]",
                                    primary ? "leading-5" : "leading-[18px]")}>
                                    <span>{t("settings.models.providerSetupRequired")}</span>
                                    {provider && provider !== "auto" && (
                                      <span className={cn("ms-1", primary && "sm:sr-only")}> {findProvider(provider)?.label ?? provider}</span>
                                    )}
                                  </span>
                                )}
                              </span>
                              {preset && (
                                <span className={cn("mt-1 flex min-w-0 items-baseline gap-1.5 text-muted-foreground sm:gap-2",
                                  primary ? "text-[13px] leading-5" : "text-[12px]", !presetConfigured && "max-sm:sr-only")}>
                                  <span className="min-w-0 truncate">{preset.model}</span>
                                  <span className="max-w-[75%] shrink-0 truncate whitespace-pre">{formatModelContextWindow(preset.context_window_tokens)}{"  "}{preset.reasoning_effort || t("settings.values.default")}</span>
                                </span>
                              )}
                            </span>
                          </button>
                          </TruncatedLabelsHint>
                          <Button type="button" variant="link" size="sm" {...configure}
                            className="relative h-7 w-5 px-0 text-[13px] font-normal text-muted-foreground hover:text-foreground hover:no-underline [@media(pointer:coarse)]:w-9 sm:h-auto sm:w-auto sm:[@media(pointer:coarse)]:w-auto [@media(pointer:coarse)]:after:absolute [@media(pointer:coarse)]:after:left-1/2 [@media(pointer:coarse)]:after:top-1/2 [@media(pointer:coarse)]:after:size-12 [@media(pointer:coarse)]:after:-translate-x-1/2 [@media(pointer:coarse)]:after:-translate-y-1/2 [@media(pointer:coarse)]:after:content-['']">
                            <span className="sr-only sm:not-sr-only">{t("settings.configure")}</span>
                            <Pencil className="h-4 w-4 sm:hidden" aria-hidden />
                          </Button>
                          {canKeyboardReorder ? (
                            <Popover
                              modal={false}
                              open={reorderMenuKey === key && !isDragging}
                              onOpenChange={open => {
                                if (open && reorderDisabled) return;
                                setReorderMenuKey(open ? key : current => current === key ? null : current);
                              }}
                            >
                              <PopoverTrigger asChild>
                                <button
                                  type="button"
                                  data-preset-reorder-handle={key}
                                  aria-disabled={reorderDisabled || undefined}
                                  aria-haspopup="menu"
                                  aria-expanded={reorderMenuKey === key && !isDragging}
                                  aria-label={t("settings.models.reorderPreset", { name })}
                                  onPointerDown={event => presetDrag.start(event, key)}
                                  onKeyDown={event => reorder(event, orderIndex, key)}
                                  className={cn(
                                    "inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-full touch-none select-none text-muted-foreground/60 transition-colors hover:bg-muted/60 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                                    reorderDisabled ? "cursor-wait opacity-40" : "cursor-grab active:cursor-grabbing",
                                  )}
                                >
                                  <GripVertical className="h-4 w-4" aria-hidden />
                                </button>
                              </PopoverTrigger>
                              <PopoverContent
                                align="end"
                                sideOffset={6}
                                role="menu"
                                aria-label={t("settings.models.reorderPreset", { name })}
                                className="w-40 p-1"
                                onKeyDown={event => {
                                  if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
                                  const items = Array.from(
                                    event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="menuitem"]:not(:disabled)'),
                                  );
                                  if (!items.length) return;
                                  event.preventDefault();
                                  const currentIdx = items.indexOf(document.activeElement as HTMLButtonElement);
                                  const step = event.key === "ArrowDown" ? 1 : -1;
                                  items[(currentIdx + step + items.length) % items.length].focus();
                                }}
                              >
                                <button
                                  type="button"
                                  role="menuitem"
                                  disabled={reorderDisabled || orderIndex <= 0}
                                  onClick={() => {
                                    const target = orderIndex - 1;
                                    if (movePreset(orderIndex, -1, key) && target <= 0) setReorderMenuKey(null);
                                  }}
                                  className={cn(
                                    floatingItemClassName,
                                    floatingItemFocusClassName,
                                    "min-h-8 w-full gap-2 px-2.5 py-1.5 text-[13px] disabled:pointer-events-none disabled:opacity-40 max-sm:min-h-10",
                                  )}
                                >
                                  <ChevronUp className="h-3.5 w-3.5 shrink-0" aria-hidden />
                                  <span>{t("settings.models.moveUp")}</span>
                                </button>
                                <button
                                  type="button"
                                  role="menuitem"
                                  disabled={reorderDisabled || orderIndex >= callOrder.length - 1}
                                  onClick={() => {
                                    const target = orderIndex + 1;
                                    if (movePreset(orderIndex, 1, key) && target >= callOrder.length - 1) setReorderMenuKey(null);
                                  }}
                                  className={cn(
                                    floatingItemClassName,
                                    floatingItemFocusClassName,
                                    "min-h-8 w-full gap-2 px-2.5 py-1.5 text-[13px] disabled:pointer-events-none disabled:opacity-40 max-sm:min-h-10",
                                  )}
                                >
                                  <ChevronDown className="h-3.5 w-3.5 shrink-0" aria-hidden />
                                  <span>{t("settings.models.moveDown")}</span>
                                </button>
                              </PopoverContent>
                            </Popover>
                          ) : ordered ? (
                            <span className="inline-flex h-7 w-7 shrink-0 items-center justify-center text-muted-foreground/30" aria-hidden>
                              <GripVertical className="h-4 w-4" aria-hidden />
                            </span>
                          ) : (
                            <span className="h-7 w-7 shrink-0" aria-hidden />
                          )}
                          <ToggleButton checked={ordered}
                            label={t(ordered ? "settings.models.removeFromOrder" : "settings.models.addToOrder")}
                            disabled={busy || (ordered && !canKeyboardReorder)}
                            onChange={() => {
                              if (ordered) changeModelCallOrder(callOrder.filter((_, index) => index !== orderIndex));
                              else if (preset) changeModelCallOrder([...callOrder, preset.name]);
                            }} />
                        </div>
                      </div>
                    </SettingsGroup>
                  </div>
                </div>
                {rowIndex === 0 && callOrder.length > 0 && rows.length > 1 && (
                  <div role="presentation" className="order-1 mt-6">
                    <SettingsSectionTitle>{t("settings.models.otherPresets")}</SettingsSectionTitle>
                  </div>
                )}
                </Fragment>
              );
            })}
          </div>
          </>
        ) : (
          <SettingsGroup>
            <button type="button" {...newPreset} data-settings-highlight-host="" aria-label={newLabel}
              className="settings-list-inset group flex w-full items-center gap-4 py-7 text-left transition-colors settings-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-50">
              <span className="grid h-12 w-12 shrink-0 place-items-center rounded-2xl border border-dashed border-border/80 bg-muted/40 text-muted-foreground transition-colors group-hover:border-foreground/30 group-hover:bg-muted/70 group-hover:text-foreground">
                <Plus className="h-5 w-5" aria-hidden />
              </span>
              <span className="min-w-0 flex-1">
                <span className="block text-[15px] font-medium text-foreground">{newLabel}</span>
                <span className="mt-1 block text-[13px] leading-5 text-muted-foreground">{t("settings.models.newPresetHelp")}</span>
              </span>
              <ChevronRight className="h-4 w-4 shrink-0 text-muted-foreground/60 transition-transform duration-150 group-hover:translate-x-0.5 group-hover:text-foreground motion-reduce:transition-none" aria-hidden />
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
          {!showMigration && rows.length > 0 && (
            <Button type="button" variant="link" size="sm" {...newPreset} className={cn(footerLink, "mr-auto gap-2")}>
              {newLabel}
            </Button>
          )}
          <Button type="button" variant="link" size="sm" data-settings-target="models:providers"
            className={cn(footerLink, "shrink-0")} onClick={event => props.onManageProviders(event.currentTarget)}>
            {t("settings.providers.manageProviders")}
          </Button>
        </div>
      </section>
      <Dialog open={editorOpen && (creating || !!selectedPreset)} onOpenChange={open => changeDialog(open)}>
        <DialogContent aria-describedby={undefined}
          onChangeCapture={edits.onChangeCapture} onFocusCapture={edits.onFocusCapture} onBlurCapture={edits.onBlurCapture}
          onEscapeKeyDown={event => { if (creating) createGuard.guardEvent(event); }}
          onPointerDownOutside={event => { if (creating) createGuard.guardEvent(event); }}
          className="relative max-h-[85dvh] w-[min(calc(100vw-2rem),40rem)] max-w-none gap-0 overflow-y-auto p-0"
          onOpenAutoFocus={focusImageInput.current ? event => {
            focusImageInput.current = false;
            event.preventDefault();
            imageInput.current?.focus();
          } : undefined}
          onCloseAutoFocus={event => {
            event.preventDefault();
            const trigger = editorTrigger.current;
            const list = listRef.current;
            const row = Array.from(list?.querySelectorAll<HTMLElement>("[data-preset-name]") ?? [])
              .find(node => node.dataset.presetName === selectedPreset?.name);
            const target = trigger?.isConnected ? trigger : row?.querySelector<HTMLElement>("button")
              ?? list?.querySelector<HTMLElement>("button")
              ?? document.querySelector<HTMLElement>('[data-settings-target="models:new-preset"]');
            target?.focus({ preventScroll: true });
          }}>
          <DialogTitle className="sr-only">{creating ? newLabel : selectedPreset?.name}</DialogTitle>
          <div className="settings-grid !px-0 pt-11">{renderPresetEditor()}</div>
          {presetError(advancedOpen ? null : error, "settings-list-inset pb-4 text-[13px]")}
        </DialogContent>
      </Dialog>
      {createGuard.confirmation}
    </div>
  );
}

function ModelNumberRow({ label, value, temperature, onAuto, onChange }: {
  temperature?: boolean;
  label: string;
  value: number | "auto";
  onAuto?: () => void;
  onChange: (value: number) => void;
}) {
  const { t } = useTranslation();
  const [draft, setDraft] = useState<{ text: string; parsed: number } | null>(null);
  const hintId = useId();
  const valid = value === "auto" || (temperature ? validTemperature(value) : positiveTokens(value));
  const hint = temperature
    ? t(valid ? "settings.models.temperatureHint" : "settings.models.temperatureError", { min: 0, max: 2 })
    : value === "auto" ? undefined : valid
      ? t("settings.models.contextWindowHint", { tokens: value.toLocaleString() })
      : t("settings.models.contextWindowError");
  const input = temperature
    ? { type: "number", min: 0, max: 2, step: 0.1 }
    : { type: "text", autoCapitalize: "none", spellCheck: false, required: true, placeholder: onAuto ? "auto" : undefined };
  const formatted = value === "auto" ? value : temperature
    ? Number.isFinite(value) ? value : "" : formatContextWindowInput(value);
  return (
    <SettingsRow title={label} description={!temperature && valid ? hint : undefined}>
      <div className="w-full">
        <Input {...input} aria-label={label} aria-invalid={!valid} aria-describedby={hintId}
          className={cn("h-9 text-[13px]", !valid && invalidInput)}
          value={draft && Object.is(draft.parsed, value) ? draft.text : formatted}
          onChange={event => {
            const text = event.target.value;
            if (onAuto && text.trim().toLowerCase() === "auto") {
              setDraft(null);
              return onAuto();
            }
            const parsed = temperature ? (text.trim() ? Number(text) : NaN) : parseContextWindowTokens(text);
            setDraft({ text, parsed });
            onChange(parsed);
          }} />
        <p id={hintId} role={valid ? undefined : "alert"} className={valid && !temperature ? "sr-only"
          : cn("mt-1.5 px-3 text-[12px]", valid ? "text-muted-foreground" : "text-destructive")}>
          {hint}
        </p>
      </div>
    </SettingsRow>
  );
}

function PresetStatus({ index, motion }: { index: number; motion: boolean }) {
  const { t } = useTranslation();
  const primary = index === 0;
  const className = primary ? "shrink-0 whitespace-nowrap" : "text-[11px] leading-5 text-muted-foreground";
  const label = primary ? <StatusPill tone="success">{t("settings.models.primary")}</StatusPill> : t("settings.models.disabled");
  if (!motion) return index > 0 ? null : <span className={className}>{label}</span>;
  const hidden = { opacity: 0, scale: 0.96, filter: "blur(3px)" };
  return <AnimatePresence mode="popLayout" initial={false}>
    {index <= 0 && <m.span key={primary ? "primary" : "disabled"}
      initial={hidden} exit={hidden} animate={{ opacity: 1, scale: 1, filter: "blur(0px)" }}
      transition={BLUR_MORPH_TRANSITION}
      className={primary ? className : `shrink-0 ${className}`}>
      {label}
    </m.span>}
  </AnimatePresence>;
}
