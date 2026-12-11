import { describe, expect, test } from "bun:test"

import {
  RUNTIME_FIELDS,
  RUNTIME_GROUPS,
  formatRuntimeFieldValue,
  isRuntimeFieldVisible,
  parseRuntimeFieldInput,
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
})
