import { isManagedDesktopWindow } from "./runtime";
import { bounded, NOTIFICATION_STATUS_EVENT, openNotification, type ShowNotificationOptions } from "./task-notifications";

const CHANNEL = "nanobot:notifications";
const ACTIVATED = "nanobot:notification-activated";
interface ReplyPort { postMessage(request: object): Promise<unknown> }
interface WebViewPort extends EventTarget { postMessage(request: object): void }
interface NotificationWindow {
  webkit?: { messageHandlers?: { nanobotNotifications?: ReplyPort } };
  nanobotNotifications?: ReplyPort;
  chrome?: { webview?: WebViewPort };
}

function ports(): NotificationWindow {
  // The window hint alone never enables notifications. Only a valid reply from
  // the notification endpoint can authorize sending a title or excerpt.
  if (!isManagedDesktopWindow() || !["127.0.0.1", "localhost", "[::1]"].includes(location.hostname)) return {};
  return window as NotificationWindow;
}

async function request(command: { action: string } & Record<string, unknown>): Promise<unknown> {
  const { webkit, nanobotNotifications, chrome } = ports();
  const port = nanobotNotifications ?? webkit?.messageHandlers?.nanobotNotifications;
  const webview = chrome?.webview;
  if (!port && !webview) return { permission: "unsupported", enabled: false, preview: false };
  const timeout = command.action === "requestPermission" ? 60_000 : 5_000;
  const requestId = crypto.randomUUID();
  const message = { type: CHANNEL, requestId, ...command };
  if (port) return bounded(port.postMessage(message), timeout);
  if (!webview) return;
  // WebView2 replies arrive on a shared port, not as the postMessage result.
  let listener: (event: Event) => void;
  try {
    return await bounded(new Promise<unknown>((resolve) => {
      listener = (event) => {
        const { data } = event as MessageEvent;
        if (data?.type === CHANNEL && data.requestId === requestId) resolve(data);
      };
      webview.addEventListener("message", listener);
      webview.postMessage(message);
    }), timeout);
  } finally { webview.removeEventListener("message", listener!); }
}

export interface DesktopPreferences {
  permission: "default" | "denied" | "granted" | "unknown" | "unsupported" | "error";
  enabled: boolean;
  preview: boolean;
}

type PreferenceAction = { action: "status" | "requestPermission" | "disable" } | { action: "preview"; preview: boolean };
export async function desktopPreferences(command: PreferenceAction = { action: "status" }): Promise<DesktopPreferences> {
  try {
    const reply = await request(command) as Partial<DesktopPreferences> | null;
    const permission = reply?.permission;
    if (permission && ["default", "denied", "granted", "unknown", "unsupported"].includes(permission)
      && typeof reply.enabled === "boolean" && typeof reply.preview === "boolean") {
      return { permission, enabled: reply.enabled && (permission === "granted" || permission === "unknown"), preview: reply.preview };
    }
  } catch { /* Do not fall back to site notifications. */ }
  return { permission: "error", enabled: false, preview: false };
}

// Keep destinations in this document, never in system metadata. Forget them
// when the client goes away, including during an outstanding permission check.
const targets = new Map<string, () => void>();
const seen = new Set<string>();
const threads = new Map<string, string>();

// An in-memory grouping hint, independent of the display title and one-shot click ID.
function threadFor(url: string) {
  const thread = threads.get(url) ?? crypto.randomUUID();
  threads.delete(url);
  threads.set(url, thread);
  if (threads.size > 128) threads.delete(threads.keys().next().value!);
  return thread;
}

export function watchDesktopNotifications() {
  const open = (id: unknown) => {
    if (typeof id !== "string") return;
    const navigate = targets.get(id);
    targets.delete(id);
    navigate?.();
  };
  const webview = ports().chrome?.webview;
  const activate = (event: Event) => {
    if (webview) {
      const { data } = event as MessageEvent;
      if (data?.type === ACTIVATED) open(data.id);
    } else open((event as CustomEvent).detail);
  };
  const source = webview ?? window;
  const name = webview ? "message" : ACTIVATED;
  source.addEventListener(name, activate);
  return () => {
    source.removeEventListener(name, activate);
    targets.clear();
    seen.clear();
    threads.clear();
  };
}

export async function showDesktopNotification(body: string, options: ShowNotificationOptions, valid = () => true) {
  const { key, url, test = false } = options;
  if (!test) {
    if (seen.has(key)) return "skipped";
    seen.add(key);
    if (seen.size > 128) seen.delete(seen.values().next().value!);
  }
  if (!globalThis.crypto?.randomUUID) return "systemFailed";
  const id = crypto.randomUUID();
  targets.set(id, () => { if (valid()) openNotification(url); });
  if (targets.size > 128) targets.delete(targets.keys().next().value!);
  let submitted = false;
  try {
    const state = await desktopPreferences();
    if (!targets.has(id) || !valid()) return "skipped";
    if (!state.enabled) return test ? "systemFailed" : "skipped";
    const preview = !test && state.preview ? options.readPreview?.() : undefined;
    const response = await request({
      action: "show", id, test, preview: !!preview,
      ...(preview ? { threadId: threadFor(url) } : {}),
      title: preview?.title ?? "nanobot", body: preview?.body ?? body,
    }) as { result?: unknown } | null;
    submitted = response?.result === "submitted";
    if (submitted) return "systemSubmitted";
    if (!test && response?.result === "skipped") return "skipped";
    if (!test) window.dispatchEvent(new Event(NOTIFICATION_STATUS_EVENT));
    return "systemFailed";
  } catch { return "systemFailed"; }
  finally {
    if (!submitted) targets.delete(id);
  }
}
