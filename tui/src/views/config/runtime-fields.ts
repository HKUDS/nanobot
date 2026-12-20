import type { SandboxCheckNotice } from "./types"

type RuntimeFieldKind =
  | "boolean"
  | "toggle"
  | "select"
  | "number"
  | "duration"
  | "idle-compaction"
  | "text"
  | "nullable"
  | "list"

interface RuntimeGroupSpec {
  id: string
  label: string
  description: string
}

export interface RuntimeFieldSpec {
  group: string
  path: string
  label: string
  description: string
  kind: RuntimeFieldKind
  options?: readonly string[]
  when?: { path: string; value: string | boolean | readonly string[] }
  min?: number
  max?: number
  keywords?: string
}

/**
 * Mirrors nanobot/webui/settings_runtime.py (RUNTIME_CONFIG_PATHS) and
 * webui/src/components/settings/system/runtime-config-fields.ts so the TUI
 * edits the exact same validated gateway contract as the WebUI.
 */
export const RUNTIME_GROUPS: readonly RuntimeGroupSpec[] = [
  {
    id: "safety",
    label: "Workspace & safety",
    description: "Workspace isolation, remote package installs, and SSRF allowlist.",
  },
  {
    id: "shell",
    label: "Shell & sandbox",
    description: "Shell execution, OS sandbox (bwrap/seatbelt), bind mounts, timeouts, and command filters.",
  },
  {
    id: "network",
    label: "Network & proxy",
    description: "Shared HTTP/SOCKS proxy, web tool proxy usage, and custom User-Agent.",
  },
  {
    id: "execution",
    label: "Execution & limits",
    description: "Provider retries, max tool iterations, subagents, result size, and rate limits.",
  },
  {
    id: "identity",
    label: "Timezone & memory",
    description: "Timezone mode, idle compaction TTL, Dream memory, and Langfuse observability.",
  },
  {
    id: "tools",
    label: "Tools & CLI apps",
    description: "Enable or disable built-in tools and configure CLI app execution timeouts.",
  },
  {
    id: "gateway",
    label: "Gateway & storage",
    description: "Gateway bind host, health port, restart mode, and generated media directory.",
  },
]

