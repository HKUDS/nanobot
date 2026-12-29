import { useCallback, useEffect, useRef, useState } from "react";
import type { LocalAttachment } from "../../../packages/client-events/attachments";
import { encodeImage, type EncodeFailure } from "@/lib/imageEncode";
import type { WebUIIngressLimits } from "@/lib/types";

type AttachmentKind = LocalAttachment["kind"];
type AttachmentCountError = "too_many_attachments" | "too_many_videos";
export type AttachmentError = AttachmentCountError | "unsupported_type" | "empty_file" | "total_too_large"
  | "magic_mismatch" | "decode_failed" | "too_large" | "io";

export type RestoredReadyImage = {
  id?: string;
  dataUrl?: string;
  local?: LocalAttachment;
  name?: string;
  kind?: AttachmentKind;
};

export type AttachedImage = {
  id: string;
  kind: AttachmentKind;
  file: Pick<File, "name" | "size" | "type">;
  local?: LocalAttachment;
  previewUrl?: string;
  status: "encoding" | "ready" | "error";
  dataUrl?: string;
  encodedBytes?: number;
  normalized?: boolean;
  error?: AttachmentError;
};

export const MAX_ATTACHMENTS_PER_MESSAGE = 4;
export const MAX_ATTACHMENT_BYTES = 6 * 1024 * 1024;
export const MAX_TOTAL_ATTACHMENT_BYTES = 24 * 1024 * 1024;
export const MAX_VIDEO_BYTES = 20 * 1024 * 1024;
export const MAX_VIDEOS_PER_MESSAGE = 1;

function formats(types: Record<string, string>) {
  const extensions = new Map(Object.entries(types));
  const mimes = new Set(extensions.values());
  return { extensions, mimes, accept: [...mimes, ...extensions.keys()] };
}

const imageFormats = formats({
  ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".webp": "image/webp", ".gif": "image/gif",
});
const documents = formats({
  ".pdf": "application/pdf",
  ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  ".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  ".pptx": "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  ".txt": "text/plain", ".md": "text/markdown", ".csv": "text/csv",
  ".json": "application/json", ".xml": "application/xml", ".html": "text/html", ".htm": "text/html",
  ".log": "text/plain", ".yaml": "application/yaml", ".yml": "application/yaml",
  ".toml": "application/toml", ".ini": "text/plain", ".cfg": "text/plain",
});
const videos = formats({ ".mp4": "video/mp4", ".webm": "video/webm", ".mov": "video/quicktime" });
export const ACCEPT_ATTR = [...imageFormats.accept, ...documents.accept, ...videos.accept].join(",");

function extensionOf(name: string) {
  const dot = name.lastIndexOf(".");
  return dot < 0 ? "" : name.slice(dot).toLowerCase();
}

export function acceptedAttachmentKind({ name, type }: File): AttachmentKind | null {
  const ext = extensionOf(name);
  if (videos.extensions.has(ext) || videos.mimes.has(type)) return "video";
  if (documents.extensions.has(ext)) return "file";
  const unknown = !type || type === "application/octet-stream";
  if (imageFormats.mimes.has(type) || (unknown && imageFormats.extensions.has(ext))) return "image";
  return documents.mimes.has(type) ? "file" : null;
}

function positiveLimit(value: number | undefined, fallback: number) {
  return value && Number.isFinite(value) && value > 0 ? Math.floor(value) : fallback;
}

function uuid() {
  return globalThis.crypto?.randomUUID?.() ?? `img-${Date.now()}-${Math.random().toString(36).slice(2)}`;
}

function readyLocal(local: LocalAttachment): AttachedImage {
  return {
    id: uuid(), kind: local.kind, local, status: "ready", encodedBytes: local.size,
    file: { name: local.name, size: local.size, type: local.mime },
    ...(local.kind === "image" ? { previewUrl: local.url } : {}),
  };
}

function releasePreview({ previewUrl }: AttachedImage) {
  if (!previewUrl?.startsWith("blob:")) return;
  try { URL.revokeObjectURL(previewUrl); } catch { /* best effort on teardown */ }
}

function restore({ id, local, dataUrl, name, kind }: RestoredReadyImage): AttachedImage[] {
  if (local) return [readyLocal(local)];
  if (!dataUrl) return [];
  const type = /^data:([^;,]+)[;,]/.exec(dataUrl)?.[1] || "image/png";
  const fileName = name || `image.${type.split("/")[1] || "png"}`;
  let file: File;
  try {
    const binary = atob(dataUrl.split(",", 2)[1] ?? "");
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    file = new File([bytes], fileName, { type });
  } catch {
    file = new File([], fileName, { type });
  }
  if (!acceptedAttachmentKind(file)) return [];
  kind ??= type.startsWith("image/") ? "image" : type.startsWith("video/") ? "video" : "file";
  return [{
    id: id ?? uuid(), kind, file, status: "ready", dataUrl, encodedBytes: file.size,
    ...(kind === "image" ? { previewUrl: dataUrl } : {}),
  }];
}

async function encodeFile(file: File, limit: number) {
  if (file.size > limit) return { ok: false, reason: "too_large" } as const;
  try {
    const bytes = new Uint8Array(await file.arrayBuffer());
    let binary = "";
    for (let i = 0; i < bytes.length; i += 0x8000) {
      binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
    }
    const ext = extensionOf(file.name);
    const type = documents.extensions.get(ext) ?? videos.extensions.get(ext) ?? (file.type || "application/octet-stream");
    return { ok: true, dataUrl: `data:${type};base64,${btoa(binary)}`, bytes: file.size, normalized: false } as const;
  } catch {
    return { ok: false, reason: "io" } as const;
  }
}

function encodeError(reason: EncodeFailure["reason"] | "too_large"): AttachmentError {
  if (reason === "too_large_after_normalize") return "too_large";
  return reason;
}

