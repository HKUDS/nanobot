import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { TaskNotifications, useBrowserNotificationLifecycle } from "@/components/TaskNotifications";
import { ToastProvider } from "@/components/ui/toast";
import { NotificationSettings } from "@/components/settings/notifications/NotificationSettings";
import { buildSettingsSearchItems } from "@/components/settings/settings-search-index";
import { DEFAULT_LOCAL_PREFS, readLocalPreferences, writeLocalPreferences } from "@/lib/local-preferences";
import type { TaskNotice } from "@/lib/nanobot-client";
import i18n from "@/i18n";

let notice: (task: TaskNotice) => void;
const client = {
  onTaskNotice(handler: typeof notice) { notice = handler; return () => {}; },
  readTurnReply: vi.fn(() => "**Private reply**"),
  readTurnPrompt: vi.fn(() => "Private question"),
  canOpenTaskNotification: vi.fn(() => true),
};
const task: TaskNotice = { event: { event: "turn_end", chat_id: "chat/id", turn_id: "turn" }, temporary: false };
const browserRequest = vi.fn();
const save = vi.fn();
let state = { permission: "default", enabled: false, preview: false };
const host = vi.fn(async (request: { action: string; preview?: boolean; id?: string; threadId?: string }) => {
  if (request.action === "show") return { result: "submitted" };
  if (request.action === "requestPermission") state = { ...state, permission: "granted", enabled: true };
  if (request.action === "preview") state.preview = request.preview === true;
  if (request.action === "disable") state.enabled = false;
  return { ...state };
});
const catalog = new Map([
  ["websocket:chat/id", { title: "Private topic" }],
  ["websocket:two", { title: "Desktop notifications" }],
]);
function Harness() {
  useBrowserNotificationLifecycle();
  return <><TaskNotifications client={client} catalog={catalog} />
    <ToastProvider><NotificationSettings localPrefs={readLocalPreferences()} onChangeLocalPrefs={save} /></ToastProvider></>;
}
const deliveries = () => host.mock.calls.map(([message]) => message).filter(({ action }) => action === "show");
const activate = (detail: unknown) => window.dispatchEvent(new CustomEvent("nanobot:notification-activated", { detail }));
const toggle = () => screen.getByRole("switch", { name: "System notifications" });

beforeEach(async () => {
  await i18n.changeLanguage("en");
  vi.spyOn(navigator, "userAgent", "get").mockReturnValue("WebKit nanobot-window/overlay-left");
  vi.stubGlobal("Notification", { permission: "denied", requestPermission: browserRequest });
  vi.stubGlobal("webkit", { messageHandlers: { nanobotNotifications: { postMessage: host } } });
  writeLocalPreferences({ ...DEFAULT_LOCAL_PREFS, browserNotifications: true, notificationReplyPreview: true });
  state = { permission: "default", enabled: false, preview: false };
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.clearAllMocks();
  vi.useRealTimers();
  window.history.replaceState(null, "", "/");
  localStorage.clear();
});

it("uses one searchable system switch, asks only on enable, and keeps opt-in independent of site permissions", async () => {
  render(<Harness />);
  const items = buildSettingsSearchItems({ t: i18n.t, settings: null });
  const row = items.find(({ title }) => title === "System notifications");
  expect(row).toBeDefined();
  expect(items.find(({ title }) => title === "Show reply preview")?.fallbackTargetId).toBe(row?.targetId);
  expect(screen.getByText("This app")).toBeVisible();
  await waitFor(() => expect(toggle()).toBeEnabled());
  expect(toggle()).toHaveAttribute("aria-checked", "false");
  expect(host.mock.calls.every(([message]) => message.action === "status")).toBe(true);
  fireEvent.click(toggle());
  const preview = await screen.findByRole("switch", { name: "Show reply preview" });
  expect(preview).toHaveAttribute("aria-checked", "false");
  fireEvent.click(preview);
  await waitFor(() => expect(preview).toHaveAttribute("aria-checked", "true"));
  fireEvent.click(screen.getByRole("button", { name: "Test notification" }));
  await screen.findByText(/Sent to the system/);
  expect(deliveries()[0]).toMatchObject({ test: true, preview: false });
  expect(deliveries()[0]).not.toHaveProperty("threadId");
  activate(deliveries()[0].id);
  expect(window.location.hash).toBe("#/settings?section=notifications");
  state = { ...state, permission: "denied", enabled: false };
  fireEvent.focus(window);
  await screen.findByText(/Allow notifications for nanobot/);
  expect(toggle()).toHaveAttribute("aria-checked", "false");
  state.permission = "granted";
  fireEvent.click(screen.getByRole("button", { name: "Check again" }));
  await waitFor(() => expect(toggle()).toBeEnabled());
  expect(toggle()).toHaveAttribute("aria-checked", "false");
  expect(readLocalPreferences().browserNotifications).toBe(true);
  expect(save).not.toHaveBeenCalled();
  expect(browserRequest).not.toHaveBeenCalled();
});

