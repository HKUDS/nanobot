import type {
  ImageGenerationSettingsUpdate,
  NetworkSafetySettingsUpdate,
  SettingsPayload,
  TranscriptionSettingsUpdate,
  WebSearchSettingsUpdate,
} from "@/lib/types";
import { providerJsonValue } from "./requests";

export const limits = {
  maxImagesPerTurn: 8,
  maxDurationSec: 600,
  maxUploadMb: 100,
  maxResults: 10,
  timeout: 120,
};

function within(value: number, max: number) {
  return Number.isFinite(value) && value >= 1 && value <= max;
}

export function networkSafetyFormFromPayload(payload?: SettingsPayload | null): NetworkSafetySettingsUpdate {
  const safety = payload?.advanced;
  return {
    webuiAllowLocalServiceAccess: safety?.webui_allow_local_service_access ?? safety?.allow_local_preview_access ?? true,
    webuiDefaultAccessMode: safety?.webui_default_access_mode === "full" ? "full" : "default",
  };
}

export function imageGenerationFormFromPayload(payload?: SettingsPayload | null): ImageGenerationSettingsUpdate {
  const image = payload?.image_generation;
  return {
    enabled: image?.enabled ?? false,
    provider: image?.provider ?? "openrouter",
    model: image?.model ?? "openai/gpt-5.4-image-2",
    defaultAspectRatio: image?.default_aspect_ratio ?? "1:1",
    defaultImageSize: image?.default_image_size ?? "1K",
    maxImagesPerTurn: image?.max_images_per_turn ?? 4,
    ...(image?.request_overrides_supported && {
      extraHeaders: providerJsonValue(image.extra_headers),
      extraBody: providerJsonValue(image.extra_body),
    }),
  };
}

export function imageGenerationNumbersValid(form: ImageGenerationSettingsUpdate) {
  return within(form.maxImagesPerTurn, limits.maxImagesPerTurn);
}

export const DEFAULT_TRANSCRIPTION_SETTINGS: NonNullable<SettingsPayload["transcription"]> = {
  enabled: true,
  provider: "groq",
  provider_configured: false,
  model: "whisper-large-v3",
  language: null,
  max_duration_sec: 120,
  max_upload_mb: 25,
  providers: [],
};

export function transcriptionFormFromPayload(payload?: SettingsPayload | null): TranscriptionSettingsUpdate {
  const voice = payload?.transcription ?? DEFAULT_TRANSCRIPTION_SETTINGS;
  return {
    enabled: voice.enabled,
    provider: voice.provider,
    model: payload ? voice.model : "",
    language: voice.language ?? "",
    maxDurationSec: voice.max_duration_sec,
    maxUploadMb: voice.max_upload_mb,
  };
}

export function transcriptionNumbersValid(form: TranscriptionSettingsUpdate) {
  return within(form.maxDurationSec, limits.maxDurationSec) && within(form.maxUploadMb, limits.maxUploadMb);
}

export function webSearchFormFromPayload(payload?: SettingsPayload | null, previous?: WebSearchSettingsUpdate): WebSearchSettingsUpdate {
  const search = payload?.web_search;
  return {
    provider: search?.provider ?? "duckduckgo",
    apiKey: previous && previous.provider === search?.provider ? previous.apiKey ?? "" : "",
    baseUrl: search?.base_url ?? "",
    maxResults: search?.max_results ?? 5,
    timeout: search?.timeout ?? 30,
    useJinaReader: payload?.web.fetch.use_jina_reader ?? true,
  };
}

export function webSearchNumbersValid({ web_search }: SettingsPayload, form: WebSearchSettingsUpdate) {
  return within(form.maxResults ?? web_search.max_results, limits.maxResults)
    && within(form.timeout ?? web_search.timeout, limits.timeout);
}

export function webSearchDraftState(settings: SettingsPayload, form: WebSearchSettingsUpdate, keyEditing = false) {
  const { web_search: search, web } = settings;
  const provider = search.providers.find((row) => row.name === form.provider);
  const apiKey = form.apiKey?.trim() ?? "";
  const baseUrl = form.baseUrl?.trim() ?? "";
  const optionalKey = provider?.credential === "optional_api_key";
  const requiresKey = provider?.credential === "api_key";
  const hasExistingSecret = (requiresKey || optionalKey) && form.provider === search.provider && !!search.api_key_hint;
  const clearingOptionalKey = keyEditing && optionalKey && hasExistingSecret && !apiKey;
  const jinaReaderDirty = (form.useJinaReader ?? web.fetch.use_jina_reader) !== web.fetch.use_jina_reader;
  const { maxResults, timeout, useJinaReader } = form;
  const update: WebSearchSettingsUpdate = { provider: form.provider, maxResults, timeout, useJinaReader };
  if ((requiresKey || optionalKey) && (apiKey || (optionalKey && keyEditing))) update.apiKey = apiKey;
  if (provider?.credential === "base_url") update.baseUrl = baseUrl;
  return {
    provider,
    update,
    hasExistingSecret,
    clearingOptionalKey,
    jinaReaderDirty,
    dirty: form.provider !== search.provider || !!apiKey || clearingOptionalKey || baseUrl !== (search.base_url ?? "")
      || maxResults !== search.max_results || timeout !== search.timeout || jinaReaderDirty,
    missingCredential: requiresKey ? !apiKey && !hasExistingSecret : provider?.credential === "base_url" && !baseUrl,
  };
}
