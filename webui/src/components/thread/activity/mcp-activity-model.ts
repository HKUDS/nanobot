import type { TFunction } from "i18next";

import { safeActivityDetail } from "./activity-text";
import { activityStatus, humanToolName, type GenericToolStatus } from "./generic-tool-model";
import { recordOf } from "./tool-event-utils";
import { formatCompactWebUrl, parseSafeActivityHttpUrl } from "./web-url";

const input = ["element", "selector", "ref", "name"];
const element = [...input, "text"];
const actions: [RegExp, [string, string, string], string[]?][] = [
  [/(?:^|_)(?:navigate|goto|open_url|visit)$/, ["opening", "opened", "openFailed"], ["url"]],
  [/(?:^|_)(?:click|tap)$/, ["clicking", "clicked", "clickFailed"], element],
  [/(?:^|_)(?:type|fill|enter_text|insert_text)$/, ["enteringText", "enteredText", "enterTextFailed"], input],
  [/(?:^|_)(?:press_key|keypress)$/, ["pressing", "pressed", "pressFailed"], ["key"]],
  [/(?:^|_)hover$/, ["hovering", "hovered", "hoverFailed"], element],
  [/(?:^|_)(?:select|select_option)$/, ["selecting", "selected", "selectFailed"], element],
  [/(?:^|_)(?:snapshot|inspect|page_content)$/, ["inspectingPage", "inspectedPage", "inspectPageFailed"]],
  [/(?:^|_)screenshot$/, ["capturingScreenshot", "capturedScreenshot", "captureScreenshotFailed"]],
  [/(?:^|_)(?:wait|wait_for)$/, ["waitingForPage", "waitedForPage", "pageNotReady"]],
  [/(?:^|_)search$/, ["searchingPlain", "searchedPlain", "searchFailedPlain"], ["query", "q"]],
];

export function describeMcpActivity(
  toolName: string, args: unknown, status: GenericToolStatus, t: TFunction, preview = false,
): { action: string; target?: string } {
  const lower = toolName.toLowerCase();
  const match = actions.find(([pattern]) => pattern.test(lower));
  if (!match) {
    const name = humanToolName(toolName.replace(/^(?:browser|page|playwright)[_.-]+/i, "")) || t("message.agentActivity.toolCall");
    if (preview && status === "running") return { action: name };
    const key = status === "running" ? "runningTool" : status === "error" ? "toolFailed" : "toolCompleted";
    return { action: t(`message.agentActivity.${key}`, { name }) };
  }
  const [, labels, fields] = match;
  const action = activityStatus(t, status, ...labels);
  const record = recordOf(args);
  for (const field of fields ?? []) {
    const value = record[field];
    if (typeof value !== "string" && typeof value !== "number" && typeof value !== "boolean") continue;
    const target = String(value).trim();
    if (!target) continue;
    const text = fields === input ? t("message.agentActivity.inTarget", { target }) : target;
    return { action, target: text ? compactUrl(text, t) : undefined };
  }
  return { action, target: undefined };
}

function compactUrl(value: string, t: TFunction): string {
  const url = parseSafeActivityHttpUrl(value);
  if (url) return formatCompactWebUrl(url);
  if (/^https?:\/\//i.test(value.trim())) return t("message.agentActivity.privateAddress");
  return safeActivityDetail(value, 80);
}
