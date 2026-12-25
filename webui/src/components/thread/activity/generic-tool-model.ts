import type { TFunction } from "i18next";

import { compactActivityPath, redactActivityText, truncateMiddle } from "./activity-text";
import { CLI_RUN_TOOL_NAMES, parseArgs, recordOf } from "./tool-event-utils";

export type GenericToolStatus = "running" | "done" | "error";
type ToolFamily = "content-search" | "file-search" | "list" | "read" | "memory" | "generic";

// Only these scalar fields may be exposed in the activity surface. rg's argv is handled separately.
const DISPLAY_FIELDS = [
  "query", "pattern", "glob", "path", "file_path", "url", "action", "key", "label", "task",
  "name", "channel", "chat_id", "session_id", "session_key", "to", "ui_summary",
] as const;
interface ToolField {
  key: typeof DISPLAY_FIELDS[number] | "args";
  value: string;
}

interface GenericToolTrace {
  name: string;
  family: ToolFamily;
  groupKey: string;
  fields: ToolField[];
  collectedSource: boolean;
}

export interface GenericToolRunItem {
  trace: GenericToolTrace;
  status: GenericToolStatus;
  error?: string;
}

const families = new Map<string, ToolFamily>();
function register(family: ToolFamily, names: string[]) {
  for (const name of names) families.set(name, family);
}
register("content-search", ["grep", "rg", "ripgrep", "search_code", "search_content", "search_files_content", "find_text"]);
register("file-search", ["find", "find_file", "find_files", "glob", "search_files"]);
register("list", ["list_dir", "list_directory", "list_files", "ls"]);
register("read", ["read", "read_file", "read_text_file"]);
register("memory", ["memory_search", "search_memory", "recall_memory"]);

const EXCLUDED_TOOLS = new Set([
  ...CLI_RUN_TOOL_NAMES, "apply_patch", "clock", "edit_file", "exec", "exec_session", "exec_command",
  "execute_command", "run_command", "run_shell", "shell", "terminal", "web_fetch", "web_search", "x_search", "write_file",
]);

export function parseGenericToolTrace(line: string): GenericToolTrace | null {
  const match = /^([a-zA-Z0-9_.-]+)\((.*)\)$/.exec(line.trim());
  if (!match) return null;
  const qualified = match[1].toLowerCase();
  const name = qualified.split(".").pop() || qualified;
  if (EXCLUDED_TOOLS.has(name) || name.startsWith("mcp_")) return null;
  const family = families.get(name) ?? "generic";
  const fields = safeFields(name, match[2]);
  const collectedSource = fields.some(field => isCollectedSourcePath(field.value));
  const scope = family === "generic" ? name : collectedSource ? "collected" : "workspace";
  let groupKey = `${family}:${scope}`;
  if (name === "subagent" || name === "local_trigger") {
    groupKey += `:${fields.find(field => field.key === "action")?.value.toLowerCase() ?? ""}`;
  }
  return { name, family, groupKey, fields, collectedSource };
}