export const RUNTIME_FIELDS: readonly RuntimeFieldSpec[] = [
  // Safety
  {
    group: "safety",
    path: "tools.restrict_to_workspace",
    label: "Restrict tools to workspace",
    description: "Prevent file and shell tools from accessing paths outside the active workspace.",
    kind: "boolean",
    keywords: "sandbox security workspace access",
  },
  {
    group: "safety",
    path: "tools.webui_allow_remote_package_install",
    label: "Allow remote package installs",
    description: "Allow installing optional channel/CLI packages from remote clients (requires local host permission).",
    kind: "boolean",
    keywords: "remote install security",
  },
  {
    group: "safety",
    path: "tools.ssrf_whitelist",
    label: "SSRF IP/CIDR allowlist",
    description: "Comma- or newline-separated private IP addresses or CIDR ranges allowed for web fetch.",
    kind: "list",
    keywords: "ssrf cidr network security whitelist",
  },

  // Shell & sandbox
  {
    group: "shell",
    path: "tools.exec.enable",
    label: "Shell execution tool",
    description: "Allow the agent to run shell commands.",
    kind: "boolean",
    keywords: "exec bash terminal command",
  },
  {
    group: "shell",
    path: "tools.exec.sandbox",
    label: "Shell sandbox",
    description: "OS sandbox backend for shell commands (none, bwrap on Linux, seatbelt on macOS).",
    kind: "select",
    options: ["", "bwrap", "seatbelt"],
    keywords: "bwrap seatbelt isolation security",
  },
  {
    group: "shell",
    path: "tools.exec.sandbox_launcher",
    label: "Sandbox launcher path",
    description: "Optional custom sandbox launcher executable path.",
    kind: "text",
    when: { path: "tools.exec.sandbox", value: ["bwrap", "seatbelt"] },
    keywords: "bwrap launcher",
  },
  {
    group: "shell",
    path: "tools.exec.sandbox_ro_binds",
    label: "Sandbox read-only binds",
    description: "Additional host paths mounted read-only inside the sandbox (one per line or comma-separated).",
    kind: "list",
    when: { path: "tools.exec.sandbox", value: ["bwrap", "seatbelt"] },
  },
  {
    group: "shell",
    path: "tools.exec.sandbox_rw_binds",
    label: "Sandbox read-write binds",
    description: "Additional host paths mounted writable inside the sandbox (one per line or comma-separated).",
    kind: "list",
    when: { path: "tools.exec.sandbox", value: ["bwrap", "seatbelt"] },
  },
  {
    group: "shell",
    path: "tools.exec.timeout",
    label: "Command timeout (seconds)",
    description: "Hard execution timeout in seconds (0 = unlimited).",
    kind: "duration",
    min: 0,
    keywords: "exec max runtime",
  },
  {
    group: "shell",
    path: "tools.exec.path_prepend",
    label: "PATH prepend",
    description: "Directories prepended to PATH for shell commands.",
    kind: "text",
  },
  {
    group: "shell",
    path: "tools.exec.path_append",
    label: "PATH append",
    description: "Directories appended to PATH for shell commands.",
    kind: "text",
  },
  {
    group: "shell",
    path: "tools.exec.allowed_env_keys",
    label: "Allowed environment keys",
    description: "Extra environment variable names exposed to shell commands.",
    kind: "list",
    keywords: "env vars",
  },
  {
    group: "shell",
    path: "tools.exec.allow_patterns",
    label: "Command allow regex patterns",
    description: "Regular expressions explicitly allowed for shell execution.",
    kind: "list",
  },
  {
    group: "shell",
    path: "tools.exec.deny_patterns",
    label: "Command deny regex patterns",
    description: "Regular expressions blocked from shell execution.",
    kind: "list",
  },

  // Network & proxy
  {
    group: "network",
    path: "network.proxy",
    label: "Shared proxy URL",
    description: "HTTP/SOCKS proxy URL used by providers and web tools with proxy enabled (empty clears).",
    kind: "nullable",
    keywords: "http socks proxy",
  },
  {
    group: "network",
    path: "tools.web.use_proxy",
    label: "Use proxy for web tools",
    description: "Route web search and web fetch requests through network.proxy.",
    kind: "boolean",
  },
  {
    group: "network",
    path: "tools.web.user_agent",
    label: "Web User-Agent",
    description: "Custom User-Agent header sent by web fetch (empty uses default).",
    kind: "nullable",
  },

  // Execution & limits
  {
    group: "execution",
    path: "agents.defaults.provider_retry_mode",
    label: "Provider retry mode",
    description: "Standard retries brief failures; persistent keeps retrying transient outages.",
    kind: "toggle",
    options: ["standard", "persistent"],
  },
  {
    group: "execution",
    path: "agents.defaults.max_tool_iterations",
    label: "Max tool iterations",
    description: "Maximum consecutive tool calls allowed per agent turn.",
    kind: "number",
    min: 1,
  },
  {
    group: "execution",
    path: "agents.defaults.max_concurrent_subagents",
    label: "Max concurrent subagents",
    description: "Maximum subagents running in parallel.",
    kind: "number",
    min: 1,
  },
  {
    group: "execution",
    path: "agents.defaults.max_tool_result_chars",
    label: "Max tool result chars",
    description: "Maximum characters retained from a single tool result.",
    kind: "number",
    min: 1,
  },
  {
    group: "execution",
    path: "agents.defaults.tool_hint_max_length",
    label: "Tool hint max length",
    description: "Character cap for compact tool call summaries (20–500).",
    kind: "number",
    min: 20,
    max: 500,
  },
  {
    group: "execution",
    path: "tools.max_session_messages_per_minute",
    label: "Max session messages / min",
    description: "Rate limit for cross-session message tool sends per minute.",
    kind: "number",
    min: 1,
  },

  // Identity, sessions, memory, observability
  {
    group: "identity",
    path: "agents.defaults.timezone_mode",
    label: "Timezone mode",
    description: "Detect system timezone automatically or pin an explicit IANA timezone.",
    kind: "toggle",
    options: ["auto", "manual"],
  },
  {
    group: "identity",
    path: "agents.defaults.timezone",
    label: "Timezone (IANA)",
    description: "Explicit IANA timezone (e.g. UTC, Asia/Shanghai, America/New_York).",
    kind: "text",
    when: { path: "agents.defaults.timezone_mode", value: "manual" },
  },
  {
    group: "identity",
    path: "agents.defaults.session_ttl_minutes",
    label: "Idle compaction (minutes)",
    description: "Compact idle chat context after N minutes (0 disables idle compaction).",
    kind: "idle-compaction",
    min: 0,
    keywords: "auto compact ttl memory",
  },
  {
    group: "identity",
    path: "agents.defaults.dream.enabled",
    label: "Dream memory consolidation",
    description: "Automatically consolidate long-term memory on schedule.",
    kind: "boolean",
  },
  {
    group: "identity",
    path: "agents.defaults.langfuse_enabled",
    label: "Langfuse tracing",
    description: "Enable Langfuse observability when LANGFUSE_* env vars are configured.",
    kind: "boolean",
    keywords: "observability telemetry",
  },

  // Built-in tools & CLI apps
  {
    group: "tools",
    path: "tools.file.enable",
    label: "File read/write tools",
    description: "Allow the agent to read, list, and edit files.",
    kind: "boolean",
  },
  {
    group: "tools",
    path: "tools.web.enable",
    label: "Web search & fetch tools",
    description: "Allow the agent to search the web and fetch URLs.",
    kind: "boolean",
  },
  {
    group: "tools",
    path: "tools.cli_apps.enable",
    label: "CLI apps tool",
    description: "Allow installing and running managed CLI app integrations.",
    kind: "boolean",
  },
  {
    group: "tools",
    path: "tools.cli_apps.install_timeout",
    label: "CLI app install timeout (s)",
    description: "Timeout in seconds when installing a CLI app (1–3600).",
    kind: "number",
    min: 1,
    max: 3600,
    when: { path: "tools.cli_apps.enable", value: true },
  },
  {
    group: "tools",
    path: "tools.cli_apps.run_timeout",
    label: "CLI app run timeout (s)",
    description: "Timeout in seconds for a single CLI app invocation (1–600).",
    kind: "number",
    min: 1,
    max: 600,
    when: { path: "tools.cli_apps.enable", value: true },
  },
  {
    group: "tools",
    path: "tools.cli_apps.catalog_ttl_seconds",
    label: "CLI catalog cache TTL (s)",
    description: "Seconds to cache the CLI app catalog (60–86400).",
    kind: "number",
    min: 60,
    max: 86400,
    when: { path: "tools.cli_apps.enable", value: true },
  },

  // Gateway & storage
  {
    group: "gateway",
    path: "gateway.host",
    label: "Gateway bind host",
    description: "Listen host for the local gateway health server (e.g. 127.0.0.1).",
    kind: "text",
  },
  {
    group: "gateway",
    path: "gateway.port",
    label: "Gateway health port",
    description: "Listen port for the gateway health server (1–65535; restart required).",
    kind: "number",
    min: 1,
    max: 65535,
  },
  {
    group: "gateway",
    path: "gateway.restart_mode",
    label: "Gateway restart mode",
    description: "Strategy used when restarting the gateway (auto, exec, spawn, or exit).",
    kind: "select",
    options: ["auto", "exec", "spawn", "exit"],
  },
  {
    group: "gateway",
    path: "tools.image_generation.save_dir",
    label: "Generated images directory",
    description: "Relative subdirectory inside media/ where generated images are stored.",
    kind: "text",
  },
]

