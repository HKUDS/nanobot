/**
 * Validate image bytes independently of filenames and normalize to TARGET_MAX_BYTES
 * before base64 encoding. Used by the Worker and the main-thread fallback.
 * Returns {ok: true, dataUrl, bytes, normalized} or {ok: false, reason}.
 */

/// <reference lib="webworker" />


export type EncodeInput = {
  id: string;
  file: File;
};

type EncodeSuccess = {
  id: string;
  ok: true;
  dataUrl: string;
  bytes: number;
  width?: number;
  height?: number;
  /** True iff the Worker re-encoded the image to hit the size budget. */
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


/** Encoded image byte budget before base64; the server's supplied ingress limits still apply. */
const TARGET_MAX_BYTES = 6 * 1024 * 1024;

/** Long-edge pixel cap when we resize a large image. 2048 keeps retina UIs
 * crisp while bounding decode cost and matching most LLM vision tiers'
 * internal downscale target. */
const NORMALIZE_MAX_EDGE = 2048;

/** JPEG/WebP quality during normalization. 0.85 is the sweet spot — visually
 * lossless for content photography, ~30% smaller than libjpeg default. */
const WEBP_QUALITY = 0.85;

/** PNG / GIF kept as PNG after normalization so crisp UI screenshots stay
 * lossless. JPEG / WebP re-encode as WebP for better compression. */
const NORMALIZE_LOSSY_MIMES = new Set(["image/jpeg", "image/webp"]);

const SUPPORTED_MIMES = new Set([
  "image/png",
  "image/jpeg",
  "image/webp",
  "image/gif",
]);


/** Sniff the first 12 bytes; returns the canonical MIME or ``null``.
 *
 * Covers PNG, JPEG, WebP, GIF — the same whitelist honoured by the server.
 */
function sniffImageMime(bytes: Uint8Array): string | null {
  if (bytes.length >= 8) {
    if (
      bytes[0] === 0x89 &&
      bytes[1] === 0x50 &&
      bytes[2] === 0x4e &&
      bytes[3] === 0x47 &&
      bytes[4] === 0x0d &&
      bytes[5] === 0x0a &&
      bytes[6] === 0x1a &&
      bytes[7] === 0x0a
    ) {
      return "image/png";
    }
  }
  if (bytes.length >= 3) {
    if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
      return "image/jpeg";
    }
  }
  if (bytes.length >= 6) {
    const g1 =
      bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46 &&
      bytes[3] === 0x38 && bytes[5] === 0x61;
    if (g1 && (bytes[4] === 0x37 || bytes[4] === 0x39)) {
      return "image/gif";
    }
  }
  if (bytes.length >= 12) {
    const riff =
      bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46;
    const webp =
      bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50;
    if (riff && webp) return "image/webp";
  }
  return null;
}


function readImageDimensions(
  bytes: Uint8Array,
  mime: string,
): { width: number; height: number } | undefined {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (mime === "image/png" && bytes.length >= 24) {
    const width = view.getUint32(16, false);
    const height = view.getUint32(20, false);
    if (width > 0 && height > 0) return { width, height };
  }
  if (mime === "image/gif" && bytes.length >= 10) {
    const width = view.getUint16(6, true);
    const height = view.getUint16(8, true);
    if (width > 0 && height > 0) return { width, height };
  }
  if (mime === "image/webp" && bytes.length >= 30) {
    const chunk = String.fromCharCode(bytes[12], bytes[13], bytes[14], bytes[15]);
    if (chunk === "VP8X") {
      const width = 1 + (bytes[24] | (bytes[25] << 8) | (bytes[26] << 16));
      const height = 1 + (bytes[27] | (bytes[28] << 8) | (bytes[29] << 16));
      if (width > 0 && height > 0) return { width, height };
    } else if (chunk === "VP8 " && bytes[23] === 0x9d && bytes[24] === 0x01 && bytes[25] === 0x2a) {
      const width = view.getUint16(26, true) & 0x3fff;
      const height = view.getUint16(28, true) & 0x3fff;
      if (width > 0 && height > 0) return { width, height };
    } else if (chunk === "VP8L" && bytes[20] === 0x2f) {
      const bits = view.getUint32(21, true);
      const width = (bits & 0x3fff) + 1;
      const height = ((bits >>> 14) & 0x3fff) + 1;
      if (width > 0 && height > 0) return { width, height };
    }
  }
  if (mime === "image/jpeg" && bytes.length >= 4) {
    let offset = 2;
    while (offset + 8 < bytes.length) {
      if (bytes[offset] !== 0xff) {
        offset += 1;
        continue;
      }
      let marker = bytes[offset + 1];
      while (marker === 0xff && offset + 2 < bytes.length) {
        offset += 1;
        marker = bytes[offset + 1];
      }
      offset += 2;
      if (marker === 0xd8 || marker === 0xd9 || (marker >= 0xd0 && marker <= 0xd7) || marker === 0x01) {
        continue;
      }
      if (offset + 2 > bytes.length) break;
      const segLen = view.getUint16(offset, false);
      if (segLen < 2 || offset + segLen > bytes.length) break;
      const isSof =
        (marker >= 0xc0 && marker <= 0xc3) ||
        (marker >= 0xc5 && marker <= 0xc7) ||
        (marker >= 0xc9 && marker <= 0xcb) ||
        (marker >= 0xcd && marker <= 0xcf);
      if (isSof && segLen >= 7) {
        const height = view.getUint16(offset + 3, false);
        const width = view.getUint16(offset + 5, false);
        if (width > 0 && height > 0) return { width, height };
        break;
      }
      offset += segLen;
    }
  }
  return undefined;
}