// Videos have a separate slot and byte limit. Local files occupy slots but need no upload budget.
function remainingSlots(items: AttachedImage[], max: number) {
  const videoCount = items.filter(item => item.kind === "video").length;
  return { video: MAX_VIDEOS_PER_MESSAGE - videoCount, other: max - (items.length - videoCount) };
}

function countError(slots: ReturnType<typeof remainingSlots>, kind: AttachmentKind): AttachmentCountError | null {
  if (kind === "video") return slots.video <= 0 ? "too_many_videos" : null;
  return slots.other <= 0 ? "too_many_attachments" : null;
}

type AddOptions = { restoringDraft: boolean; id?: string };
type Rejection = { file: File; reason: AttachmentError };

export function useAttachedImages({ ingressLimits }: { ingressLimits?: WebUIIngressLimits | null } = {}) {
  const limits = ingressLimits?.attachments;
  const maxCount = positiveLimit(limits?.max_count, MAX_ATTACHMENTS_PER_MESSAGE);
  const maxFile = positiveLimit(limits?.max_file_bytes, MAX_ATTACHMENT_BYTES);
  const maxTotal = positiveLimit(limits?.max_total_bytes, MAX_TOTAL_ATTACHMENT_BYTES);
  const [images, setImages] = useState<AttachedImage[]>([]);
  const imagesRef = useRef(images);
  imagesRef.current = images;

  // Reserve slots synchronously across multiple picker/drop events before React renders.
  const append = useCallback((items: AttachedImage[]) => {
    imagesRef.current = [...imagesRef.current, ...items];
    setImages(imagesRef.current);
  }, []);
  const update = useCallback((change: (prev: AttachedImage[]) => AttachedImage[]) => {
    setImages(prev => {
      const next = change(prev);
      if (prev !== next) imagesRef.current = next;
      return next;
    });
  }, []);

  const enqueue = useCallback((files: Iterable<File>, options?: AddOptions) => {
    const rejected: Rejection[] = [];
    const pending: (AttachedImage & { file: File })[] = [];
    const current = imagesRef.current;
    const slots = remainingSlots(current, maxCount);
    const cost = (kind: AttachmentKind, size: number, encodedBytes?: number) => {
      if (kind === "video") return 0;
      return encodedBytes ?? (kind === "image" ? Math.min(size, maxFile) : size);
    };
    let total = current.reduce((sum, item) => item.local ? sum : sum + cost(item.kind, item.file.size, item.encodedBytes), 0);

    const validate = (file: File, kind: AttachmentKind): AttachmentError | null => {
      if (file.size === 0) return "empty_file";
      if (options?.restoringDraft) return null;
      if (kind !== "image" && file.size > (kind === "video" ? MAX_VIDEO_BYTES : maxFile)) return "too_large";
      return countError(slots, kind) ?? (total + cost(kind, file.size) > maxTotal ? "total_too_large" : null);
    };
    for (const file of files) {
      const kind = acceptedAttachmentKind(file);
      const reason = kind && validate(file, kind);
      if (!kind || reason) {
        rejected.push({ file, reason: reason ?? "unsupported_type" });
        continue;
      }
      slots[kind === "video" ? "video" : "other"]--;
      total += cost(kind, file.size);
      pending.push({ id: options?.id ?? uuid(), kind, file, status: "encoding",
        ...(kind === "image" ? { previewUrl: URL.createObjectURL(file) } : {}) });
    }

    if (pending.length) append(pending);
    for (const { id, file, kind } of pending) {
      queueMicrotask(() => {
        const finish = (patch: Partial<AttachedImage>) => update(prev => prev.map(item => item.id === id ? { ...item, ...patch } : item));
        const work = kind === "image" ? encodeImage(file, { maxBytes: maxFile })
          : encodeFile(file, kind === "video" ? MAX_VIDEO_BYTES : maxFile);
        work.then(
          result => finish(result.ok
            ? { status: "ready", dataUrl: result.dataUrl, encodedBytes: result.bytes, normalized: result.normalized }
            : { status: "error", error: encodeError(result.reason) }),
          () => finish({ status: "error", error: "decode_failed" }),
        );
      });
    }
    return { accepted: pending, rejected };
  }, [append, maxCount, maxFile, maxTotal, update]);

  const addLocal = useCallback((local: LocalAttachment, options?: AddOptions): AttachmentCountError | null => {
    const error = countError(remainingSlots(imagesRef.current, maxCount), local.kind);
    if (!options?.restoringDraft && error) return error;
    append([readyLocal(local)]);
    return null;
  }, [append, maxCount]);

  const remove = useCallback((id: string): { nextFocusId: string | null } => {
    let nextFocusId: string | null = null;
    update(prev => {
      const index = prev.findIndex(item => item.id === id);
      if (index < 0) return prev;
      releasePreview(prev[index]);
      nextFocusId = (prev[index + 1] ?? prev[index - 1])?.id ?? null;
      return [...prev.slice(0, index), ...prev.slice(index + 1)];
    });
    return { nextFocusId };
  }, [update]);

  const restoreReadyImages = useCallback((restored: RestoredReadyImage[]) => {
    const next = restored.flatMap(restore);
    update(prev => {
      prev.forEach(releasePreview);
      return next;
    });
  }, [update]);
  const clear = useCallback(() => restoreReadyImages([]), [restoreReadyImages]);
  useEffect(() => () => imagesRef.current.forEach(releasePreview), []);

  const encoding = images.some(img => img.status === "encoding");
  const slots = remainingSlots(images, maxCount);
  const full = slots.other <= 0 && slots.video <= 0;
  return { images, enqueue, addLocal, remove, clear, restoreReadyImages, encoding, full };
}
