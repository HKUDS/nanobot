import { useState } from "react";
import { ThreadShell } from "@/components/thread/ThreadShell";
import { PaneWorkbench } from "@/components/workbench/PaneWorkbench";
import { MissionControlView } from "@/components/session/MissionControlView";
import { buildSessionIntelligence, type OverviewScope } from "@/lib/session-intelligence";
import type { ChatSummary, WorkspaceScopePayload } from "@/lib/types";
import { StartupSkeleton } from "@/components/StartupSkeleton";
import { settings } from "@/dev/gallery/settings";
import "@/components/startup-skeleton.css";

import "@/components/startup-conversation.css";

const noop = () => {};
const session: ChatSummary = { key: "websocket:skeleton", chatId: "skeleton", channel: "websocket", title: "Example thread", createdAt: null, updatedAt: null, preview: "" };
const intelligence = buildSessionIntelligence([session], {
  pinnedKeys: [], archivedKeys: [], runningChatIds: [], updatedChatIds: [], recoveryChatIds: [],
  titleOverrides: {}, projectNameOverrides: {}, automationCountsByKey: null, paneGroups: {}, activeKey: null,
  generalLabel: "General", channelLabel: platform => platform, fallbackTitle: "New topic",
});

export function NewChatSkeletonFixture() {
  const params = new URLSearchParams(location.search);
  const [workspaceScope, setWorkspaceScope] = useState<WorkspaceScopePayload>({ project_path: "/workspace", access_mode: "full" });
  const [overviewScope, setOverviewScope] = useState<OverviewScope>("all");
  const existingChat = params.has("existing");
  const overview = params.has("overview");
  const dark = params.has("dark");
  document.documentElement.classList.toggle("dark", dark);
  return <div className="flex flex-col overflow-hidden bg-background" style={{ height: "100dvh" }}>
    {params.has("loading") ? <StartupSkeleton surface={overview ? "overview" : "chat"} existingChat={existingChat} /> : <>
      <div aria-hidden="true" className="h-12 -mb-3 shrink-0" />
      <main className="thread-workspace relative flex min-w-0 flex-1 flex-col overflow-hidden">
        {overview ? <MissionControlView intelligence={intelligence} activeKey={null} refreshAutomationCounts={async () => null}
          scope={overviewScope} onScopeChange={setOverviewScope}
          onSelectSession={noop} onSelectWorkbenchGroup={noop} onNewChat={noop} onNewChatInProject={noop}
          onTogglePin={noop} onArchiveMany={noop} onRequestDeleteMany={noop} onRequestRename={async () => {}} onRequestRenameProject={noop} />
        : params.has("split") ? <PaneWorkbench
          panes={[{ key: "one", title: "One" }, { key: "two", title: "Two" }, { key: "three", title: "Three" }]}
          activePaneKey="one" layout="columns" showLayoutControl={false} onActivatePane={noop} onAddPane={noop}
          onLayoutChange={noop} onPaneOrderChange={noop}
          renderPane={(_pane, context) => <ThreadShell session={null} title="nanobot" onToggleSidebar={noop}
            headerPortalTarget={context.headerPortalTarget} headerActive={context.active}
            composerPortalTarget={context.composerPortalTarget} composerActive={context.active} settingsSnapshot={settings}
            navigationFrame={context.navigationFrame} multiplePanes={context.multiplePanes} emptyComposerVariant="thread" />}
        /> : <ThreadShell hideHeader session={existingChat ? session : null} title="nanobot" onToggleSidebar={noop} theme={dark ? "dark" : "light"}
          hideSidebarToggleForHostChrome onTemporaryChatEnabledChange={noop} settingsSnapshot={settings}
          workspaceScope={workspaceScope}
          workspaceDefaultScope={{ project_path: "/workspace", access_mode: "full" }}
          workspaceControls={{ can_change_project: true, can_browse_directories: true }} onWorkspaceScopeChange={setWorkspaceScope} />}
      </main>
    </>}
  </div>;
}