it("never falls back to a worker or site prompt for a missing or malformed host", async () => {
  vi.stubGlobal("webkit", undefined);
  render(<Harness />);
  await screen.findByText(/System notifications are unavailable/);
  expect(toggle()).toBeDisabled();
  vi.stubGlobal("nanobotNotifications", { postMessage: async () => ({ permission: "granted", enabled: "yes", preview: true }) });
  fireEvent.focus(window);
  await act(async () => { notice(task); });
  expect(toggle()).toHaveAttribute("aria-checked", "false");
  expect(client.readTurnPrompt).not.toHaveBeenCalled();
  expect(browserRequest).not.toHaveBeenCalled();
  expect(readLocalPreferences().browserNotifications).toBe(true);
});

it("deduplicates private task results, gates excerpts and consumes only valid IDs for this client", async () => {
  state = { permission: "granted", enabled: true, preview: false };
  const view = render(<Harness />);
  await act(async () => { notice(task); notice(task); });
  expect(deliveries()).toHaveLength(1);
  const first = deliveries()[0];
  expect(first).toMatchObject({ title: "nanobot", body: "Task completed.", test: false, preview: false });
  expect(first).not.toHaveProperty("threadId");
  expect(JSON.stringify(first)).not.toMatch(/chat\/id|Private|websocket|https?:/);
  expect(client.readTurnReply).not.toHaveBeenCalled();
  activate("#/chat/forged");
  expect(window.location.hash).toBe("");
  activate(first.id);
  expect(window.location.hash).toBe("#/chat/websocket%3Achat%2Fid");
  window.location.hash = "#/overview";
  activate(first.id);
  expect(window.location.hash).toBe("#/overview");
  state.preview = true;
  await act(async () => {
    notice({ ...task, event: { event: "turn_end", chat_id: "two", turn_id: "2" } });
    notice({ temporary: true, event: { event: "turn_end", chat_id: "temp", turn_id: "3" } });
    notice({ ...task, event: { event: "turn_end", chat_id: "two", turn_id: "4", outcome: "cancelled" } });
  });
  expect(deliveries()).toHaveLength(3);
  expect(deliveries()[1]).toMatchObject({ title: "Desktop notifications", body: "Private reply", preview: true });
  expect(deliveries()[2]).toMatchObject({ title: "nanobot", preview: false });
  expect(deliveries()[2]).not.toHaveProperty("threadId");
  expect(client.readTurnPrompt).not.toHaveBeenCalled();
  expect(client.readTurnReply).toHaveBeenCalledOnce();
  client.canOpenTaskNotification.mockReturnValueOnce(false);
  activate(deliveries()[2].id);
  expect(window.location.hash).toBe("#/overview");
  view.unmount();
  render(<TaskNotifications client={client} />);
  activate(deliveries()[1].id);
  expect(window.location.hash).toBe("#/overview");
});

