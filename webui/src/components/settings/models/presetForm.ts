import { changedFields, requestDraft } from "@/application/settings/editors/requests";
import { normalizeContextWindowTokens } from "@/components/settings/shared/ModelControls";
import type { ModelConfigurationCreate, ModelConfigurationUpdate, ModelGenerationSettings, SettingsPayload } from "@/lib/types";
import { modelAPISelection } from "./modelAPI";

export type Preset = SettingsPayload["model_presets"][number];
export interface AgentSettingsDraft extends Required<ModelGenerationSettings> {
  model: string;
  provider: string;
  modelPreset: string;
  reasoningEffort: string;
}

export const providerDefaults = { model: "", api: null, codexFastMode: null, ...requestDraft() };

export function namedPreset(settings: SettingsPayload, name: string) {
  return settings.model_presets.find((row) => !row.is_default && row.name === name);
}

export function advancedDraft(row: Preset | SettingsPayload["agent"]) {
  return {
    maxTokens: row.max_tokens,
    contextWindowTokens: normalizeContextWindowTokens(row.context_window_tokens),
    temperature: row.temperature,
    api: row.api ?? null,
  };
}

export function presetDraft(preset: Preset) {
  return {
    ...advancedDraft(preset),
    ...requestDraft(preset),
    modelPreset: preset.name,
    model: preset.model,
    provider: preset.provider,
    reasoningEffort: preset.reasoning_effort ?? "",
    codexFastMode: preset.codex_fast_mode ?? null,
    supportsImages: preset.supports_images ?? true,
  };
}

export function agentDraftFromPayload(payload: SettingsPayload | null, preferred?: string): AgentSettingsDraft {
  const agent = payload?.agent;
  const modelPreset = preferred ?? payload?.model_call_order?.[0] ?? payload?.model_presets.find((row) => !row.is_default)?.name ?? "";
  const preset = payload && namedPreset(payload, modelPreset);
  if (preset) return presetDraft(preset);
  return {
    ...providerDefaults,
    ...(agent ? advancedDraft(agent) : { maxTokens: "auto" as const, temperature: 0.1, contextWindowTokens: 200_000 }),
    modelPreset,
    model: agent?.model ?? "",
    provider: agent?.provider ?? agent?.resolved_provider ?? "",
    reasoningEffort: "",
    supportsImages: agent?.supports_images ?? true,
  };
}

export function positiveTokens(value: number | null | undefined): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

export function validTemperature(value: number) {
  return Number.isFinite(value) && value >= 0 && value <= 2;
}

export function validBudgets(form: AgentSettingsDraft) {
  return validTemperature(form.temperature) && positiveTokens(form.contextWindowTokens)
    && (form.maxTokens === "auto" || positiveTokens(form.maxTokens));
}

function presetEdits(form: AgentSettingsDraft, saved: Partial<AgentSettingsDraft>) {
  return changedFields(saved, form, (key) => key === "api"
    ? modelAPISelection(form.api) === modelAPISelection(saved.api) : form[key] === saved[key]);
}

export function presetChanges(form: AgentSettingsDraft, preset: Preset): ModelConfigurationUpdate {
  const { modelPreset, ...fields } = presetEdits(form, presetDraft(preset));
  const name = modelPreset?.trim();
  const effort = form.reasoningEffort || null;
  return {
    ...fields,
    name: preset.name,
    newName: name !== preset.name ? name : undefined,
    reasoningEffort: effort !== preset.reasoning_effort ? effort : undefined,
  };
}

export function draftDirty(form: AgentSettingsDraft, saved: Partial<AgentSettingsDraft>) {
  return Object.keys(presetEdits(form, saved)).length > 0;
}

export function modelDraftDirty(settings: SettingsPayload | null, form: AgentSettingsDraft, name: string) {
  const preset = settings && namedPreset(settings, name);
  return !!preset && draftDirty(form, presetDraft(preset));
}

export function createPreset({ modelPreset, ...fields }: AgentSettingsDraft): ModelConfigurationCreate {
  return {
    ...fields,
    name: modelPreset.trim(),
    model: fields.model.trim(),
    provider: fields.provider.trim(),
    api: fields.api ?? undefined,
    codexFastMode: fields.codexFastMode ?? undefined,
    reasoningEffort: fields.reasoningEffort || null,
  };
}
