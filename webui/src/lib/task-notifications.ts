import type { TaskNotice } from "./nanobot-client";

export const NOTIFICATION_OPEN_EVENT = "nanobot:notification-open";
export const NOTIFICATION_STATUS_EVENT = "nanobot:notification-status";
export interface ShowNotificationOptions {
  key: string;
  url: string;
  test?: boolean;
  readPreview?: () => { title?: string; body?: string } | undefined;
}

export function bounded<T>(operation: Promise<T>, timeoutMs = 5_000): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = window.setTimeout(() => reject(new Error("Notification timeout")), timeoutMs);
    operation.then(resolve, reject).finally(() => window.clearTimeout(timer));
  });
}

export function taskNotification({ event }: TaskNotice) {
  if (event.event === "turn_end") {
    if (!event.turn_id || event.outcome === "cancelled") return null;
    const outcome = event.outcome === "failed" || event.outcome === "interrupted" ? event.outcome : "completed";
    return { key: JSON.stringify([event.chat_id, event.turn_id, "end"]), outcome } as const;
  }
  if (event.status !== "awaiting_user" && event.status !== "failed") return null;
  return {
    key: JSON.stringify([event.chat_id, event.recovery_id, event.status]),
    outcome: event.status === "failed" ? "failed" : "interrupted",
  } as const;
}

// Never copy the page's query, fragment, userinfo, or any auth token.
export function notificationTopicUrl(sessionKey: string): string {
  return `${window.location.origin}/#/chat/${encodeURIComponent(sessionKey)}`;
}

export function notificationChatUrl(chatId: string, temporary: boolean, sessionKey = `websocket:${chatId}`): string {
  return temporary ? `${window.location.origin}/#/temporary/${encodeURIComponent(chatId)}` : notificationTopicUrl(sessionKey);
}

export function openNotification(target: string) {
  let url: URL;
  try { url = new URL(target); } catch { return; }
  if (url.origin !== window.location.origin || url.username || url.password || url.search || url.pathname !== "/") return;
  if (!/^#\/(?:chat|temporary)\/[^?]+$/.test(url.hash)
    && url.hash !== "#/settings?section=notifications"
    && url.hash !== "#/settings?section=appearance") return;
  window.location.hash = url.hash;
  window.dispatchEvent(new Event(NOTIFICATION_OPEN_EVENT));
}
