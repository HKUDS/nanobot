import type { GatewayRequests } from "../../../../packages/client-core/gateway-requests";
import { fetchWithTimeout, RequestTimeoutError } from "../http";

export const API_MUTATION_TIMEOUT_MS = 20_000;
export const PACKAGE_MUTATION_TIMEOUT_MS = 150_000;
export class ApiError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
    this.name = "ApiError";
  }
}

export function isRequestTimeout(cause: unknown): boolean {
  return cause instanceof RequestTimeoutError
    || (cause instanceof ApiError && (cause.status === 408 || cause.status === 504));
}

export type WebUIMutationTransport = Pick<GatewayRequests, "requestMutation">;

export function sessionPath(key: string, taskId?: string) {
  const path = `/api/sessions/${encodeURIComponent(key)}`;
  return taskId === undefined ? path : `${path}/subagents/${encodeURIComponent(taskId)}`;
}

export function fetchUncached(url: string, token: string, signal?: AbortSignal, etag?: string) {
  return fetchWithTimeout(url, {
    headers: { Authorization: `Bearer ${token}`, ...(etag ? { "If-None-Match": etag } : {}) },
    credentials: "same-origin",
    cache: "no-store",
    signal,
  });
}

export async function request<T>(
  url: string,
  token: string,
  init?: RequestInit,
  timeoutMs?: number,
): Promise<T> {
  const res = await fetchWithTimeout(
    url,
    {
      ...(init ?? {}),
      headers: {
        ...(init?.headers ?? {}),
        Authorization: `Bearer ${token}`,
      },
      credentials: "same-origin",
    },
    timeoutMs,
  );
  if (!res.ok) {
    const text = typeof res.text === "function" ? (await res.text()).trim() : "";
    let message = text;
    if (text.startsWith("{")) {
      try {
        const payload: unknown = JSON.parse(text);
        if (payload && typeof payload === "object") {
          const error = (payload as { error?: unknown }).error;
          if (typeof error === "string" && error.trim()) message = error.trim();
        }
      } catch {
        // Preserve non-JSON error bodies exactly as returned by the gateway.
      }
    }
    throw new ApiError(res.status, message || `HTTP ${res.status}`);
  }
  const contentType = res.headers?.get?.("content-type") ?? "";
  if (contentType && !contentType.toLowerCase().includes("application/json")) {
    const text = typeof res.text === "function" ? await res.text() : "";
    const isHtml = text.trimStart().toLowerCase().startsWith("<!doctype");
    throw new ApiError(
      res.status,
      isHtml
        ? "Gateway returned WebUI HTML instead of JSON. Restart nanobot gateway and try again."
        : "Gateway returned a non-JSON response.",
    );
  }
  return (await res.json()) as T;
}

export function readEndpoint<T>(path: string) {
  return (token: string, base = "") => request<T>(`${base}${path}`, token);
}

export function resourceEndpoint<Result, Args extends unknown[]>(url: (...args: Args) => string) {
  return async (token: string, ...args: Args) => request<Result>(url(...args), token);
}

// Only send explicitly selected settings. False, zero and null are meaningful updates.
export function optionalFields<T extends object>(source: T, ...keys: (keyof T & string)[]) {
  const payload: Record<string, unknown> = {};
  for (const key of keys) {
    const value = source[key];
    if (value !== undefined) payload[key.replace(/[A-Z]/g, c => `_${c.toLowerCase()}`)] = value;
  }
  return payload;
}

// Keep the async boundary of the public endpoints, including payload construction errors.
export function mutationEndpoint<Result, Args extends unknown[] = []>(
  action: string,
  payload: (...args: Args) => Record<string, unknown> = () => ({}),
  timeoutMs?: number,
) {
  return async (transport: WebUIMutationTransport, ...args: Args) =>
    mutation<Result>(transport, action, payload(...args), timeoutMs);
}

export async function mutation<T>(
  transport: WebUIMutationTransport,
  action: string,
  payload: Record<string, unknown> = {},
  timeoutMs: number = API_MUTATION_TIMEOUT_MS,
): Promise<T> {
  try {
    return await transport.requestMutation<T>(action, payload, timeoutMs);
  } catch (reason) {
    const status = (
      typeof reason === "object"
      && reason !== null
      && "status" in reason
      && typeof reason.status === "number"
    ) ? reason.status : 500;
    const message = reason instanceof Error ? reason.message : "WebUI mutation failed";
    throw new ApiError(status, message);
  }
}