export function isRuntimeFieldVisible(
  field: RuntimeFieldSpec,
  runtimeConfig: Record<string, unknown>,
): boolean {
  if (!field.when) return true
  const current = runtimeConfig[field.when.path]
  if (Array.isArray(field.when.value)) {
    return typeof current === "string" && field.when.value.includes(current)
  }
  return current === field.when.value
}

export function formatRuntimeFieldValue(field: RuntimeFieldSpec, value: unknown): string {
  if (field.kind === "boolean") return value === true ? "On" : "Off"
  if (field.kind === "select" || field.kind === "toggle") {
    const str = typeof value === "string" ? value : ""
    return str || "None"
  }
  if (field.kind === "duration") {
    const num = typeof value === "number" ? value : 0
    return num === 0 ? "Unlimited (0s)" : `${num}s`
  }
  if (field.kind === "idle-compaction") {
    const num = typeof value === "number" ? value : 0
    return num === 0 ? "Off (0m)" : `${num} min`
  }
  if (field.kind === "number") {
    return typeof value === "number" ? String(value) : "(default)"
  }
  if (field.kind === "list") {
    if (!Array.isArray(value) || value.length === 0) return "(none)"
    return value.length <= 2 ? value.map(String).join(", ") : `${value.length} items`
  }
  if (typeof value === "string" && value.trim()) return value
  return "(none)"
}

export function runtimeFieldInitialInput(field: RuntimeFieldSpec, value: unknown): string {
  if (field.kind === "list") {
    return Array.isArray(value) ? value.map(String).join("\n") : ""
  }
  if (value === null || value === undefined) return ""
  return String(value)
}

export function parseRuntimeFieldInput(
  field: RuntimeFieldSpec,
  raw: string,
): { ok: true; value: unknown } | { ok: false; error: string } {
  const trimmed = raw.trim()
  if (field.kind === "nullable") {
    return { ok: true, value: trimmed || null }
  }
  if (field.kind === "text") {
    return { ok: true, value: trimmed }
  }
  if (field.kind === "number" || field.kind === "duration" || field.kind === "idle-compaction") {
    if (!trimmed) return { ok: false, error: "Enter an integer value." }
    const num = Number(trimmed)
    if (!Number.isInteger(num)) return { ok: false, error: "Must be a whole integer." }
    if (field.min !== undefined && num < field.min) {
      return { ok: false, error: `Must be at least ${field.min}.` }
    }
    if (field.max !== undefined && num > field.max) {
      return { ok: false, error: `Must be at most ${field.max}.` }
    }
    return { ok: true, value: num }
  }
  if (field.kind === "list") {
    const items = raw
      .split(/[\r\n,]+/)
      .map((item) => item.trim())
      .filter(Boolean)
    return { ok: true, value: items }
  }
  return { ok: true, value: trimmed }
}

