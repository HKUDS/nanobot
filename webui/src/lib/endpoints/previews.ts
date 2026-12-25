import type { FilePreviewPayload, FileReferenceMetadata } from "../types";
import { request, sessionPath } from "./transport";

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

function filePreview<T>(token: string, key: string, path: string, base: string, mode?: "metadata" | "probe") {
  const query = new URLSearchParams({ path });
  if (mode) query.set(mode, "1");
  return request<T>(`${base}${sessionPath(key)}/file-preview?${query}`, token, { cache: "no-store" });
}

export async function fetchFilePreview(token: string, key: string, path: string, base = "") {
  return filePreview<FilePreviewPayload>(token, key, path, base);
}

export async function fetchFileReferenceMetadata(token: string, key: string, path: string) {
  return filePreview<FileReferenceMetadata>(token, key, path, "", "metadata");
}

export async function fetchFilePreviewAvailability(token: string, key: string, path: string, base = "") {
  const payload = await filePreview<{ available?: boolean }>(token, key, path, base, "probe");
  return payload.available !== false;
}
