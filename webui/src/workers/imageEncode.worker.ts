/// <reference lib="webworker" />


type EncodeInput = {
  id: string;
  file: File;
  maxBytes?: number;
};

type EncodeSuccess = {
  id: string;
  ok: true;
  dataUrl: string;
  bytes: number;
  normalized: boolean;
};

export type EncodeFailure = {
  id: string;
  ok: false;
  reason:
    | "invalid_mime"
    | "magic_mismatch"
    | "too_large_after_normalize"
    | "decode_failed"
    | "io";
};

export type EncodeResponse = EncodeSuccess | EncodeFailure;


const TARGET_MAX_BYTES = 6 * 1024 * 1024;

const NORMALIZE_MAX_EDGE = 2048;

const WEBP_QUALITY = 0.85;

const NORMALIZE_AS = new Map([
  ["image/png", "image/png"],
  ["image/jpeg", "image/webp"],
  ["image/webp", "image/webp"],
  ["image/gif", "image/png"],
]);

function sniffImageMime(buffer: ArrayBuffer): string | null {
  // One code unit per byte, including non-ASCII magic and the RIFF length field.
  const head = String.fromCharCode(...new Uint8Array(buffer, 0, Math.min(buffer.byteLength, 12)));
  if (head.startsWith("\x89PNG\r\n\x1a\n")) return "image/png";
  if (head.startsWith("\xff\xd8\xff")) return "image/jpeg";
  if (head.startsWith("GIF87a") || head.startsWith("GIF89a")) return "image/gif";
  if (head.startsWith("RIFF") && head.startsWith("WEBP", 8)) return "image/webp";
  return null;
}

function encoded(id: string, buf: ArrayBuffer, mime: string, size: number, normalized: boolean): EncodeSuccess {
  const bytes = new Uint8Array(buf);
  let binary = "";
  // Passing the whole image to fromCharCode.apply can exceed the engine's argument limit.
  const CHUNK = 0x8000;
  for (let i = 0; i < bytes.length; i += CHUNK) {
    binary += String.fromCharCode.apply(
      null,
      bytes.subarray(i, i + CHUNK) as unknown as number[],
    );
  }
  const dataUrl = `data:${mime};base64,${self.btoa(binary)}`;
  return { id, ok: true, dataUrl, bytes: size, normalized };
}

async function normalize(id: string, file: File, targetMime: string, maxBytes: number): Promise<EncodeResponse> {
  let bitmap: ImageBitmap | undefined;
  try {
    bitmap = await createImageBitmap(file);
    let { width: w, height: h } = bitmap;
    const longest = Math.max(w, h);
    if (longest > NORMALIZE_MAX_EDGE) {
      const scale = NORMALIZE_MAX_EDGE / longest;
      w = Math.max(1, Math.round(w * scale));
      h = Math.max(1, Math.round(h * scale));
    }
    const canvas = new OffscreenCanvas(w, h);
    const ctx = canvas.getContext("2d", { alpha: true });
    if (!ctx) {
      bitmap.close();
      return { id, ok: false, reason: "decode_failed" };
    }
    ctx.imageSmoothingQuality = "high";
    ctx.drawImage(bitmap, 0, 0, w, h);
    bitmap.close();
    const options: ImageEncodeOptions = { type: targetMime };
    if (targetMime === "image/webp") options.quality = WEBP_QUALITY;
    const blob = await canvas.convertToBlob(options);
    if (blob.size > maxBytes) return { id, ok: false, reason: "too_large_after_normalize" };
    return encoded(id, await blob.arrayBuffer(), blob.type || targetMime, blob.size, true);
  } catch {
    try {
      bitmap?.close();
    } catch {
      // bitmap already closed
    }
    return { id, ok: false, reason: "decode_failed" };
  }
}

export async function encodeImageInWorker(
  input: EncodeInput,
): Promise<EncodeResponse> {
  const { id, file } = input;
  const maxBytes = typeof input.maxBytes === "number" && Number.isFinite(input.maxBytes) && input.maxBytes > 0
    ? Math.floor(input.maxBytes)
    : TARGET_MAX_BYTES;
  const origBytes = file.size;

  let buffer: ArrayBuffer;
  try {
    buffer = await file.arrayBuffer();
  } catch {
    return { id, ok: false, reason: "io" };
  }

  const sniffed = sniffImageMime(buffer);
  if (!sniffed) return { id, ok: false, reason: "magic_mismatch" };
  const targetMime = NORMALIZE_AS.get(sniffed);
  if (!targetMime) return { id, ok: false, reason: "invalid_mime" };
  if (origBytes <= maxBytes) return encoded(id, buffer, sniffed, origBytes, false);
  return await normalize(id, file, targetMime, maxBytes);
}

declare const self: DedicatedWorkerGlobalScope;

if (typeof self !== "undefined" && typeof self.importScripts === "function") {
  self.addEventListener("message", async (event: MessageEvent<EncodeInput>) => {
    const response = await encodeImageInWorker(event.data);
    self.postMessage(response);
  });
}