export function runtimeFieldSearchText(field: RuntimeFieldSpec): string {
  const group = RUNTIME_GROUPS.find((g) => g.id === field.group)
  return `${group?.label ?? ""} ${field.label} ${field.path} ${field.description} ${field.keywords ?? ""}`.toLowerCase()
}

type SandboxCheckState =
  | "disabled"
  | "off"
  | "unsupported"
  | "unchecked"
  | "unavailable"
  | "passed"

type SandboxBackend = "bwrap" | "seatbelt"

interface SandboxCheckResult {
  state: SandboxCheckState
  reason: string
  launcher: string | null
  revision: string
  supportedBackend: SandboxBackend | null
}

const SANDBOX_CHECK_STATES = new Set<string>([
  "disabled",
  "off",
  "unsupported",
  "unchecked",
  "unavailable",
  "passed",
])

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

export function decodeSandboxCheck(payload: unknown): SandboxCheckResult | null {
  if (!isRecord(payload) || !isRecord(payload.sandbox)) return null
  const sandbox = payload.sandbox
  if (typeof sandbox.state !== "string" || !SANDBOX_CHECK_STATES.has(sandbox.state)) return null
  const supportedBackend: SandboxBackend | null =
    sandbox.supported_backend === "bwrap" || sandbox.supported_backend === "seatbelt"
      ? sandbox.supported_backend
      : null
  return {
    state: sandbox.state as SandboxCheckState,
    reason: typeof sandbox.reason === "string" ? sandbox.reason.trim() : "",
    launcher: typeof sandbox.launcher === "string" && sandbox.launcher.trim()
      ? sandbox.launcher.trim()
      : null,
    revision: typeof sandbox.revision === "string" ? sandbox.revision : "",
    supportedBackend,
  }
}

function sandboxLauncherName(backend: SandboxBackend | null): string {
  if (backend === "bwrap") return "Bubblewrap (bwrap)"
  if (backend === "seatbelt") return "macOS Seatbelt (sandbox-exec)"
  return "Sandbox launcher"
}

function sandboxReasonText(reason: string, backend: SandboxBackend | null): string {
  const launcher = sandboxLauncherName(backend)
  switch (reason) {
    case "launcher_missing":
      return `${launcher} was not found on the gateway.`
    case "path_not_absolute":
      return "Sandbox launcher path must be an absolute path."
    case "not_executable":
      return "Sandbox launcher path must point to an executable file."
    case "agent_writable":
      return "Sandbox launcher is in an agent-writable path."
    case "unprotected_installation":
      return "Sandbox launcher or a parent directory is writable by a non-root user."
    case "path_unavailable":
      return "Sandbox path cannot be read on the gateway."
    case "platform_unsupported":
      return backend
        ? `Choose ${launcher}, which is supported on this gateway.`
        : "Shell sandboxing is not supported on this gateway's OS."
    case "probe_failed":
      return "Sandbox isolation test failed. Check launcher installation and host limits."
    case "probe_timeout":
      return "Sandbox check timed out. Check launcher installation and try again."
    default:
      return `Sandbox unavailable (${reason}).`
  }
}

export function sandboxCheckNotice(result: SandboxCheckResult | null): SandboxCheckNotice {
  if (!result) return { tone: "error", text: "Unexpected sandbox check response." }
  if (result.state === "passed") {
    return {
      tone: "success",
      text: result.launcher
        ? `Sandbox check passed (${result.launcher})`
        : "Sandbox check passed",
    }
  }
  if (result.state === "disabled") {
    return { tone: "warning", text: "Enable shell execution (tools.exec.enable) to use a sandbox." }
  }
  if (result.state === "off") {
    return { tone: "warning", text: "Shell sandbox is off." }
  }
  if (result.state === "unchecked") {
    return { tone: "warning", text: "Sandbox has not been checked yet." }
  }
  if (result.reason) {
    return { tone: "error", text: sandboxReasonText(result.reason, result.supportedBackend) }
  }
  if (result.state === "unsupported") {
    return { tone: "error", text: "This sandbox method is not supported on this gateway's OS." }
  }
  return { tone: "error", text: "Sandbox launcher is unavailable." }
}
