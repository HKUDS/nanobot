import {
  createHostClipboard,
  type HostClipboardService,
} from "@opentui/core"

import { readFromSystemClipboard } from "../platform/clipboard"

const IMAGE_MIME_TYPES = [
  "image/png",
  "image/jpeg",
  "image/webp",
  "image/gif",
] as const
const TEXT_MIME_TYPE = "text/plain"
const CLIPBOARD_MIME_TYPES = [
  ...IMAGE_MIME_TYPES,
  TEXT_MIME_TYPE,
] as const
const MAX_IMAGE_BYTES = 6 * 1024 * 1024
const TEXT_DECODER = new TextDecoder()

export type ClipboardImageMimeType = typeof IMAGE_MIME_TYPES[number]

export interface ClipboardImage {
  kind: "image"
  dataUrl: string
  mimeType: ClipboardImageMimeType
}

export interface ClipboardText {
  kind: "text"
  text: string
}

export type ClipboardContent = ClipboardImage | ClipboardText

export interface ClipboardImageReader {
  read(): Promise<ClipboardContent>
  dispose(): Promise<void>
}

type ClipboardFactory = () => HostClipboardService
type SystemTextReader = () => Promise<string>

function readFailure(status: string): Error {
  if (status === "empty") return new Error("Clipboard is empty")
  if (status === "limit-exceeded") return new Error("Clipboard content is larger than 6 MB")
  if (status === "timed-out") return new Error("Clipboard read timed out")
  return new Error("Clipboard paste is unavailable")
}

export function createClipboardImageReader(
  createClipboard?: ClipboardFactory,
  readSystemText: SystemTextReader | null = createClipboard ? null : readFromSystemClipboard,
): ClipboardImageReader {
  const buildClipboard: ClipboardFactory = createClipboard
    ?? (() => createHostClipboard({ maxReadBytes: MAX_IMAGE_BYTES }))
  let clipboard: HostClipboardService | null = null
  let disposed = false

  async function fallbackText(fallbackError: Error): Promise<ClipboardText> {
    if (!readSystemText) throw fallbackError
    let text: string
    try {
      text = await readSystemText()
    } catch {
      throw fallbackError
    }
    if (!text.length) throw new Error("Clipboard is empty")
    return { kind: "text", text }
  }

  return {
    async read(): Promise<ClipboardContent> {
      if (disposed) throw new Error("Clipboard paste is unavailable")
      let result: Awaited<ReturnType<HostClipboardService["read"]>>
      try {
        clipboard ||= buildClipboard()
        result = await clipboard.read({ preferredTypes: CLIPBOARD_MIME_TYPES })
      } catch {
        return fallbackText(new Error("Clipboard paste is unavailable"))
      }
      if (result.status !== "read") {
        if (result.status === "unsupported" || result.status === "failed") {
          return fallbackText(readFailure(result.status))
        }
        throw readFailure(result.status)
      }
      const normalizedMime = result.representation.mimeType.split(";", 1)[0]?.trim().toLowerCase() ?? ""
      const bytes = result.representation.bytes
      if (normalizedMime === TEXT_MIME_TYPE) {
        const text = TEXT_DECODER.decode(bytes).replace(/\0/gu, "")
        if (!text.length) throw new Error("Clipboard is empty")
        return { kind: "text", text }
      }
      const mimeType = IMAGE_MIME_TYPES.find((candidate) => candidate === normalizedMime)
      if (!mimeType) return fallbackText(new Error("Clipboard does not contain supported text or image"))
      if (!bytes.length) throw new Error("Clipboard image is empty")
      if (bytes.length > MAX_IMAGE_BYTES) throw new Error("Clipboard content is larger than 6 MB")
      return {
        kind: "image",
        mimeType,
        dataUrl: `data:${mimeType};base64,${Buffer.from(bytes).toString("base64")}`,
      }
    },
    async dispose(): Promise<void> {
      if (disposed) return
      disposed = true
      await clipboard?.dispose()
      clipboard = null
    },
  }
}
