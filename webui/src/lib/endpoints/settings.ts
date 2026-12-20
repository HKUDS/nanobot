import type {
  ImageGenerationSettingsUpdate, NetworkSafetySettingsUpdate, SettingsPayload,
  TranscriptionSettingsUpdate, WebSearchSettingsUpdate,
} from "../types";
import { fetchWithTimeout } from "../http";
import { type WebUIMutationTransport, request, mutation, ApiError } from "./transport";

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

export async function fetchSettingsUsage(
  token: string,
  options: { details?: boolean; cached?: NonNullable<SettingsPayload["usage"]>; signal?: AbortSignal } = {},
): Promise<NonNullable<SettingsPayload["usage"]>> {
  const headers: Record<string, string> = { Authorization: `Bearer ${token}` };
  if (options.cached?.revision) headers["If-None-Match"] = `W/"${options.cached.revision}"`;
  const response = await fetchWithTimeout(`/api/settings/usage${options.details ? "?details=true" : ""}`, {
    headers, credentials: "same-origin", cache: "no-store", signal: options.signal,
  });
  if (response.status === 304 && options.cached) return options.cached;
  if (!response.ok) throw new ApiError(response.status, `HTTP ${response.status}`);
  return await response.json() as NonNullable<SettingsPayload["usage"]>;
}

export async function updateWebSearchSettings(
  transport: WebUIMutationTransport,
  update: WebSearchSettingsUpdate,
): Promise<SettingsPayload> {
  return mutation<SettingsPayload>(
    transport,
    "settings.web_search.update",
    {
      provider: update.provider,
      ...(update.apiKey !== undefined ? { api_key: update.apiKey } : {}),
      ...(update.baseUrl !== undefined ? { base_url: update.baseUrl } : {}),
      ...(update.maxResults !== undefined ? { max_results: update.maxResults } : {}),
      ...(update.timeout !== undefined ? { timeout: update.timeout } : {}),
      ...(update.useJinaReader !== undefined
        ? { use_jina_reader: update.useJinaReader }
        : {}),
    },
  );
}

export async function updateNetworkSafetySettings(
  transport: WebUIMutationTransport,
  update: NetworkSafetySettingsUpdate,
): Promise<SettingsPayload> {
  return mutation<SettingsPayload>(
    transport,
    "settings.network_safety.update",
    {
      webui_allow_local_service_access: update.webuiAllowLocalServiceAccess,
      webui_default_access_mode: update.webuiDefaultAccessMode,
    },
  );
}

export async function updateImageGenerationSettings(
  transport: WebUIMutationTransport,
  update: ImageGenerationSettingsUpdate,
): Promise<SettingsPayload> {
  return mutation<SettingsPayload>(
    transport,
    "settings.image_generation.update",
    {
      enabled: update.enabled,
      provider: update.provider,
      model: update.model,
      default_aspect_ratio: update.defaultAspectRatio,
      default_image_size: update.defaultImageSize,
      max_images_per_turn: update.maxImagesPerTurn,
      ...(update.extraHeaders !== undefined ? { extra_headers: update.extraHeaders } : {}),
      ...(update.extraBody !== undefined ? { extra_body: update.extraBody } : {}),
    },
  );
}

export async function updateTranscriptionSettings(
  transport: WebUIMutationTransport,
  update: TranscriptionSettingsUpdate,
): Promise<SettingsPayload> {
  return mutation<SettingsPayload>(
    transport,
    "settings.transcription.update",
    {
      enabled: update.enabled,
      provider: update.provider,
      model: update.model,
      language: update.language,
      max_duration_sec: update.maxDurationSec,
      max_upload_mb: update.maxUploadMb,
    },
  );
}


export async function updateRuntimeConfigSettings(
  transport: WebUIMutationTransport,
  values: Record<string, import("@/lib/types").RuntimeConfigValue>,
): Promise<SettingsPayload> {
  return mutation<SettingsPayload>(transport, "settings.runtime_config.update", { values });
}

export async function checkSandboxSettings(
  transport: WebUIMutationTransport,
): Promise<{ sandbox: import("@/lib/types").SandboxCheck }> {
  return mutation(transport, "settings.sandbox.check", {});
}

export function starPromptAction(
  transport: WebUIMutationTransport,
  action: "claim" | "dismiss",
): Promise<{ show: boolean }> {
  return mutation<{ show: boolean }>(transport, `star_prompt.${action}`);
}
