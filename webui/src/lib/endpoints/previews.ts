import type { FilePreviewPayload, FileReferenceMetadata } from "../types";
import { request } from "./transport";

export interface LinkPreviewData {
  title: string;
  description: string;
  domain: string;
  image: string | null;
}

export function fetchLinkPreview(token: string, url: string): Promise<LinkPreviewData | null> {
  return request("/api/link-preview", token, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ url }),
    cache: "no-store",
  });
}

export async function fetchFilePreview(
  token: string,
  key: string,
  path: string,
  base: string = "",
): Promise<FilePreviewPayload> {
  const query = new URLSearchParams({ path });
  return request(`${base}/api/sessions/${encodeURIComponent(key)}/file-preview?${query}`, token, { cache: "no-store" });
}

export async function fetchFileReferenceMetadata(
  token: string,
  key: string,
  path: string,
): Promise<FileReferenceMetadata> {
  const query = new URLSearchParams({ path, metadata: "1" });
  return request(`/api/sessions/${encodeURIComponent(key)}/file-preview?${query}`, token, { cache: "no-store" });
}

export async function fetchFilePreviewAvailability(
  token: string,
  key: string,
  path: string,
  base: string = "",
): Promise<boolean> {
  const query = new URLSearchParams({ path, probe: "1" });
  const payload = await request<{ available?: boolean }>(
    `${base}/api/sessions/${encodeURIComponent(key)}/file-preview?${query}`,
    token,
    { cache: "no-store" },
  );
  return payload.available !== false;
}
