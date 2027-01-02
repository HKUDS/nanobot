import type {
  AutomationChatsPayload, AutomationChatUpdate, AutomationsPayload, AutomationUpdatePayload,
  SessionAutomationsPayload,
} from "../types";
import { request, readEndpoint, resourceEndpoint, sessionPath, type WebUIMutationTransport, mutation } from "./transport";
import { rememberAutomations } from "../settings-revisits";

export const fetchSessionAutomations = /*#__PURE__*/ resourceEndpoint<SessionAutomationsPayload, [key: string]>(
  (key) => `${sessionPath(key)}/automations`,
);

export const fetchAutomations = /*#__PURE__*/ readEndpoint<AutomationsPayload>("/api/webui/automations");

export function fetchAutomationCalendar(token: string, start: string, days: number, tz: string, signal: AbortSignal) {
  const query = new URLSearchParams({ start, days: String(days), tz });
  return request<Record<string, number[]>>(`/api/webui/automations/calendar?${query}`, token, { signal });
}

export async function fetchSessionAutomationCounts(token: string, signal: AbortSignal): Promise<ReadonlyMap<string, number>> {
  const { counts } = await request<{ counts: Record<string, number> }>(
    "/api/webui/automations/counts", token, { signal, cache: "no-store" },
  );
  return new Map(Object.entries(counts));
}

export const AUTOMATION_BINDINGS_CHANGED = "nanobot:automation-bindings-changed";

export function notifyAutomationBindingsChanged() {
  window.dispatchEvent(new Event(AUTOMATION_BINDINGS_CHANGED));
}

export async function fetchAutomationChats(token: string, id: string, signal?: AbortSignal): Promise<AutomationChatsPayload> {
  return request(`/api/webui/automations/chats?id=${encodeURIComponent(id)}`, token, { signal });
}

export async function changeAutomationChat(transport: WebUIMutationTransport, id: string, values: AutomationChatUpdate): Promise<AutomationsPayload> {
  const result = await mutation<AutomationsPayload>(transport, "automation.change_chat", { id, values });
  notifyAutomationBindingsChanged();
  return rememberAutomations(transport, result);
}

export async function fetchAutomationRunResult(
  token: string,
  id: string,
  runAtMs: number,
  kind: "cron" | "local_trigger",
  signal?: AbortSignal,
): Promise<{ response: string | null }> {
  const query = new URLSearchParams({ id, run_at_ms: String(runAtMs), kind });
  return request(`/api/webui/automations/result?${query}`, token, { signal });
}

export async function runAutomationAction(
  transport: WebUIMutationTransport,
  action: "enable" | "disable" | "delete" | "run",
  id: string,
): Promise<AutomationsPayload> {
  const result = await mutation<AutomationsPayload>(transport, `automation.${action}`, { id });
  if (action === "delete") notifyAutomationBindingsChanged();
  return rememberAutomations(transport, result);
}

export async function updateAutomation(
  transport: WebUIMutationTransport,
  id: string,
  values: AutomationUpdatePayload,
): Promise<AutomationsPayload> {
  const result = await mutation<AutomationsPayload>(transport, "automation.update", { id, values });
  return rememberAutomations(transport, result);
}