function safeFields(name: string, raw: string): ToolField[] {
  if (!raw.trim()) return [];
  const args = parseArgs(raw, () => undefined);
  if (name === "subagent" && typeof args === "string") return [{ key: "action", value: args.trim() }];
  const record = recordOf(args);
  const fields: ToolField[] = [];
  for (const key of DISPLAY_FIELDS) {
    const value = record[key];
    if (typeof value !== "string") continue;
    const trimmed = value.trim();
    if (!trimmed || (key === "session_key" && !trimmed.startsWith("@"))) continue;
    fields.push({ key, value: trimmed });
  }
  const argv = record.args;
  if (name === "rg" && Array.isArray(argv) && argv.every(arg => typeof arg === "string")) {
    const value = argv.map(arg => arg && !/[\s"']/u.test(arg) ? arg : JSON.stringify(arg)).join(" ");
    fields.push({ key: "args", value });
  }
  return fields;
}

// Pick the key before translating: a running row never needs both terminal translations.
type Labels = [running: string, done: string, error: string];
const delegate: Labels = ["delegatingTask", "delegatedTask", "delegateTaskFailed"];
const screenshot: Labels = ["capturingScreenshot", "capturedScreenshot", "captureScreenshotFailed"];
const labels = new Map<string, Labels>([
  ["generate_image", ["generatingImage", "generatedImage", "generateImageFailed"]],
  ["spawn", delegate],
  ["subagent:create", delegate],
  ["subagent:check", ["checkingSubtask", "checkedSubtask", "checkSubtaskFailed"]],
  ["subagent:send", ["messagingSubtask", "queuedSubtaskMessage", "messageSubtaskFailed"]],
  ["subagent:cancel", ["stoppingSubtask", "requestedSubtaskStop", "stopSubtaskFailed"]],
  ["subagent", ["managingSubtasks", "managedSubtasks", "manageSubtasksFailed"]],
  ["message", ["sendingMessage", "sentMessage", "sendMessageFailed"]],
  ["learn_about_runtime", ["inspectingRuntime", "inspectedRuntime", "inspectRuntimeFailed"]],
  ["cron:add", ["schedulingAutomation", "scheduledAutomation", "scheduleAutomationFailed"]],
  ["cron:remove", ["removingAutomation", "removedAutomation", "removeAutomationFailed"]],
  ["cron", ["checkingAutomations", "checkedAutomations", "checkAutomationsFailed"]],
  ["create_goal", ["startingLongTask", "startedLongTask", "startLongTaskFailed"]],
  ["update_goal", ["updatingLongTask", "updatedLongTask", "updateLongTaskFailed"]],
  ["list_exec_sessions", ["checkingRunningCommands", "checkedRunningCommands", "checkRunningCommandsFailed"]],
  ["search_sessions", ["searchingSessions", "searchedSessions", "searchSessionsFailed"]],
  ["read_session", ["readingSession", "readSession", "readSessionFailed"]],
  ["send_session_message", ["sendingSessionMessage", "sentSessionMessage", "sendSessionMessageFailed"]],
  ["local_trigger:create", ["creatingTrigger", "createdTrigger", "createTriggerFailed"]],
  ["local_trigger:remove", ["removingTrigger", "removedTrigger", "removeTriggerFailed"]],
  ["local_trigger:enable", ["enablingTrigger", "enabledTrigger", "enableTriggerFailed"]],
  ["local_trigger:disable", ["disablingTrigger", "disabledTrigger", "disableTriggerFailed"]],
  ["local_trigger", ["checkingTriggers", "checkedTriggers", "checkTriggersFailed"]],
  ["tool_search", ["searchingTools", "searchedTools", "searchToolsFailed"]],
  ["call_tool", ["callingTool", "calledTool", "callToolFailed"]],
  ["screenshot", screenshot],
  ["capture_screenshot", screenshot],
]);

function activityLabels(family: ToolFamily, collected: boolean, name: string, action: string): Labels | undefined {
  switch (family) {
    case "content-search": return collected
      ? ["reviewingSources", "reviewedSources", "reviewSourcesFailed"]
      : ["searchingFiles", "searchedFiles", "searchFilesFailed"];
    case "file-search": return ["findingFiles", "foundFiles", "findFilesFailed"];
    case "list": return ["listingFiles", "listedFiles", "listFilesFailed"];
    case "read": return collected
      ? ["readingSource", "readSource", "readSourceFailed"]
      : ["readingFile", "readFile", "readFileFailed"];
    case "memory": return ["searchingMemory", "searchedMemory", "searchMemoryFailed"];
    case "generic": return labels.get(`${name}:${action}`) ?? labels.get(name);
  }
}

type DisplayValues = Partial<Record<ToolField["key"], string>>;

export function describeGenericToolRun(items: GenericToolRunItem[], t: TFunction) {
  const { family = "generic", name = "tool", fields = [] } = items[0]?.trace ?? {};
  const values: DisplayValues = {};
  for (const field of fields) values[field.key] ??= field.value;
  const paths = new Set<string>();
  let status: GenericToolStatus = "done";
  let collected = true;
  for (const item of items) {
    if (item.status === "error" || status === "done") status = item.status;
    collected &&= item.trace.collectedSource;
    for (const field of item.trace.fields) {
      if (field.key === "path" || field.key === "file_path") paths.add(field.value);
    }
  }
  const target = name === "call_tool" ? values.name : undefined;
  const keys = target ? undefined : activityLabels(family, collected, name, values.action?.toLowerCase() ?? "");
  const label = keys ? activityStatus(t, status, ...keys) : namedToolStatus(t, status, target || name);
  const search = family === "content-search" || family === "file-search" || family === "memory"
    || name === "search_sessions" || name === "tool_search";
  const aside = paths.size > 1 ? t("message.agentActivity.files", { count: paths.size })
    : items.length <= 1 ? "" : t(search ? "message.agentActivity.searches" : "message.agentActivity.actions", { count: items.length });
  return { status, label, detail: items.length === 1 ? activityDetail(values, family, name) : "", aside };
}

function activityDetail(fields: DisplayValues, family: ToolFamily, name: string): string {
  if (name === "rg") return safeText(fields.args);
  if (family === "content-search") return quote(fields.query || fields.pattern);
  if (family === "file-search") return compactDetail(fields.glob || fields.query || fields.pattern || fields.path);
  if (family === "list" || family === "read") return compactDetail(fields.path || fields.file_path);
  if (family === "memory") return quote(fields.query);
  switch (name) {
    case "spawn":
    case "subagent": return safeText(fields.label || compactDetail(fields.task));
    case "message": return safeText(fields.channel);
    case "learn_about_runtime": return safeText(fields.key);
    case "cron":
    case "local_trigger": return safeText(fields.name);
    case "create_goal": return safeText(fields.ui_summary);
    case "update_goal": return safeText(fields.action);
    case "search_sessions":
    case "tool_search": return quote(fields.query);
    case "read_session": return fields.session_key?.startsWith("@") ? safeText(fields.session_key) : quote(fields.query);
    case "send_session_message": return safeText(fields.to);
    default: return "";
  }
}

function compactDetail(value?: string): string {
  if (!value) return "";
  const normalized = redactActivityText(value).replace(/\\/g, "/");
  return isCollectedSourcePath(normalized)
    ? truncateMiddle(normalized.split("/").pop() || "collected source", 64)
    : truncateMiddle(compactActivityPath(normalized), 88);
}

function safeText(value?: string): string {
  return value ? truncateMiddle(redactActivityText(value).replace(/\s+/g, " ").trim(), 88) : "";
}

function quote(value?: string): string {
  const safe = safeText(value);
  return safe ? `“${safe}”` : "";
}

export function activityStatus(t: TFunction, status: GenericToolStatus, ...[running, done, error]: Labels): string {
  return t(`message.agentActivity.${status === "running" ? running : status === "done" ? done : error}`);
}

export function humanToolName(name: string) {
  const words = name
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/[._-]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
  return words && words[0].toUpperCase() + words.slice(1);
}

export function namedToolStatus(t: TFunction, status: GenericToolStatus, name: string): string {
  const key = status === "running" ? "runningTool" : status === "done" ? "completedTool" : "completeToolFailed";
  return t(`message.agentActivity.${key}`, { name: humanToolName(name) || "tool action" });
}

function isCollectedSourcePath(value: string): boolean {
  const normalized = value.replace(/\\/g, "/");
  return normalized.includes("/.nanobot/tool-results/") || normalized.includes("/nanobot/tool-results/");
}
