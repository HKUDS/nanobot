import { useEffect, useLayoutEffect, useRef } from "react";
import { useTranslation } from "react-i18next";
import { showBrowserNotification, watchBrowserNotifications } from "@/lib/browser-notifications";
import { showDesktopNotification, watchDesktopNotifications } from "@/lib/desktop-notifications";
import type { NanobotClient } from "@/lib/nanobot-client";
import { notificationExcerpt, notificationTitleExcerpt } from "@/lib/notification-excerpt";
import { isManagedDesktopWindow } from "@/lib/runtime";
import { notificationChatUrl, taskNotification } from "@/lib/task-notifications";

export function useBrowserNotificationLifecycle() {
  useEffect(() => { if (!isManagedDesktopWindow()) return watchBrowserNotifications(); }, []);
}

type NotificationClient = Pick<NanobotClient, "onTaskNotice" | "readTurnReply" | "readTurnPrompt" | "canOpenTaskNotification">;

export function TaskNotifications({ client, catalog }: {
  client: NotificationClient;
  catalog?: ReadonlyMap<string, { title: string }>;
}) {
  const { t } = useTranslation();
  const desktop = isManagedDesktopWindow();
  // Resolve the sidebar title after the host permission check, even if a rename arrived meanwhile.
  const topics = useRef(catalog);
  useLayoutEffect(() => { topics.current = catalog; }, [catalog]);
  useEffect(() => { if (desktop) return watchDesktopNotifications(); }, [client, desktop]);
  useEffect(() => client.onTaskNotice((notice) => {
    const task = taskNotification(notice);
    if (!task) return;
    const { event, temporary } = notice;
    const chatId = event.chat_id;
    const sessionKey = notice.sessionKey ?? `websocket:${chatId}`;
    const turnId = event.event === "turn_end" && task.outcome === "completed" && !temporary ? event.turn_id : undefined;
    const body = t(desktop ? `settings.notifications.systemTask.${task.outcome}` : `settings.notifications.${task.outcome}`);
    const options = {
      key: task.key, url: notificationChatUrl(chatId, temporary, sessionKey),
      readPreview: turnId ? () => ({
        title: notificationTitleExcerpt(desktop ? topics.current?.get(sessionKey)?.title : client.readTurnPrompt(chatId, turnId)),
        body: notificationExcerpt(client.readTurnReply(chatId, turnId)),
      }) : undefined,
    };
    if (desktop) void showDesktopNotification(body, options, () => client.canOpenTaskNotification(chatId, temporary, sessionKey));
    else void showBrowserNotification(body, options);
  }), [client, desktop, t]);
  return null;
}
