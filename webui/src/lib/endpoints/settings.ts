import type {
  ImageGenerationSettingsUpdate, NetworkSafetySettingsUpdate, RuntimeConfigValue, SandboxCheck,
  SettingsPayload, TranscriptionSettingsUpdate, WebSearchSettingsUpdate,
} from "../types";
import {
  ApiError, fetchUncached, mutation, mutationEndpoint, optionalFields, request, type WebUIMutationTransport,
} from "./transport";

const settingsReads = new WeakMap<WebUIMutationTransport, Map<string, Promise<SettingsPayload>>>();

export function fetchSettings(
  token: string,
  base: string = "",
  scope?: WebUIMutationTransport,
): Promise<SettingsPayload> {
  const load = () => request<SettingsPayload>(`${base}/api/settings`, token);
  if (!scope) return load();
  let reads = settingsReads.get(scope);
  if (!reads) {
    reads = new Map();
    settingsReads.set(scope, reads);
  }
  const key = JSON.stringify([base, token]);
  const pending = reads.get(key);
  if (pending) return pending;
  const read = load().finally(() => reads.delete(key));
  reads.set(key, read);
  return read;
}

export function stopGatewayInstance(transport: WebUIMutationTransport): Promise<{ status: "stopping" }> {
  return mutation(transport, "gateway.stop", {});
}

type Usage = NonNullable<SettingsPayload["usage"]>;

export async function fetchSettingsUsage(
  token: string,
  options: { details?: boolean; cached?: Usage; signal?: AbortSignal } = {},
): Promise<Usage> {
  const url = `/api/settings/usage${options.details ? "?details=true" : ""}`;
  const revision = options.cached?.revision;
  const response = await fetchUncached(url, token, options.signal, revision && `W/"${revision}"`);
  if (response.status === 304 && options.cached) return options.cached;
  if (!response.ok) throw new ApiError(response.status, `HTTP ${response.status}`);
  return await response.json() as Usage;
}

export const updateWebSearchSettings = /*#__PURE__*/ mutationEndpoint<SettingsPayload, [update: WebSearchSettingsUpdate]>(
  "settings.web_search.update",
  update => ({
    provider: update.provider,
    ...optionalFields(update, "apiKey", "baseUrl", "maxResults", "timeout", "useJinaReader"),
  }),
);

export const updateNetworkSafetySettings = /*#__PURE__*/ mutationEndpoint<SettingsPayload, [update: NetworkSafetySettingsUpdate]>(
  "settings.network_safety.update",
  update => ({
    webui_allow_local_service_access: update.webuiAllowLocalServiceAccess,
    webui_default_access_mode: update.webuiDefaultAccessMode,
  }),
);

export const updateImageGenerationSettings = /*#__PURE__*/ mutationEndpoint<SettingsPayload, [update: ImageGenerationSettingsUpdate]>(
  "settings.image_generation.update",
  update => ({
    enabled: update.enabled,
    provider: update.provider,
    model: update.model,
    default_aspect_ratio: update.defaultAspectRatio,
    default_image_size: update.defaultImageSize,
    max_images_per_turn: update.maxImagesPerTurn,
    ...optionalFields(update, "extraHeaders", "extraBody"),
  }),
);

export const updateTranscriptionSettings = /*#__PURE__*/ mutationEndpoint<SettingsPayload, [update: TranscriptionSettingsUpdate]>(
  "settings.transcription.update",
  update => ({
    enabled: update.enabled,
    provider: update.provider,
    model: update.model,
    language: update.language,
    max_duration_sec: update.maxDurationSec,
    max_upload_mb: update.maxUploadMb,
  }),
);

export const updateRuntimeConfigSettings = /*#__PURE__*/ mutationEndpoint<SettingsPayload, [values: Record<string, RuntimeConfigValue>]>(
  "settings.runtime_config.update", values => ({ values }),
);

export const checkSandboxSettings = /*#__PURE__*/ mutationEndpoint<{ sandbox: SandboxCheck }>("settings.sandbox.check");

export function starPromptAction(
  transport: WebUIMutationTransport,
  action: "claim" | "dismiss",
): Promise<{ show: boolean }> {
  return mutation(transport, `star_prompt.${action}`);
}
