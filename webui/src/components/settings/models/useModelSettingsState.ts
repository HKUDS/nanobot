import { useReducer, useRef } from "react";
import type { ProviderOAuthAuthorizationRequired, SettingsPayload } from "@/lib/types";
import { agentDraftFromPayload, type Preset } from "./presetForm";
import type { ProviderForm } from "./providerForm";

export interface ProviderOperation {
  provider: string;
  action: "save" | "create" | "delete" | "login" | "logout";
}

export interface ProviderDraft {
  name: string;
  form: ProviderForm;
  visible: boolean;
  editing: boolean;
}

function initialEditor(settings: SettingsPayload | null) {
  const form = agentDraftFromPayload(settings);
  return {
    form,
    saving: false,
    modelCallOrder: settings?.model_call_order ?? [],
    modelCallOrderSaving: false,
    modelConfigurationSaving: false,
    modelMigrationSaving: false,
    modelPresetCreating: false,
    modelPresetEditingName: form.modelPreset,
    modelPresetNameError: null as string | null,
    modelPresetPendingDelete: null as Preset | null,
    modelPresetDeleteError: null as string | null,
    presetPreview: null as { previousName: string | null; preset: Preset | null } | null,
    providerDraft: null as ProviderDraft | null,
    providerOperation: null as ProviderOperation | null,
    providerOAuthFlow: null as ProviderOAuthAuthorizationRequired | null,
    providerOAuthResponse: "",
    providerOAuthCompleting: false,
    providerOAuthDialogError: null as string | null,
  };
}

type Editor = ReturnType<typeof initialEditor>;
type Change = Partial<Editor> | ((current: Editor) => Partial<Editor>);

function applyChange(current: Editor, change: Change): Editor {
  return { ...current, ...(typeof change === "function" ? change(current) : change) };
}

export function useModelSettingsState(initial: SettingsPayload | null) {
  const [editor, patchModel] = useReducer(applyChange, initial, initialEditor);
  const providerOAuthFlowRef = useRef<ProviderOAuthAuthorizationRequired | null>(null);
  return { ...editor, providerSaving: editor.providerOperation?.provider ?? null, patchModel, providerOAuthFlowRef };
}

export type ModelSettingsState = ReturnType<typeof useModelSettingsState>;
