import type { TFunction } from "i18next";

import type { McpPresetInfo, ToolProgressEvent, UIMessage } from "@/lib/types";
import type { GenericToolStatus } from "./generic-tool-model";

export type McpServer = Pick<McpPresetInfo, "icons"> & { display_name?: string };

export type BranchColorToken = "brand" | "teal" | "indigo" | "stopped" | "error";

export function branchCssColor(token: BranchColorToken): string {
  switch (token) {
    case "brand":
      return "var(--traj-branch-1)";
    case "teal":
      return "var(--traj-branch-2)";
    case "indigo":
      return "var(--traj-branch-3)";
    case "stopped":
      return "var(--traj-stopped)";
    case "error":
      return "var(--traj-error)";
  }
}

export const CLI_RUN_TOOL_NAMES = new Set(["run_cli_app", "cli_anything_run"]);
export const MCP_TOOL_NAME_RE = /^mcp_([a-z0-9_-]+?)_(.+)$/i;
export const SHELL_TOOL_NAMES = new Set([
  "exec",
  "exec_command",
  "execute_command",
  "run_command",
  "run_shell",
  "shell",
  "terminal",
  "bash",
  "sh",
]);

export const STATUS_RANK: Record<GenericToolStatus, number> = {
  running: 1,
  done: 2,
  error: 3,
};

export function phaseStatus(phase: unknown): GenericToolStatus {
  return phase === "error" ? "error" : phase === "end" ? "done" : "running";
}

export function traceLines(message: UIMessage): string[] {
  if (message.traces?.length) return message.traces;
  return message.content.trim() ? [message.content] : [];
}

export function isFileEditTraceLine(line: string): boolean {
  return /^(write_file|edit_file|apply_patch)\(/.test(line.trim());
}

export function parseToolEventArgs(event: ToolProgressEvent): unknown {
  const fnArgs = (event as { function?: { arguments?: unknown } }).function?.arguments;
  const raw = fnArgs ?? event.arguments;
  if (typeof raw !== "string") return raw ?? {};
  if (!raw.trim()) return {};
  try {
    return JSON.parse(raw);
  } catch {
    return { args: [raw] };
  }
}

export function parseInlineTraceArgs(trimmedLine: string, kind: "cli" | "mcp"): unknown {
  const open = trimmedLine.indexOf("(");
  if (open < 0 || !trimmedLine.endsWith(")")) return {};
  const argsText = trimmedLine.slice(open + 1, -1).trim();
  if (!argsText) return {};
  try {
    return JSON.parse(argsText);
  } catch {
    return kind === "cli" ? { args: [argsText] } : argsText;
  }
}

export function toolProgressError(error: unknown): string | undefined {
  if (typeof error === "string") return error;
  if (error && typeof error === "object") {
    try {
      return JSON.stringify(error);
    } catch {
      return "Tool call failed";
    }
  }
  return undefined;
}

export function resolveMcpCall(
  name: string,
  rawArgs: unknown,
): { toolName: string; args: unknown } | null {
  if (MCP_TOOL_NAME_RE.test(name)) {
    return { toolName: name, args: rawArgs };
  }
  if (name === "call_tool" && rawArgs && typeof rawArgs === "object" && !Array.isArray(rawArgs)) {
    const record = rawArgs as Record<string, unknown>;
    const innerName = typeof record.name === "string" ? record.name.trim() : "";
    if (MCP_TOOL_NAME_RE.test(innerName)) {
      return { toolName: innerName, args: record.arguments ?? {} };
    }
  }
  return null;
}

const BRAND_NAME_OVERRIDES: Record<string, string> = {
  github: "GitHub",
  gitlab: "GitLab",
  openai: "OpenAI",
};

export function formatBrandName(name: string): string {
  const override = BRAND_NAME_OVERRIDES[name.toLowerCase()];
  if (override) return override;
  return name
    .split(/[-_]/)
    .filter(Boolean)
    .map((part) => `${part[0]?.toUpperCase() ?? ""}${part.slice(1)}`)
    .join(" ") || name;
}

/** Split `mcp_<server>_<tool>` preferring the longest matching catalog server prefix. */
export function splitMcpToolName(
  toolName: string,
  presets: Map<string, McpServer>,
): { serverName: string; toolShortName: string; preset?: McpServer; displayName: string } {
  const qualified = toolName.slice(4);
  let split = qualified.lastIndexOf("_");
  while (!presets.has(qualified.slice(0, split)) && split > qualified.indexOf("_")) {
    split = qualified.lastIndexOf("_", split - 1);
  }
  const serverName = qualified.slice(0, split);
  const preset = presets.get(serverName);
  const displayName = preset?.display_name || (serverName ? formatBrandName(serverName) : "MCP");
  return {
    serverName,
    toolShortName: qualified.slice(split + 1),
    preset,
    displayName,
  };
}

export function formatCliArgs(args: string[], json: boolean): string {
  return [...(json ? ["--json"] : []), ...args]
    .map((arg) => (/\s/.test(arg) ? JSON.stringify(arg) : arg))
    .join(" ");
}

export function webFetchRowLabels(
  trace: { pageTitle?: string; label: string; detail: string; host?: string; url?: string },
  rowActive: boolean,
  failed: boolean,
  t: TFunction,
): { action: string; linkText: string } {
  const action = trace.pageTitle
    ? failed
      ? t("message.agentActivity.readFailed")
      : rowActive
        ? t("message.agentActivity.reading")
        : t("message.agentActivity.read")
    : trace.label;
  return {
    action,
    linkText: trace.pageTitle || trace.detail || trace.host || trace.url || "",
  };
}
