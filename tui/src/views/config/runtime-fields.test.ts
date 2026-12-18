import { describe, expect, test } from "bun:test"

import {
  RUNTIME_FIELDS,
  RUNTIME_GROUPS,
  decodeSandboxCheck,
  formatRuntimeFieldValue,
  isRuntimeFieldVisible,
  parseRuntimeFieldInput,
  sandboxCheckNotice,
} from "./runtime-fields"

describe("runtime-fields", () => {
  test("matches the gateway's editable runtime keys", async () => {
    const fixture = new URL("../../../../tests/webui/fixtures/runtime-config-keys.json", import.meta.url)
    const paths: string[] = await Bun.file(fixture).json()
    expect(RUNTIME_FIELDS.map((field) => field.path).sort()).toEqual(paths.sort())
  })

  test("covers all WebUI runtime groups and enforces conditional visibility", () => {
    const groupIds = new Set(RUNTIME_GROUPS.map((g) => g.id))
    for (const field of RUNTIME_FIELDS) {
      expect(groupIds.has(field.group)).toBe(true)
    }
    const tzField = RUNTIME_FIELDS.find((f) => f.path === "agents.defaults.timezone")!
    expect(isRuntimeFieldVisible(tzField, { "agents.defaults.timezone_mode": "auto" })).toBe(false)
    expect(isRuntimeFieldVisible(tzField, { "agents.defaults.timezone_mode": "manual" })).toBe(true)

    const roBinds = RUNTIME_FIELDS.find((f) => f.path === "tools.exec.sandbox_ro_binds")!
    expect(isRuntimeFieldVisible(roBinds, { "tools.exec.sandbox": "" })).toBe(false)
    expect(isRuntimeFieldVisible(roBinds, { "tools.exec.sandbox": "bwrap" })).toBe(true)
  })

  test("formats and strictly parses numeric, nullable, and list runtime inputs", () => {
    const port = RUNTIME_FIELDS.find((f) => f.path === "gateway.port")!
    expect(parseRuntimeFieldInput(port, "19000")).toEqual({ ok: true, value: 19000 })
    expect(parseRuntimeFieldInput(port, "70000").ok).toBe(false)
    expect(parseRuntimeFieldInput(port, "abc").ok).toBe(false)

    const proxy = RUNTIME_FIELDS.find((f) => f.path === "network.proxy")!
    expect(parseRuntimeFieldInput(proxy, "   ")).toEqual({ ok: true, value: null })
    expect(parseRuntimeFieldInput(proxy, "http://127.0.0.1:7890")).toEqual({
      ok: true,
      value: "http://127.0.0.1:7890",
    })

    const ssrf = RUNTIME_FIELDS.find((f) => f.path === "tools.ssrf_whitelist")!
    expect(parseRuntimeFieldInput(ssrf, "10.0.0.0/8, 192.168.1.1\n127.0.0.1")).toEqual({
      ok: true,
      value: ["10.0.0.0/8", "192.168.1.1", "127.0.0.1"],
    })
    expect(formatRuntimeFieldValue(ssrf, ["10.0.0.0/8", "127.0.0.1"])).toBe("10.0.0.0/8, 127.0.0.1")
    expect(formatRuntimeFieldValue(ssrf, ["a", "b", "c"])).toBe("3 items")
  })

  test("decodes gateway SandboxCheck payloads and rejects phantom legacy fields", () => {
    const passed = decodeSandboxCheck({
      sandbox: {
        state: "passed",
        reason: "",
        launcher: "/usr/bin/bwrap",
        revision: "rev-1",
        supported_backend: "bwrap",
      },
    })
    expect(passed).toEqual({
      state: "passed",
      reason: "",
      launcher: "/usr/bin/bwrap",
      revision: "rev-1",
      supportedBackend: "bwrap",
    })
    expect(sandboxCheckNotice(passed)).toEqual({
      tone: "success",
      text: "Sandbox check passed (/usr/bin/bwrap)",
    })

    expect(sandboxCheckNotice(decodeSandboxCheck({
      sandbox: { state: "disabled", reason: "", launcher: null, revision: "rev-2", supported_backend: "bwrap" },
    }))).toEqual({
      tone: "warning",
      text: "Enable shell execution (tools.exec.enable) to use a sandbox.",
    })

    expect(sandboxCheckNotice(decodeSandboxCheck({
      sandbox: { state: "off", reason: "", launcher: null, revision: "rev-3", supported_backend: "bwrap" },
    }))).toEqual({
      tone: "warning",
      text: "Shell sandbox is off.",
    })

    expect(sandboxCheckNotice(decodeSandboxCheck({
      sandbox: {
        state: "unsupported",
        reason: "platform_unsupported",
        launcher: null,
        revision: "rev-4",
        supported_backend: "seatbelt",
      },
    }))).toEqual({
      tone: "error",
      text: "Choose macOS Seatbelt (sandbox-exec), which is supported on this gateway.",
    })

    expect(sandboxCheckNotice(decodeSandboxCheck({
      sandbox: {
        state: "unsupported",
        reason: "platform_unsupported",
        launcher: null,
        revision: "rev-5",
        supported_backend: null,
      },
    }))).toEqual({
      tone: "error",
      text: "Shell sandboxing is not supported on this gateway's OS.",
    })

    expect(sandboxCheckNotice(decodeSandboxCheck({
      sandbox: {
        state: "unavailable",
        reason: "launcher_missing",
        launcher: null,
        revision: "rev-6",
        supported_backend: "bwrap",
      },
    }))).toEqual({
      tone: "error",
      text: "Bubblewrap (bwrap) was not found on the gateway.",
    })

    expect(sandboxCheckNotice(decodeSandboxCheck({
      sandbox: {
        state: "unavailable",
        reason: "probe_failed",
        launcher: "/usr/bin/bwrap",
        revision: "rev-7",
        supported_backend: "bwrap",
      },
    }))).toEqual({
      tone: "error",
      text: "Sandbox isolation test failed. Check launcher installation and host limits.",
    })

    expect(sandboxCheckNotice(decodeSandboxCheck({
      sandbox: {
        state: "unavailable",
        reason: "probe_timeout",
        launcher: "/usr/bin/bwrap",
        revision: "rev-8",
        supported_backend: "bwrap",
      },
    }))).toEqual({
      tone: "error",
      text: "Sandbox check timed out. Check launcher installation and try again.",
    })

    // Phantom legacy payload without a real SandboxCheck state is rejected.
    expect(decodeSandboxCheck({ sandbox: { ok: true, status: "ready", message: "bwrap sandbox ready" } })).toBeNull()
    expect(sandboxCheckNotice(null)).toEqual({
      tone: "error",
      text: "Unexpected sandbox check response.",
    })
  })
})
