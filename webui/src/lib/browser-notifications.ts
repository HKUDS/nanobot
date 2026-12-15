import { readLocalPreferences, writeLocalPreferences } from "./local-preferences";
import { bounded, NOTIFICATION_STATUS_EVENT, openNotification, type ShowNotificationOptions } from "./task-notifications";

export type NotificationProblem = "insecure" | "unsupported" | "denied" | "revoked" | "dismissed" | "permissionFailed" | "workerUnavailable" | "displayFailed";
export type NotificationResult = "submitted" | "skipped" | NotificationProblem;
export function browserPermissionGranted() {
  return typeof Notification !== "undefined" && Notification.permission === "granted";
}
let lastProblem: NotificationProblem | null = null;
export function lastNotificationProblem() { return lastProblem; }

// Do not infer browser support from its user agent (including embedded browsers).
export function notificationProblem(): NotificationProblem | null {
  if (!window.isSecureContext) return "insecure";
  if (typeof Notification === "undefined") return "unsupported";
  if (Notification.permission === "denied") return "denied";
  if (!("serviceWorker" in navigator)) return "workerUnavailable";
  return null;
}

export function reconcileNotificationPermission(): void {
  const preferences = readLocalPreferences();
  if (!preferences.browserNotifications || browserPermissionGranted()) return;
  writeLocalPreferences({ ...preferences, browserNotifications: false });
  lastProblem = typeof Notification === "undefined" ? "unsupported" : "revoked";
  window.dispatchEvent(new Event(NOTIFICATION_STATUS_EVENT));
}

// Stay subscribed across sign-out and route transitions.
export function watchBrowserNotifications() {
  const navigate = (event: MessageEvent) => {
    const data = event.data;
    if (event.source && event.source === navigator.serviceWorker.controller
      && data?.type === "nanobot:notification-click" && typeof data.url === "string") openNotification(data.url);
  };
  const refresh = () => {
    if (readLocalPreferences().browserNotifications && !browserPermissionGranted()) reconcileNotificationPermission();
    else window.dispatchEvent(new Event(NOTIFICATION_STATUS_EVENT));
  };
  reconcileNotificationPermission();
  window.addEventListener("focus", refresh);
  document.addEventListener("visibilitychange", refresh);
  navigator.serviceWorker?.addEventListener("message", navigate);
  return () => {
    window.removeEventListener("focus", refresh);
    document.removeEventListener("visibilitychange", refresh);
    navigator.serviceWorker?.removeEventListener("message", navigate);
  };
}

async function activeWorker(): Promise<ServiceWorker | null> {
  // `ready` can wait forever when registration is blocked. An absent or still
  // installing worker is retryable; it must not leave the settings switch busy.
  const registration = await bounded(navigator.serviceWorker.getRegistration());
  return registration?.active ?? null;
}

async function workerRequest(worker: ServiceWorker, message: object): Promise<unknown> {
  const channel = new MessageChannel();
  try {
    return await bounded(new Promise<unknown>((resolve) => {
      channel.port1.onmessage = ({ data }: MessageEvent<unknown>) => resolve(data);
      worker.postMessage(message, [channel.port2]);
    }));
  } finally { channel.port1.close(); }
}

export async function notificationWorkerProblem(): Promise<"workerUnavailable" | null> {
  try {
    const worker = await activeWorker();
    return worker && await workerRequest(worker, { type: "nanobot:notification-probe" }) === "ready"
      ? null : "workerUnavailable";
  } catch { return "workerUnavailable"; }
}

export async function enableBrowserNotifications(): Promise<NotificationProblem | null> {
  const problem = notificationProblem();
  if (problem) return problem;
  // Request permission before the first await to preserve the user gesture.
  try {
    const permission = Notification.permission === "granted"
      ? "granted" : await bounded(Notification.requestPermission(), 60_000);
    if (permission !== "granted") return permission === "denied" ? "denied" : "dismissed";
  } catch { return "permissionFailed"; }
  const workerProblem = await notificationWorkerProblem();
  if (!workerProblem) lastProblem = null;
  return workerProblem;
}

export async function showBrowserNotification(body: string, options: ShowNotificationOptions): Promise<NotificationResult> {
  const result = await submitNotification(body, options).catch(() => "displayFailed" as const);
  if (result !== "skipped") {
    lastProblem = result === "submitted" ? null : result;
    window.dispatchEvent(new Event(NOTIFICATION_STATUS_EVENT));
  }
  return result;
}

async function submitNotification(body: string, options: ShowNotificationOptions): Promise<NotificationResult> {
  reconcileNotificationPermission();
  const eligible = () => options.test || (readLocalPreferences().browserNotifications && document.visibilityState !== "visible");
  if (!eligible()) return "skipped";
  const problem = notificationProblem();
  if (problem) return problem;
  if (Notification.permission !== "granted") return "dismissed";
  const preview = readLocalPreferences().notificationReplyPreview ? options.readPreview?.() : undefined;
  let worker: ServiceWorker | null;
  try { worker = await activeWorker(); }
  catch { return "workerUnavailable"; }
  if (!worker) return "workerUnavailable";
  if (!eligible()) return "skipped";
  try {
    const { key, url, test } = options;
    const allowPreview = readLocalPreferences().notificationReplyPreview;
    const data = await workerRequest(worker, {
      type: "nanobot:notify",
      key,
      url,
      test,
      ...(allowPreview && preview?.title ? { title: preview.title } : {}),
      body: allowPreview && preview?.body ? preview.body : body,
    });
    return data === "submitted" || data === "skipped" ? data : "displayFailed";
  } catch { return "workerUnavailable"; }
}
