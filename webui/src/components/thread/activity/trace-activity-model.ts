import type { TFunction } from "i18next";

import { activityStatus, namedToolStatus, type GenericToolStatus } from "./generic-tool-model";
import { safeActivityDetail, summarizeShellCommand } from "./activity-text";
import { parseArgs, recordOf, SHELL_TOOL_NAMES, stringField } from "./tool-event-utils";
import { presentWebSearchAction } from "./web-search-model";
import { displayWebHost, formatCompactWebUrl, parseSafeActivityHttpUrl } from "./web-url";

interface TraceDescription {
  kind: "search" | "tool" | "done" | "trace";
  label: string;
  detail: string;
  fullDetail?: string;
  aside?: string;
  icon?: "terminal";
  monoTarget?: boolean;
  url?: string;
  host?: string;
  pageTitle?: string;
}

export function describeTraceLine(
  line: string,
  status: GenericToolStatus,
  t: TFunction,
  result?: unknown,
): TraceDescription {
  const trimmed = line.trim();
  const match = /^([a-zA-Z0-9_.-]+)\((.*)\)$/.exec(trimmed);
  const name = match?.[1].toLowerCase().split(".").pop() || "";
  const raw = match?.[2] ?? "";
  const text = raw.trim();
  const args = text ? parseArgs(text, value => value.replace(/^["']|["']$/g, "")) : undefined;
  if (/search/i.test(name)) {
    const query = stringField(args, ["query", "q", "text"]) || raw;
    return { kind: "search", ...presentWebSearchAction(query, status, name === "x_search" ? "x" : "web", t) };
  }
  const read = /fetch|read|open/i.test(name);
  if (read || /\b(fetch(?:ing|ed)?|read(?:ing)?|opened?|opening)\b/i.test(trimmed)) {
    const url = traceUrl(args, trimmed);
    if (read || url) {
      const target = stringField(args, ["path", "file_path", "url"]) || raw || trimmed;
      const pageTitle = url ? webPageTitle(result) : "";
      return {
        kind: "tool",
        label: pageTitle || activityStatus(t, status, "reading", "read", "readFailed"),
        detail: url ? formatCompactWebUrl(url) : /^https?:\/\//i.test(target.trim())
          ? t("message.agentActivity.privateAddress") : safeActivityDetail(target),
        url: url?.href,
        host: url ? displayWebHost(url.hostname) : undefined,
        ...(pageTitle ? { pageTitle } : {}),
      };
    }
  }
  if (SHELL_TOOL_NAMES.has(name)) {
    const command = typeof args === "string" ? args : stringField(args, ["command", "cmd", "script", "input"], false);
    return describeShellTrace(command || trimmed, status, t);
  }
  if (name === "write_file" || name === "edit_file" || name === "apply_patch") {
    const path = stringField(args, ["path", "file_path"]);
    return {
      kind: "tool",
      monoTarget: true,
      label: name === "write_file" ? activityStatus(t, status, "writingFile", "wroteFile", "writeFileFailed")
        : activityStatus(t, status, "editingFile", "editedFile", "editFileFailed"),
      detail: path ? safeActivityDetail(path) : "",
    };
  }
  if (name) return { kind: "tool", label: namedToolStatus(t, status, name), detail: "" };
  if (/done|complete|success/i.test(trimmed)) {
    return { kind: "done", label: t("message.agentActivity.completedStep"), detail: safeActivityDetail(trimmed) };
  }
  return {
    kind: status === "done" ? "done" : "trace",
    label: activityStatus(t, status, "working", "completedStep", "stepFailed"),
    detail: safeActivityDetail(trimmed),
  };
}

function webPageTitle(result: unknown): string {
  const title = typeof result === "string" ? result.match(/^#\s+(.+)$/m)?.[1].trim() : recordOf(result).title;
  return typeof title === "string" ? safeActivityDetail(title) : "";
}

function describeShellTrace(command: string, status: GenericToolStatus, t: TFunction): TraceDescription {
  if (/^(?:\/(?:usr\/)?bin\/)?date(?:\s|$)/i.test(command.trim())) {
    return {
      kind: "tool",
      label: activityStatus(t, status, "checkingCurrentTime", "checkedCurrentTime", "checkCurrentTimeFailed"),
      detail: "",
    };
  }
  const summary = summarizeShellCommand(command, t);
  return {
    kind: "tool",
    icon: "terminal",
    monoTarget: true,
    label: activityStatus(t, status, "runningCommand", "ranCommand", "commandFailed"),
    detail: summary.detail,
    ...(summary.fullCommand ? { fullDetail: summary.fullCommand } : {}),
    ...(summary.aside ? { aside: summary.aside } : {}),
  };
}

function traceUrl(args: unknown, fallback: string): URL | null {
  for (const candidate of [...urlCandidates(args), fallback]) {
    if (typeof candidate !== "string") continue;
    const url = parseSafeActivityHttpUrl(candidate);
    if (url) return url;
    const embedded = candidate.match(/https?:\/\/[^\s"'<>),]+/i)?.[0];
    const link = embedded && parseSafeActivityHttpUrl(embedded);
    if (link) return link;
  }
  return null;
}

function urlCandidates(value: unknown): unknown[] {
  if (typeof value === "string") return [value];
  if (Array.isArray(value)) return value.slice(0, 6).flatMap(urlCandidates);
  const { url, uri, href, link } = recordOf(value);
  return [url, uri, href, link];
}