it("keeps topic groups private across renames, identical titles and channel aliases", async () => {
  state = { permission: "granted", enabled: true, preview: true };
  const view = render(<TaskNotifications client={client} catalog={catalog} />);
  await act(async () => { notice(task); });
  const renamed = new Map([["websocket:chat/id", { title: "Friday notes" }], ["channel:private", { title: "Friday notes" }]]);
  view.rerender(<TaskNotifications client={client} catalog={renamed} />);
  await act(async () => {
    notice({ temporary: false, event: { event: "turn_end", chat_id: "chat/id", turn_id: "next" } });
    notice({ temporary: false, sessionKey: "channel:private", event: { event: "turn_end", chat_id: "alias", turn_id: "other" } });
  });
  const [first, next, other] = deliveries();
  expect(first).toMatchObject({ title: "Private topic", threadId: expect.stringMatching(/^[\da-f-]{36}$/) });
  expect(next).toMatchObject({ title: "Friday notes", threadId: first.threadId });
  expect(next.id).not.toBe(first.id);
  expect(other).toMatchObject({ title: "Friday notes", threadId: expect.any(String) });
  expect(other.threadId).not.toBe(first.threadId);
  expect(JSON.stringify(deliveries())).not.toMatch(/websocket|chat\/id|channel:private|alias|Private question/);
  activate(other.threadId);
  expect(window.location.hash).toBe("");
  activate(other.id);
  expect(window.location.hash).toBe("#/chat/channel%3Aprivate");
  activate(first.id);
  expect(window.location.hash).toBe("#/chat/websocket%3Achat%2Fid");
  view.unmount();
  render(<TaskNotifications client={client} catalog={renamed} />);
  await act(async () => { notice(task); });
  expect(deliveries()[3].threadId).not.toBe(first.threadId);
});

it("never substitutes the question for a missing title or reads private text on unsuccessful turns", async () => {
  state = { permission: "granted", enabled: true, preview: true };
  const lookup = vi.spyOn(catalog, "get");
  render(<TaskNotifications client={client} catalog={catalog} />);
  await act(async () => {
    for (const outcome of ["failed", "interrupted"] as const) {
      notice({ temporary: false, event: { event: "turn_end", chat_id: "chat/id", turn_id: outcome, outcome } });
    }
    notice({ temporary: false, event: { event: "turn_end", chat_id: "missing", turn_id: "new" } });
  });
  expect(lookup).toHaveBeenCalledOnce();
  for (const message of deliveries().slice(0, 2)) {
    expect(message).toMatchObject({ title: "nanobot", preview: false });
    expect(message).not.toHaveProperty("threadId");
  }
  expect(deliveries()[2]).toMatchObject({ title: "nanobot", body: "Private reply" });
  expect(client.readTurnPrompt).not.toHaveBeenCalled();
  expect(client.readTurnReply).toHaveBeenCalledOnce();
});

it("checks WebView2 replies by request ID, allows unknown permissions and removes timed-out listeners", async () => {
  vi.stubGlobal("webkit", undefined);
  const webview = Object.assign(new EventTarget(), { postMessage: vi.fn() });
  vi.stubGlobal("chrome", { webview });
  const reply = (data: unknown) => webview.dispatchEvent(new MessageEvent("message", { data }));
  const listeners = new Set<EventListener>();
  const add = webview.addEventListener.bind(webview);
  const remove = webview.removeEventListener.bind(webview);
  vi.spyOn(webview, "addEventListener").mockImplementation((type, listener) => {
    listeners.add(listener as EventListener); add(type, listener);
  });
  vi.spyOn(webview, "removeEventListener").mockImplementation((type, listener) => {
    listeners.delete(listener as EventListener); remove(type, listener);
  });
  const view = render(<Harness />);
  const { requestId, type } = webview.postMessage.mock.calls[0][0];
  const status = { type, requestId, permission: "unknown", enabled: true, preview: false };
  await act(async () => { reply({ ...status, requestId: "wrong" }); });
  expect(toggle()).toBeDisabled();
  await act(async () => { reply(status); });
  expect(toggle()).toHaveAttribute("aria-checked", "true");
  expect(screen.getByRole("status")).toHaveTextContent(/does not report/);
  webview.postMessage.mockImplementationOnce((request) => reply({ ...status, requestId: request.requestId }))
    .mockImplementationOnce((request) => reply({ type, requestId: request.requestId, result: "submitted" }));
  await act(async () => { notice(task); });
  const show = webview.postMessage.mock.calls[2][0];
  expect(show).toMatchObject({ type, action: "show", preview: false });
  reply({ type: "nanobot:notification-activated", id: show.id });
  expect(window.location.hash).toBe("#/chat/websocket%3Achat%2Fid");
  vi.useFakeTimers();
  fireEvent.focus(window);
  await act(() => vi.advanceTimersByTimeAsync(5_001));
  expect(toggle()).toBeDisabled();
  view.unmount();
  expect(listeners.size).toBe(0);
  expect(browserRequest).not.toHaveBeenCalled();
});
