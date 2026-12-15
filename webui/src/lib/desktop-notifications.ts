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

interface DesktopPreferences {
  permission: "default" | "denied" | "granted" | "unknown" | "unsupported";
  enabled: boolean;
  preview: boolean;
}

type PreferenceAction = { action: "status" | "requestPermission" | "disable" } | { action: "preview"; preview: boolean };
async function readState(command: PreferenceAction): Promise<DesktopPreferences | null> {
  try {
    const reply = await request(command) as Partial<DesktopPreferences> | null;
    const permission = reply?.permission;
    if (permission && ["default", "denied", "granted", "unknown", "unsupported"].includes(permission)
      && typeof reply.enabled === "boolean" && typeof reply.preview === "boolean") {
      return { permission, enabled: reply.enabled && (permission === "granted" || permission === "unknown"), preview: reply.preview };
    }
  } catch { /* Do not fall back to site notifications. */ }
  return null;
}

export interface DesktopStatus {
  state: DesktopPreferences | null;
  failed: boolean;
  paused: boolean;
}

// Share an in-flight check, not a cached grant. A user opt-out takes effect
// here before the host write, even if the profile later proves unwritable.
let pending: Promise<DesktopStatus> | undefined;
let optOut: "disable" | "preview" | undefined;
let revision = 0;

export function desktopPreferences(command: PreferenceAction = { action: "status" }): Promise<DesktopStatus> {
  const writing = command.action !== "status";
  if (!writing && pending) return pending;
  if (writing) revision++;
  if (command.action === "disable") optOut = "disable";
  if (command.action === "preview" && !command.preview) optOut ??= "preview";
  const current = revision;
  pending = (async () => {
    const result = await readState(command);
    const state = !result && writing ? await readState({ action: "status" }) : result;
    if (current === revision) {
      pending = undefined;
      // An unavailable service may still have a saved opt-in. A status
      // check that reports the old setting must not undo a failed opt-out.
      if (state && !state.enabled && (state.permission !== "unsupported" || (result && command.action === "disable"))) optOut = undefined;
      if (optOut === "preview" && state?.preview === false) optOut = undefined;
      if (command.action === "requestPermission" && result?.enabled) optOut = undefined;
    }
    return { state, failed: !result, paused: !!optOut };
  })();
  return pending;
}

// Keep destinations in this document, never in system metadata. Forget them
// when the client goes away, including during an outstanding permission check.
interface Target { url: string; valid: () => boolean }
const sending = new Set<Target>();
const targets = new Map<string, Target>();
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

export function forgetDesktopTopic(url: string) {
  threads.delete(url);
  for (const target of sending) if (target.url === url) sending.delete(target);
  for (const [id, target] of targets) {
    if (target.url === url) targets.delete(id);
  }
}

export function watchDesktopNotifications() {
  const open = (id: unknown) => {
    if (typeof id !== "string") return;
    const target = targets.get(id);
    targets.delete(id);
    if (target?.valid()) openNotification(target.url);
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
    revision++;
    pending = undefined;
    sending.clear();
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
  if (optOut) return test ? "systemFailed" : "skipped";
  const current = revision;
  const target = { url, valid };
  sending.add(target);
  const live = () => current === revision && sending.has(target) && valid();
  try {
    // The settings test has no private fields. The host always checks access
    // and focus at submission, including for tests and generic messages.
    const status = test ? undefined : await desktopPreferences();
    if (!live() || (status && (!status.state?.enabled || status.paused || status.failed))) return "skipped";
    const preview = status?.state?.preview ? options.readPreview?.() : undefined;
    const id = crypto.randomUUID();
    const response = await request({
      action: "show", id, test, preview: !!preview,
      ...(preview ? { threadId: threadFor(url) } : {}),
      title: preview?.title ?? "nanobot", body: preview?.body ?? body,
    }) as { result?: unknown } | null;
    if (!live()) return "skipped";
    if (response?.result === "submitted") {
      targets.set(id, target);
      if (targets.size > 128) targets.delete(targets.keys().next().value!);
      return "systemSubmitted";
    }
    if (!test && response?.result === "skipped") return "skipped";
    if (!test) window.dispatchEvent(new Event(NOTIFICATION_STATUS_EVENT));
    return "systemFailed";
  } catch { return "systemFailed"; }
  finally { sending.delete(target); }
}
