import { fetchWithTimeout } from "../http";
import type {
  PluginJobActionResult,
  PluginJobsPayload,
  PluginWebUIAuthorizeResult,
  PluginWebUICatalogPayload,
  PluginWebUIDocumentPayload,
} from "../types";
import {
  ApiError,
  mutation,
  readEndpoint,
  request,
  type WebUIMutationTransport,
} from "./transport";

export const fetchPluginWebuiCatalog = /*#__PURE__*/ readEndpoint<PluginWebUICatalogPayload>(
  "/api/webui/plugin-views",
);

export const fetchPluginJobs = /*#__PURE__*/ readEndpoint<PluginJobsPayload>(
  "/api/webui/plugin-jobs",
);

export async function approvePluginJob(
  transport: WebUIMutationTransport,
  params: {
    jobId: string;
    sessionKey?: string | null;
    shareResult?: boolean;
  },
): Promise<PluginJobActionResult> {
  return mutation<PluginJobActionResult>(
    transport,
    "plugin_jobs.approve",
    {
      jobId: params.jobId,
      ...(params.sessionKey ? { sessionKey: params.sessionKey } : {}),
      ...(params.shareResult !== undefined ? { shareResult: params.shareResult } : {}),
    },
  );
}

export async function denyPluginJob(
  transport: WebUIMutationTransport,
  jobId: string,
): Promise<PluginJobActionResult> {
  return mutation<PluginJobActionResult>(
    transport,
    "plugin_jobs.deny",
    { jobId },
  );
}

export async function cancelPluginJob(
  transport: WebUIMutationTransport,
  jobId: string,
): Promise<PluginJobActionResult> {
  return mutation<PluginJobActionResult>(
    transport,
    "plugin_jobs.cancel",
    { jobId },
  );
}

export async function fetchPluginWebuiDocument(
  token: string,
  plugin: string,
  viewId: string,
  options: { base?: string; signal?: AbortSignal } = {},
): Promise<PluginWebUIDocumentPayload> {
  const base = options.base ?? "";
  const url = `${base}/api/webui/plugin-views/${encodeURIComponent(plugin)}/${encodeURIComponent(viewId)}`;
  return request<PluginWebUIDocumentPayload>(
    url,
    token,
    options.signal ? { signal: options.signal } : undefined,
  );
}

export async function authorizePluginWebuiViews(
  transport: WebUIMutationTransport,
  params: {
    plugin: string;
    enabled: boolean;
    fingerprint?: string;
    views?: string[];
  },
): Promise<PluginWebUIAuthorizeResult> {
  return mutation<PluginWebUIAuthorizeResult>(
    transport,
    "plugin_views.authorize",
    {
      plugin: params.plugin,
      enabled: params.enabled,
      ...(params.fingerprint !== undefined ? { fingerprint: params.fingerprint } : {}),
      ...(params.views !== undefined ? { views: params.views } : {}),
    },
  );
}

export class PluginWebUIBackendError extends ApiError {
  code: string;

  constructor(status: number, code: string, message: string) {
    super(status, message);
    this.name = "PluginWebUIBackendError";
    this.code = code;
  }
}

export async function requestPluginWebuiBackend(
  token: string,
  params: {
    plugin: string;
    viewId: string;
    authorizationEpoch: string;
    method: string;
    requestParams: Record<string, unknown>;
    base?: string;
    signal?: AbortSignal;
    timeoutMs?: number;
  },
): Promise<unknown> {
  const base = params.base ?? "";
  const url = `${base}/api/webui/plugin-views/${encodeURIComponent(params.plugin)}/${encodeURIComponent(params.viewId)}/request`;
  const res = await fetchWithTimeout(
    url,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${token}`,
      },
      credentials: "same-origin",
      body: JSON.stringify({
        method: params.method,
        params: params.requestParams,
        authorizationEpoch: params.authorizationEpoch,
      }),
      signal: params.signal,
    },
    params.timeoutMs ?? 10_000,
  );
  const text = typeof res.text === "function" ? (await res.text()).trim() : "";
  let parsed: unknown = null;
  if (text.startsWith("{")) {
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = null;
    }
  }
  if (!res.ok) {
    if (parsed && typeof parsed === "object" && "error" in parsed) {
      const errObj = (parsed as { error?: unknown }).error;
      if (errObj && typeof errObj === "object") {
        const code = typeof (errObj as { code?: unknown }).code === "string"
          ? (errObj as { code: string }).code
          : "request_failed";
        const message = typeof (errObj as { message?: unknown }).message === "string"
          ? (errObj as { message: string }).message
          : `HTTP ${res.status}`;
        throw new PluginWebUIBackendError(res.status, code, message);
      }
      if (typeof errObj === "string" && errObj.trim()) {
        throw new PluginWebUIBackendError(res.status, "request_failed", errObj.trim());
      }
    }
    throw new PluginWebUIBackendError(res.status, "request_failed", text || `HTTP ${res.status}`);
  }
  if (!parsed || typeof parsed !== "object" || (parsed as { ok?: unknown }).ok !== true) {
    throw new PluginWebUIBackendError(502, "invalid_result", "Invalid plugin runtime response.");
  }
  return (parsed as { result?: unknown }).result;
}
