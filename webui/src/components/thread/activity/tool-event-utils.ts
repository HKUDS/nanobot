import type { TFunction } from "i18next";

import type { McpServerIcon, ToolProgressEvent, UIMessage } from "@/lib/types";
import type { GenericToolStatus } from "./generic-tool-model";

export type McpServer = {
  display_name?: string;
  icons?: McpServerIcon[];
  toolIcons?: Record<string, McpServerIcon[]>;
};

const branchColors = {
  brand: "var(--traj-branch-1)",
  teal: "var(--traj-branch-2)",
  indigo: "var(--traj-branch-3)",
  stopped: "var(--traj-stopped)",
  error: "var(--traj-error)",
};
export type BranchColorToken = keyof typeof branchColors;
export const branchCssColor = (token: BranchColorToken) => branchColors[token];

export const CLI_RUN_TOOL_NAMES = new Set(["run_cli_app", "cli_anything_run"]);
const MCP_TOOL_NAME_RE = /^mcp_([a-z0-9_-]+?)_(.+)$/i;
export const SHELL_TOOL_NAMES = new Set([
  "exec", "exec_command", "execute_command", "run_command", "run_shell", "shell", "terminal", "bash", "sh",
]);

export const STATUS_RANK: Record<GenericToolStatus, number> = { running: 1, done: 2, error: 3 };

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

type NestedCall = ToolProgressEvent & { function?: { name?: unknown; arguments?: unknown } };

export function toolEventName(event: NestedCall): string {
  const name = event.function?.name;
  return typeof name === "string" ? name : typeof event.name === "string" ? event.name : "";
}

export function parseArgs(raw: string, fallback: (text: string) => unknown): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    return fallback(raw);
  }
}

const cliArgs = (text: string) => ({ args: [text] });

export function parseToolEventArgs(event: NestedCall, preserveRaw = true): unknown {
  const raw = event.function?.arguments ?? event.arguments;
  if (typeof raw !== "string") return raw ?? {};
  return raw.trim() ? parseArgs(raw, preserveRaw ? cliArgs : () => ({})) : {};
}

export function recordOf(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

export function toolEventArguments(event: ToolProgressEvent) {
  return recordOf(parseToolEventArgs(event, false));
}

export function stringField(value: unknown, keys: string[], trim = true): string {
  const args = recordOf(value);
  for (const key of keys) {
    const field = args[key];
    if (typeof field === "string" && field.trim()) return trim ? field.trim() : field;
  }
  return "";
}

export function parseInlineTraceArgs(trimmedLine: string, kind: "cli" | "mcp"): unknown {
  const open = trimmedLine.indexOf("(");
  const text = open >= 0 && trimmedLine.endsWith(")") && trimmedLine.slice(open + 1, -1).trim();
  return text ? parseArgs(text, kind === "cli" ? cliArgs : raw => raw) : {};
}

export function toolProgressError(error: unknown): string | undefined {
  if (typeof error === "string") return error;
  if (!error || typeof error !== "object") return;
  try {
    return JSON.stringify(error);
  } catch {
    return "Tool call failed";
  }
}

export function resolveMcpCall(name: string, args: unknown): { toolName: string; args: unknown } | null {
  if (name === "call_tool") {
    const nested = recordOf(args);
    name = typeof nested.name === "string" ? nested.name.trim() : "";
    args = nested.arguments ?? {};
  }
  return MCP_TOOL_NAME_RE.test(name) ? { toolName: name, args } : null;
}

const BRAND_NAME_OVERRIDES: Record<string, string> = { github: "GitHub", gitlab: "GitLab", openai: "OpenAI" };

export function formatBrandName(name: string): string {
  return BRAND_NAME_OVERRIDES[name.toLowerCase()] || name.split(/[-_]/).filter(Boolean)
    .map(part => part[0].toUpperCase() + part.slice(1)).join(" ") || name;
}

export function splitMcpToolName(toolName: string, presets: Map<string, McpServer>): {
  serverName: string; toolShortName: string; preset?: McpServer; displayName: string;
} {
  const qualified = toolName.slice(4);
  let split = qualified.lastIndexOf("_");
  while (!presets.has(qualified.slice(0, split)) && split > qualified.indexOf("_")) {
    split = qualified.lastIndexOf("_", split - 1);
  }
  const serverName = qualified.slice(0, split);
  const preset = presets.get(serverName);
  const displayName = preset?.display_name || (serverName ? formatBrandName(serverName) : "MCP");
  return { serverName, toolShortName: qualified.slice(split + 1), preset, displayName };
}

export function formatCliArgs(args: string[], json: boolean): string {
  return [...(json ? ["--json"] : []), ...args]
    .map(arg => /\s/.test(arg) ? JSON.stringify(arg) : arg)
    .join(" ");
}

export function webFetchRowLabels(
  trace: { pageTitle?: string; label: string; detail: string; host?: string; url?: string },
  rowActive: boolean, failed: boolean, t: TFunction,
) {
  const key = failed ? "readFailed" : rowActive ? "reading" : "read";
  const action = trace.pageTitle ? t(`message.agentActivity.${key}`) : trace.label;
  return { action, linkText: trace.pageTitle || trace.detail || trace.host || trace.url || "" };
}
