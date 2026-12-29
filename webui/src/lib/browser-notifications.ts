import { readLocalPreferences, writeLocalPreferences } from "./local-preferences";
import type { TaskNotice } from "./nanobot-client";
type NotificationProblem = "insecure" | "unsupported" | "denied" | "revoked" | "dismissed" | "permissionFailed" | "workerUnavailable" | "displayFailed";
export type NotificationResult = "submitted" | "skipped" | NotificationProblem;
interface ShowNotificationOptions {
  key: string; url: string; test?: boolean; readPreview?: () => { title?: string; body?: string } | undefined;
}
const TIMEOUT_MS = 5_000;
export const NOTIFICATION_STATUS_EVENT = "nanobot:notification-status";
export const NOTIFICATION_OPEN_EVENT = "nanobot:notification-open";
let lastProblem: NotificationProblem | null = null;
export const lastNotificationProblem = () => lastProblem;
export function notificationProblem(): NotificationProblem | null {
  if (!window.isSecureContext) return "insecure";
  if (typeof Notification === "undefined") return "unsupported";
  if (Notification.permission === "denied") return "denied";
  return "serviceWorker" in navigator ? null : "workerUnavailable";
}
function reportProblem(problem: NotificationProblem | null) {
  lastProblem = problem;
  window.dispatchEvent(new Event(NOTIFICATION_STATUS_EVENT));
}
export function reconcileNotificationPermission(): void {
  const preferences = readLocalPreferences();
  if (!preferences.browserNotifications || (typeof Notification !== "undefined" && Notification.permission === "granted")) return;
  writeLocalPreferences({ ...preferences, browserNotifications: false });
  reportProblem(typeof Notification === "undefined" ? "unsupported" : "revoked");
}
const bounded = <T>(operation: Promise<T>, timeoutMs = TIMEOUT_MS) => new Promise<T>((resolve, reject) => {
  const timer = window.setTimeout(() => reject(new Error("Notification timeout")), timeoutMs);
  operation.then(resolve, reject).finally(() => window.clearTimeout(timer));
});
async function activeWorker(): Promise<ServiceWorker | null> {
  // navigator.serviceWorker.ready can stay pending forever when registration is blocked.
  try { return (await bounded(navigator.serviceWorker.getRegistration()))?.active ?? null; }
  catch { return null; }
}
async function workerRequest(worker: ServiceWorker, message: object): Promise<unknown> {
  const channel = new MessageChannel();
  try {
    return await bounded(new Promise<unknown>(resolve => {
      channel.port1.onmessage = ({ data }: MessageEvent<unknown>) => resolve(data);
      worker.postMessage(message, [channel.port2]);
    }));
  } finally { channel.port1.close(); }
}
export async function notificationWorkerProblem(): Promise<"workerUnavailable" | null> {
  try {
    const worker = await activeWorker();
    return worker && await workerRequest(worker, { type: "nanobot:notification-probe" }) === "ready" ? null : "workerUnavailable";
  } catch { return "workerUnavailable"; }
}
export async function enableBrowserNotifications(): Promise<NotificationProblem | null> {
  const problem = notificationProblem();
  if (problem) return problem;
  try {
    const permission = Notification.permission === "granted" ? "granted" : await bounded(Notification.requestPermission(), 60_000);
    if (permission !== "granted") return permission === "denied" ? "denied" : "dismissed";
  } catch { return "permissionFailed"; }
  const workerProblem = await notificationWorkerProblem();
  if (!workerProblem) lastProblem = null;
  return workerProblem;
}
export function taskNoticeKey({ event }: TaskNotice): string | null {
  if (event.event === "turn_end") {
    return event.outcome !== "cancelled" && event.turn_id ? JSON.stringify([event.chat_id, event.turn_id, "end"]) : null;
  }
  return ["awaiting_user", "failed"].includes(event.status)
    ? JSON.stringify([event.chat_id, event.recovery_id, event.status]) : null;
}
export const notificationChatUrl = (chatId: string, temporary: boolean, sessionKey = `websocket:${chatId}`): string =>
  `${window.location.origin}/${temporary ? "#/temporary/" : "#/chat/"}${encodeURIComponent(temporary ? chatId : sessionKey)}`;
export async function showBrowserNotification(body: string, options: ShowNotificationOptions): Promise<NotificationResult> {
  const result = await submitNotification(body, options).catch(() => "displayFailed" as const);
  if (result !== "skipped") reportProblem(result === "submitted" ? null : result);
  return result;
}
async function submitNotification(body: string, options: ShowNotificationOptions): Promise<NotificationResult> {
  reconcileNotificationPermission();
  const eligible = (enabled: boolean) => options.test || (enabled && document.visibilityState !== "visible");
  const initial = readLocalPreferences();
  if (!eligible(initial.browserNotifications)) return "skipped";
  const problem = notificationProblem();
  if (problem) return problem;
  if (Notification.permission !== "granted") return "dismissed";
  const preview = initial.notificationReplyPreview ? options.readPreview?.() : undefined;
  const worker = await activeWorker();
  if (!worker) return "workerUnavailable";
  const { browserNotifications, notificationReplyPreview: allowPreview } = readLocalPreferences();
  if (!eligible(browserNotifications)) return "skipped";
  try {
    const { key, url, test } = options;
    const data = await workerRequest(worker, {
      type: "nanobot:notify", key, url, test, ...(allowPreview && preview?.title ? { title: preview.title } : {}),
      body: allowPreview && preview?.body ? preview.body : body,
    });
    return data === "submitted" || data === "skipped" ? data : "displayFailed";
  } catch { return "workerUnavailable"; }
}
