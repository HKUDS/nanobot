import { useEffect, useLayoutEffect, useRef } from "react";
import { useTranslation } from "react-i18next";
import { showBrowserNotification, watchBrowserNotifications } from "@/lib/browser-notifications";
import { forgetDesktopTopic, showDesktopNotification, watchDesktopNotifications } from "@/lib/desktop-notifications";
import { topicTitle } from "@/lib/format";
import type { NanobotClient } from "@/lib/nanobot-client";
import { notificationExcerpt, notificationTitleExcerpt } from "@/lib/notification-excerpt";
import { isManagedDesktopWindow } from "@/lib/runtime";
import { notificationChatUrl, notificationTopicUrl, taskNotification } from "@/lib/task-notifications";

export function forgetTaskNotifications(sessionKey: string) {
  if (isManagedDesktopWindow()) forgetDesktopTopic(notificationTopicUrl(sessionKey));
}

export function useBrowserNotificationLifecycle() {
  useEffect(() => { if (!isManagedDesktopWindow()) return watchBrowserNotifications(); }, []);
}

type NotificationClient = Pick<NanobotClient, "onTaskNotice" | "captureTurnReply" | "readTurnPrompt" | "canOpenTaskNotification">;

export function TaskNotifications({ client, catalog, titleOverrides }: {
  client: NotificationClient;
  catalog?: ReadonlyMap<string, { title?: string }>;
  titleOverrides?: Readonly<Record<string, string>>;
}) {
  const { t } = useTranslation();
  const desktop = isManagedDesktopWindow();
  // Use the source fields, not the sidebar's fallback derived from the first user message.
  const topics = useRef({ catalog, titleOverrides });
  useLayoutEffect(() => { topics.current = { catalog, titleOverrides }; }, [catalog, titleOverrides]);
  useEffect(() => { if (desktop) return watchDesktopNotifications(); }, [client, desktop]);
  useEffect(() => client.onTaskNotice((notice) => {
    const task = taskNotification(notice);
    if (!task) return;
    const { event, temporary } = notice;
    const chatId = event.chat_id;
    const sessionKey = notice.sessionKey ?? `websocket:${chatId}`;
    const turnId = event.event === "turn_end" && task.outcome === "completed" && !temporary ? event.turn_id : undefined;
    const body = t(desktop ? `settings.notifications.systemTask.${task.outcome}` : `settings.notifications.${task.outcome}`);
    const options = { key: task.key, url: notificationChatUrl(chatId, temporary, sessionKey) };
    if (!desktop) {
      void showBrowserNotification(body, { ...options, readPreview: turnId ? () => ({
        title: notificationTitleExcerpt(client.readTurnPrompt(chatId, turnId)),
        body: notificationExcerpt(client.captureTurnReply(chatId, turnId)?.()),
      }) : undefined });
      return;
    }
    // The connection remembers deleted chats. A new chat may not be listed yet.
    const listed = !temporary && topics.current.catalog?.has(sessionKey);
    const valid = () => client.canOpenTaskNotification(chatId, temporary, sessionKey)
      && (!listed || topics.current.catalog?.has(sessionKey) !== false);
    const readReply = turnId && client.captureTurnReply(chatId, turnId);
    void showDesktopNotification(body, { ...options, readPreview: readReply ? () => {
      const reply = notificationExcerpt(readReply());
      if (!reply) return;
      const { catalog, titleOverrides } = topics.current;
      const title = topicTitle(catalog?.get(sessionKey)?.title, titleOverrides?.[sessionKey]);
      return { title: notificationTitleExcerpt(title), body: reply };
    } : undefined }, valid);
  }), [client, desktop, t]);
  return null;
}