function bufferToBase64(buf: ArrayBuffer): string {
  // Bound fromCharCode's argument list to avoid engine argument-count limits.
  const bytes = new Uint8Array(buf);
  let binary = "";
  const CHUNK = 0x8000;
  for (let i = 0; i < bytes.length; i += CHUNK) {
    binary += String.fromCharCode.apply(
      null,
      bytes.subarray(i, i + CHUNK) as unknown as number[],
    );
  }
  return self.btoa(binary);
}

function computeScaledDims(
  srcW: number,
  srcH: number,
  maxEdge: number,
): { w: number; h: number } {
  const longest = Math.max(srcW, srcH);
  if (longest <= maxEdge) return { w: srcW, h: srcH };
  const scale = maxEdge / longest;
  return {
    w: Math.max(1, Math.round(srcW * scale)),
    h: Math.max(1, Math.round(srcH * scale)),
  };
}

async function normalize(
  file: File,
  sourceMime: string,
): Promise<{ dataUrl: string; bytes: number; width: number; height: number } | { error: EncodeFailure["reason"] }> {
  const targetMime = NORMALIZE_LOSSY_MIMES.has(sourceMime)
    ? "image/webp"
    : "image/png";
  let bitmap: ImageBitmap;
  try {
    bitmap = await createImageBitmap(file);
  } catch {
    return { error: "decode_failed" };
  }
  const { w, h } = computeScaledDims(bitmap.width, bitmap.height, NORMALIZE_MAX_EDGE);
  try {
    const canvas = new OffscreenCanvas(w, h);
    const ctx = canvas.getContext("2d", { alpha: true });
    if (!ctx) {
      bitmap.close();
      return { error: "decode_failed" };
    }
    ctx.imageSmoothingQuality = "high";
    ctx.drawImage(bitmap, 0, 0, w, h);
    bitmap.close();
    const options: ImageEncodeOptions = { type: targetMime };
    if (targetMime === "image/webp") options.quality = WEBP_QUALITY;
    const blob = await canvas.convertToBlob(options);
    if (blob.size > TARGET_MAX_BYTES) {
      return { error: "too_large_after_normalize" };
    }
    const buf = await blob.arrayBuffer();
    const dataUrl = `data:${targetMime};base64,${bufferToBase64(buf)}`;
    return { dataUrl, bytes: blob.size, width: w, height: h };
  } catch {
    try {
      bitmap.close();
    } catch {
      // bitmap already closed
    }
    return { error: "decode_failed" };
  }
}

export async function encodeImageInWorker(
  input: EncodeInput,
): Promise<EncodeResponse> {
  const { id, file } = input;
  const origBytes = file.size;

  let buffer: ArrayBuffer;
  try {
    buffer = await file.arrayBuffer();
  } catch {
    return { id, ok: false, reason: "io" };
  }

  const head = new Uint8Array(buffer.slice(0, 12));
  const sniffed = sniffImageMime(head);
  if (!sniffed) return { id, ok: false, reason: "magic_mismatch" };
  if (!SUPPORTED_MIMES.has(sniffed)) {
    return { id, ok: false, reason: "invalid_mime" };
  }

  if (origBytes <= TARGET_MAX_BYTES) {
    const dims = readImageDimensions(new Uint8Array(buffer), sniffed);
    const dataUrl = `data:${sniffed};base64,${bufferToBase64(buffer)}`;
    return {
      id,
      ok: true,
      dataUrl,
      bytes: origBytes,
      ...(dims ?? {}),
      normalized: false,
    };
  }

  const result = await normalize(file, sniffed);
  if ("error" in result) {
    return { id, ok: false, reason: result.error };
  }
  return {
    id,
    ok: true,
    dataUrl: result.dataUrl,
    bytes: result.bytes,
    width: result.width,
    height: result.height,
    normalized: true,
  };
}

// Only attach the message listener when running *inside* a Worker so the same
// module can be imported by tests (and by the thin ``imageEncode.ts`` wrapper
// in the main thread, which also calls ``encodeImageInWorker`` as a
// fall-through path when the Worker isn't available).

declare const self: DedicatedWorkerGlobalScope;

if (
  typeof self !== "undefined" &&
  typeof (self as unknown as { importScripts?: unknown }).importScripts ===
    "function"
) {
  self.addEventListener("message", async (event: MessageEvent<EncodeInput>) => {
    const response = await encodeImageInWorker(event.data);
    self.postMessage(response);
  });
}
