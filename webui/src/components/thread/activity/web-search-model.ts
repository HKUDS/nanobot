import type { TFunction } from "i18next";
import { canonicalToolTrace, formatToolCallTrace } from "@/lib/tool-traces";
import type { ToolProgressEvent } from "@/lib/types";

import { redactActivityText, safeActivityDetail } from "./activity-text";
import type { GenericToolStatus } from "./generic-tool-model";
import { phaseStatus, recordOf, STATUS_RANK, stringField, toolEventArguments, toolEventName } from "./tool-event-utils";
import { displayWebHost, formatCompactWebUrl, parseSafeActivityHttpUrl } from "./web-url";

export interface WebSearchRunModel {
  key: string;
  query: string;
  target: "web" | "x";
  status: GenericToolStatus;
  sources: { title: string; href: string; host: string; displayUrl: string }[];
  error?: string;
}

export function webSearchRunsByTraceLine(events: ToolProgressEvent[]) {
  const runs = new Map<string, WebSearchRunModel>();
  for (const event of events) {
    const name = toolEventName(event).toLowerCase().split(".").pop();
    if (name !== "web_search" && name !== "x_search") continue;
    const line = formatToolCallTrace(event);
    if (!line) continue;
    const key = canonicalToolTrace(line);
    const existing = runs.get(key);
    const status = phaseStatus(event.phase);
    if (existing && STATUS_RANK[status] < STATUS_RANK[existing.status]) continue;
    const target = name === "x_search" ? "x" : "web";
    const sources = status === "done" && target === "web" ? webSearchSources(event.result) : [];
    runs.set(key, {
      key: event.call_id ? `call:${event.call_id}` : line,
      query: stringField(toolEventArguments(event), ["query", "q", "text"]) || existing?.query || "",
      target, status,
      sources: sources.length ? sources : existing?.sources ?? [],
      error: status === "error" ? readableError(event.error) : undefined,
    });
  }
  return runs;
}

const WEB_SEARCH_SCOPE_NAMES: Record<string, string> = {
  "anthropic.com": "Anthropic",
  "crunchbase.com": "Crunchbase",
  "github.com": "GitHub",
  "linkedin.com": "LinkedIn",
  "openai.com": "OpenAI",
  "reddit.com": "Reddit",
  "x.com": "X",
  "youtube.com": "YouTube",
};

export function presentWebSearchAction(
  query: string, status: GenericToolStatus, target: WebSearchRunModel["target"] = "web", t: TFunction,
): { label: string; detail: string } {
  const scopes = new Set<string>();
  const safe = redactActivityText(query);
  const detail = safe.replace(/(^|\s)site:([^\s]+)/gi, (_, prefix: string, site: string) => {
    const host = site.replace(/^https?:\/\//i, "").replace(/^www\./i, "").split("/")[0].toLowerCase();
    const domain = host.replace(/^www\./, "");
    const scope = WEB_SEARCH_SCOPE_NAMES[domain] ?? displayWebHost(domain);
    if (scope) scopes.add(scope);
    return prefix;
  }).replace(/[^\S\n]+/g, " ").replace(/ *\n */g, "\n").trim();
  const scope = scopes.size === 1 ? scopes.values().next().value : undefined;
  const searchTarget = target === "x" ? ["X", scope].filter(Boolean).join(" ") : scope || t("message.agentActivity.web");
  const key = status === "error" ? "searchFailed" : status === "running" ? "searching" : "searched";
  return { label: t(`message.agentActivity.${key}`, { target: searchTarget }), detail: detail || safe.trim() };
}

function webSearchSources(result: unknown) {
  const seen = new Set<string>();
  const sources: WebSearchRunModel["sources"] = [];
  for (const candidate of candidates(result)) {
    const url = parseSafeActivityHttpUrl(candidate.url);
    if (!url || seen.has(url.href)) continue;
    seen.add(url.href);
    const host = displayWebHost(url.hostname);
    const title = redactActivityText(candidate.title)
      .replace(/^#+\s*/, "")
      .replace(/^\*\*(.*)\*\*$/, "$1")
      .replace(/^__(.*)__$/, "$1").trim() || host;
    sources.push({ title, host, href: url.href, displayUrl: formatCompactWebUrl(url) });
    if (sources.length === 8) break;
  }
  return sources;
}

// Structured sources win ties. Stop scanning as soon as the visible list fills.
function* candidates(result: unknown) {
  const { results, items, sources, data, content, text, result: nested } = recordOf(result);
  for (const group of [result, results, items, sources, data]) {
    if (!Array.isArray(group)) continue;
    for (const item of group) {
      const url = stringField(item, ["url", "href", "link", "uri"]);
      if (url) yield { url, title: stringField(item, ["title", "name", "label"]) };
    }
  }
  for (const body of [result, content, text, nested]) {
    if (typeof body !== "string") continue;
    const lines = body.split(/\r?\n/).map(line => line.trim());
    for (const [index, line] of lines.entries()) {
      const link = /^(?:\d+[.)]\s*)?\[([^\]]+)]\((https?:\/\/[^)]+)\)$/.exec(line);
      if (link) {
        yield { title: link[1], url: link[2] };
        continue;
      }
      const title = /^\d+[.)]\s+(.+)$/.exec(line)?.[1];
      if (!title) continue;
      for (let next = index; next < lines.length; next++) {
        if (next !== index && /^\d+[.)]\s+/.test(lines[next])) break;
        const url = lines[next].match(/https?:\/\/[^\s<>"']+/i)?.[0]?.replace(/[),.;\]}]+$/, "");
        if (!url) continue;
        yield { url, title: next === index ? title.replace(url, "").replace(/[\s:|\-–—]+$/, "") : title };
        break;
      }
    }
  }
}

function readableError(error: unknown): string | undefined {
  if (!error) return;
  try {
    return safeActivityDetail(typeof error === "string" && error.trim() ? error : JSON.stringify(error), 240);
  } catch {
    return "Web search failed";
  }
}
