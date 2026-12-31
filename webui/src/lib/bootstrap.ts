import type { BootstrapResponse } from "./types";
import { fetchWithTimeout } from "./http";

const SECRET_STORAGE_KEY = "nanobot-webui.bootstrap-secret";
const URL_SECRET_PARAM = "bootstrapSecret";

export class BootstrapAuthRequiredError extends Error {
  constructor(message = "bootstrap authentication required") {
    super(message);
    this.name = "BootstrapAuthRequiredError";
  }
}

export function loadSavedSecret(): string {
  try {
    return window.localStorage.getItem(SECRET_STORAGE_KEY) ?? "";
  } catch {
    return "";
  }
}

export function saveSecret(secret: string): void {
  try {
    window.localStorage.setItem(SECRET_STORAGE_KEY, secret);
  } catch {
    // ignore storage errors (private mode, etc.)
  }
}

export function clearSavedSecret(): void {
  try {
    window.localStorage.removeItem(SECRET_STORAGE_KEY);
  } catch {
    // ignore
  }
}

export function consumeUrlBootstrapSecret(): string {
  if (typeof window === "undefined") return "";
  const { hash = "", pathname, search } = window.location;
  const queryStart = hash.indexOf("?");
  if (queryStart < 0) return "";

  const params = new URLSearchParams(hash.slice(queryStart + 1));
  const secret = params.get(URL_SECRET_PARAM)?.trim() || "";
  if (!secret) return "";

  params.delete(URL_SECRET_PARAM);
  const path = hash.slice(0, queryStart) || "#/";
  const query = params.toString();
  window.history.replaceState(null, "", `${pathname}${search}${path}${query ? `?${query}` : ""}`);
  return secret;
}

export async function fetchBootstrap(
  baseUrl: string = "",
  secret: string = "",
  timeoutMs?: number,
): Promise<BootstrapResponse> {
  const headers: Record<string, string> = secret ? { "X-Nanobot-Auth": secret } : {};
  const res = await fetchWithTimeout(`${baseUrl}/webui/bootstrap`, {
    method: "GET",
    credentials: "same-origin",
    headers,
  }, timeoutMs);
  if (!res.ok) {
    const message = `bootstrap failed: HTTP ${res.status}`;
    if (res.status === 401 || res.status === 403) throw new BootstrapAuthRequiredError(message);
    throw new Error(message);
  }
  const body = (await res.json()) as BootstrapResponse;
  if (!body.ws_path) throw new Error("bootstrap response missing ws_path");
  return body;
}

export function deriveWsUrl(
  wsPath: string,
  token: string | null | undefined,
  wsUrl?: string | null,
): string {
  const page = typeof window === "undefined" ? undefined : window.location;
  const query = token ? `token=${encodeURIComponent(token)}` : "";
  const path = wsPath?.startsWith("/") ? wsPath : `/${wsPath || ""}`;
  const suffix = query ? `${path}?${query}` : path;
  if (page?.port === "5173") {
    const host = page.hostname.includes(":") ? `[${page.hostname}]` : page.hostname;
    const upstream = wsUrl && /^wss?:\/\//i.test(wsUrl) ? new URL(wsUrl) : null;
    const port = upstream?.port ?? "8765";
    return `${upstream?.protocol ?? "ws:"}//${host}${port ? `:${port}` : ""}${suffix}`;
  }
  if (wsUrl && /^(wss?|nanobot-host):\/\//i.test(wsUrl)) {
    return query ? `${wsUrl}${wsUrl.includes("?") ? "&" : "?"}${query}` : wsUrl;
  }
  const scheme = page?.protocol === "https:" ? "wss" : "ws";
  return `${scheme}://${page?.host ?? "127.0.0.1:8765"}${suffix}`;
}
