import { describe, expect, test } from "bun:test"
import type { ClipboardReadOptions, ClipboardReadResult, HostClipboardService } from "@opentui/core"

import { createClipboardImageReader } from "./clipboard-image"

function clipboard(result: ClipboardReadResult, onRead?: (options: ClipboardReadOptions) => void) {
  let disposed = false
  const service = {
    maxWriteBytes: 1,
    read: async (options) => {
      onRead?.(options)
      return result
    },
    writeText: async () => ({ status: "unsupported" as const }),
    clear: async () => ({ status: "unsupported" as const }),
    dispose: async () => { disposed = true },
  } satisfies HostClipboardService
  return { service, disposed: () => disposed }
}

describe("clipboard image reader", () => {
  test("reads native clipboard images ahead of plain text, falls back to system text, and reports failure statuses without native details", async () => {
    let requestedTypes: readonly string[] = []
    const fake = clipboard({
      status: "read",
      representation: { mimeType: "image/png", bytes: Uint8Array.from([0, 1, 2, 255]) },
    }, (options) => { requestedTypes = options.preferredTypes })
    const reader = createClipboardImageReader(() => fake.service)

    expect(await reader.read()).toEqual({
      kind: "image",
      mimeType: "image/png",
      dataUrl: "data:image/png;base64,AAEC/w==",
    })
    expect(requestedTypes).toEqual([
      "image/png",
      "image/jpeg",
      "image/webp",
      "image/gif",
      "text/plain",
    ])
    await reader.dispose()
    expect(fake.disposed()).toBeTrue()

    const textFake = clipboard({
      status: "read",
      representation: {
        mimeType: "text/plain;charset=utf-8",
        bytes: new TextEncoder().encode("你好世界 🚀 ∑∫√π"),
      },
    })
    const textReader = createClipboardImageReader(() => textFake.service)
    expect(await textReader.read()).toEqual({
      kind: "text",
      text: "你好世界 🚀 ∑∫√π",
    })
    await textReader.dispose()

    const fallbackFake = clipboard({ status: "unsupported" })
    const fallbackReader = createClipboardImageReader(
      () => fallbackFake.service,
      async () => "fallback 中文 ∑π",
    )
    expect(await fallbackReader.read()).toEqual({
      kind: "text",
      text: "fallback 中文 ∑π",
    })
    await fallbackReader.dispose()

    const emptyFallback = createClipboardImageReader(
      () => clipboard({ status: "unsupported" }).service,
      async () => "",
    )
    await expect(emptyFallback.read()).rejects.toThrow("Clipboard is empty")
    await emptyFallback.dispose()

    for (const [status, message] of [
      ["empty", "Clipboard is empty"],
      ["limit-exceeded", "Clipboard content is larger than 6 MB"],
      ["timed-out", "Clipboard read timed out"],
      ["unsupported", "Clipboard paste is unavailable"],
    ] as const) {
      const failing = clipboard({ status })
      const failingReader = createClipboardImageReader(() => failing.service)
      await expect(failingReader.read()).rejects.toThrow(message)
      await failingReader.dispose()
    }
  })
})
