import { useState } from "react";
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
  const [webSearchForm, setWebSearchForm] = useState(() => webSearchFormFromPayload(initial));
  const [saving, setSaving] = useState<Partial<Record<Section, boolean>>>({});
  const [capabilityErrors, setCapabilityErrors] = useState<Errors>({});

  function progress(section: Section, pending: boolean, message?: string) {
    setSaving((prev) => ({ ...prev, [section]: pending }));
    setCapabilityErrors((prev) => ({ ...prev, [section]: message }));
  }

  return {
    imageGenerationForm, setImageGenerationForm, imageGenerationSaving: !!saving.image,
    networkSafetyForm, setNetworkSafetyForm, networkSafetySaving: !!saving.safety,
    transcriptionForm, setTranscriptionForm, transcriptionSaving: !!saving.voice,
    webSearchForm, setWebSearchForm, webSearchSaving: !!saving.web,
    capabilityErrors, setCapabilityErrors, progress,
  };
}

export type CapabilitySettingsState = ReturnType<typeof useCapabilitySettingsState>;
