import type { WorkspaceTopBarProps } from "@/components/session/WorkspaceTopBar";
import { buildSessionIntelligence } from "@/lib/session-intelligence";
import type { ChatSummary } from "@/lib/types";

const noop = () => {};

export function workspaceTopBarProps(sessions: ChatSummary[] = []): WorkspaceTopBarProps {
  const activeKey = sessions[0]?.key ?? null;
  const intelligence = buildSessionIntelligence(sessions, {
    activeKey, pinnedKeys: [], archivedKeys: [], runningChatIds: [], updatedChatIds: [], recoveryChatIds: [],
    titleOverrides: {}, projectNameOverrides: {}, automationCountsByKey: null, paneGroups: {},
    generalLabel: "General", channelLabel: platform => platform, fallbackTitle: "New topic",
  });
  return {
    view: activeKey ? "chat" : "overview", intelligence, theme: "light",
    activeDialogues: [], mobile: false,
    activeSession: activeKey ? intelligence.byKey.get(activeKey)! : null, activeTemporaryTitle: null,
    visibleSessionKeys: new Set(sessions.map(session => session.key)),
    onRequestRename: async () => {}, onOpenOverview: noop, onSelectSession: noop, onNewChat: noop, onArchiveSession: noop, onOpenSearch: noop,
    onOpenApps: noop, onOpenAutomations: noop, onOpenSettings: noop, onToggleTheme: noop,
  };
}
