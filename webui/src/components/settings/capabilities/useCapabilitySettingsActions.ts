import type { TFunction } from "i18next";
import {
  imageGenerationFormFromPayload, imageGenerationNumbersValid, networkSafetyFormFromPayload,
  transcriptionFormFromPayload, transcriptionNumbersValid, webSearchDraftState, webSearchFormFromPayload, webSearchNumbersValid,
} from "@/application/settings/editors/capabilities";
import type { ApplySettingsPayload } from "@/components/settings/contracts";
import {
  updateImageGenerationSettings, updateNetworkSafetySettings, updateTranscriptionSettings, updateWebSearchSettings,
} from "@/lib/api";
import type { NanobotClient } from "@/lib/nanobot-client";
import type { ImageGenerationSettingsUpdate, SettingsPayload } from "@/lib/types";
import type { CapabilitySettingsState } from "./useCapabilitySettingsState";

interface CapabilitySettingsActionsOptions {
  state: CapabilitySettingsState;
  settings: SettingsPayload | null;
  client: NanobotClient;
  t: TFunction;
  applyPayload: ApplySettingsPayload;
  installCapabilities: (names: string[]) => Promise<boolean>;
}

export function useCapabilitySettingsActions(options: CapabilitySettingsActionsOptions) {
  const { settings, state, client, t, applyPayload, installCapabilities } = options;
  const { imageGenerationForm: image, transcriptionForm: voice, networkSafetyForm: safety, webSearchForm: web } = state;

  async function save(
    section: keyof typeof state.capabilityErrors,
    request: () => Promise<SettingsPayload | null>,
    accept: (payload: SettingsPayload) => void,
    inDialog = false,
  ) {
    state.progress(section, true);
    let error: string | undefined;
    try {
      const payload = await request();
      if (!payload) return false;
      applyPayload(payload);
      accept(payload);
      return true;
    } catch (err) {
      if (inDialog) throw err;
      const message = (err as Error).message;
      error = section === "image" && message === "image generation provider is not configured"
        ? t("settings.image.missingCredential") : message;
      return false;
    } finally {
      state.progress(section, false, error);
    }
  }

  // A response must not replace a draft edited while its request was in flight.
  function persistImage(overrides?: Pick<ImageGenerationSettingsUpdate, "extraHeaders" | "extraBody">) {
    return save("image", () => updateImageGenerationSettings(client, overrides ? { ...image, ...overrides } : image),
      (payload) => state.setImageGenerationForm((current) => current === image ? imageGenerationFormFromPayload(payload) : current),
      !!overrides);
  }
  async function saveWebSearch(apiKey?: string) {
    if (!settings || !webSearchNumbersValid(settings, web)) return false;
    const { provider, missingCredential, update } = webSearchDraftState(settings, web);
    if (!provider || (missingCredential && !apiKey)) return false;
    // Ordinary saves omit the key. Only a confirmed removal supplies an empty string.
    if (apiKey !== undefined) update.apiKey = apiKey;
    return save("web", async () => {
      if (provider.name === "olostep" && !(await installCapabilities(["olostep"]))) return null;
      return updateWebSearchSettings(client, update);
    }, (payload) => state.setWebSearchForm((current) => current !== web ? current : {
      ...webSearchFormFromPayload(payload), baseUrl: payload.web_search.base_url ?? web.baseUrl ?? "",
    }));
  }

  return {
    saveWebSearch: () => saveWebSearch(),
    saveWebSearchKey: saveWebSearch,
    resetWebSearchDraft() {
      if (settings) state.setWebSearchForm(webSearchFormFromPayload(settings));
    },
    handleWebSearchProviderChange(provider: string) {
      if (!settings) return;
      const saved = webSearchFormFromPayload(settings);
      state.setWebSearchForm((form) => ({
        provider,
        baseUrl: provider === saved.provider ? saved.baseUrl : "",
        maxResults: form.maxResults ?? saved.maxResults,
        timeout: form.timeout ?? saved.timeout,
        useJinaReader: form.useJinaReader ?? saved.useJinaReader,
      }));
    },
    async saveImageRequestSettings(overrides: Pick<ImageGenerationSettingsUpdate, "extraHeaders" | "extraBody">) {
      await persistImage(overrides);
    },
    async saveImageGenerationSettings() {
      if (!settings || !imageGenerationNumbersValid(image)) return false;
      if (image.enabled && !settings.image_generation.providers.find((row) => row.name === image.provider)?.configured) return false;
      return persistImage();
    },
    async saveTranscriptionSettings() {
      if (!settings || !transcriptionNumbersValid(voice)) return false;
      return save("voice", () => updateTranscriptionSettings(client, voice), (payload) =>
        state.setTranscriptionForm((current) => current === voice ? transcriptionFormFromPayload(payload) : current));
    },
    async saveNetworkSafetySettings() {
      if (!settings) return false;
      return save("safety", () => updateNetworkSafetySettings(client, safety), (payload) =>
        state.setNetworkSafetyForm((current) => current === safety ? networkSafetyFormFromPayload(payload) : current));
    },
  };
}
