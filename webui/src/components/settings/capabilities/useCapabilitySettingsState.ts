import { useCallback, useState, type SetStateAction } from "react";
import {
  imageGenerationFormFromPayload, networkSafetyFormFromPayload,
  transcriptionFormFromPayload, webSearchFormFromPayload,
} from "@/application/settings/editors/capabilities";
import type { SettingsPayload } from "@/lib/types";

type Section = "image" | "voice" | "safety" | "web";
type Errors = Partial<Record<Section, string>>;

export function useCapabilitySettingsState(initial: SettingsPayload | null) {
  const [imageGenerationForm, setImageGenerationForm] = useState(() => imageGenerationFormFromPayload(initial));
  const [networkSafetyForm, setNetworkSafetyForm] = useState(() => networkSafetyFormFromPayload(initial));
  const [transcriptionForm, setTranscriptionForm] = useState(() => transcriptionFormFromPayload(initial));
  const [web, setWeb] = useState(() => ({ form: webSearchFormFromPayload(initial), editing: false, visible: false }));
  const [saving, setSaving] = useState<Partial<Record<Section, boolean>>>({});
  const [capabilityErrors, setCapabilityErrors] = useState<Errors>({});

  function webField<K extends keyof typeof web>(key: K) {
    return (next: SetStateAction<typeof web[K]>) => setWeb((prev) => ({
      ...prev,
      [key]: typeof next === "function" ? next(prev[key]) : next,
    }));
  }
  const setWebSearchForm = useCallback(webField("form"), []);
  const setWebSearchKeyEditing = useCallback(webField("editing"), []);
  const setWebSearchKeyVisible = useCallback(webField("visible"), []);
  function progress(section: Section, pending: boolean, message?: string) {
    setSaving((prev) => ({ ...prev, [section]: pending }));
    setCapabilityErrors((prev) => ({ ...prev, [section]: message }));
  }

  return {
    imageGenerationForm, setImageGenerationForm, imageGenerationSaving: !!saving.image,
    networkSafetyForm, setNetworkSafetyForm, networkSafetySaving: !!saving.safety,
    transcriptionForm, setTranscriptionForm, transcriptionSaving: !!saving.voice,
    webSearchForm: web.form, setWebSearchForm, webSearchSaving: !!saving.web,
    webSearchKeyVisible: web.visible, setWebSearchKeyVisible,
    webSearchKeyEditing: web.editing, setWebSearchKeyEditing,
    capabilityErrors, setCapabilityErrors, progress, setWeb,
  };
}

export type CapabilitySettingsState = ReturnType<typeof useCapabilitySettingsState>;
