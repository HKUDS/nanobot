import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("@/components/remote/HostSwitcher", () => ({
  HostSwitcher: () => <button type="button" aria-label="Switch host">Host</button>,
}));

import { MissionControlView } from "@/components/session/MissionControlView";
import { WorkspaceTopBar } from "@/components/session/WorkspaceTopBar";
import { buildSessionIntelligence } from "@/lib/session-intelligence";
import type { ChatSummary } from "@/lib/types";

const NOW = Date.parse("2026-11-23T12:00:00Z");
const minsAgo = (mins: number) => new Date(NOW - mins * 60_000).toISOString();

function buildFixture() {
  const sessions: ChatSummary[] = [
    {
      key: "websocket:alpha-run",
      channel: "websocket",
      chatId: "alpha-run",
      createdAt: minsAgo(60),
      updatedAt: minsAgo(2),
      title: "Deploy ingress controller",
      preview: "Running helm upgrade",
      runStartedAt: (NOW - 90_000) / 1000,
      workspaceScope: { project_path: "/code/infra", project_name: "infra", access_mode: "restricted" },
      projectLocked: true,
    },
    {
      key: "websocket:alpha-ready",
      channel: "websocket",
      chatId: "alpha-ready",
      createdAt: minsAgo(120),
      updatedAt: minsAgo(15),
      title: "Fix arm64 cache",
      preview: "Workflow updated",
      workspaceScope: { project_path: "/code/infra", project_name: "infra", access_mode: "restricted" },
      projectLocked: true,
    },
    {
      key: "websocket:alpha-stale",
      channel: "websocket",
      chatId: "alpha-stale",
      createdAt: minsAgo(14_000),
      updatedAt: minsAgo(13_998),
      title: "One-off DNS lookup",
      preview: "TXT record format",
      workspaceScope: { project_path: "/code/infra", project_name: "infra", access_mode: "restricted" },
      projectLocked: true,
    },
    {
      key: "websocket:done-chat",
      channel: "websocket",
      chatId: "done-chat",
      createdAt: minsAgo(20_000),
      updatedAt: minsAgo(19_000),
      title: "Old finished task",
      preview: "Completed",
      workspaceScope: { project_path: "/code/infra", project_name: "infra", access_mode: "restricted" },
      projectLocked: true,
    },
  ];
  return buildSessionIntelligence(sessions, {
    pinnedKeys: [],
    archivedKeys: ["websocket:done-chat"],
    runningChatIds: ["alpha-run"],
    updatedChatIds: ["alpha-ready"],
    recoveryChatIds: [],
    titleOverrides: {},
    projectNameOverrides: {},
    automationCountsByKey: new Map(),
    paneGroups: {},
    activeKey: null,
    defaultWorkspacePath: "/workspace",
    generalLabel: "General",
    fallbackTitle: "New chat",
    nowMs: NOW,
  });
}

describe("MissionControlView & WorkspaceTopBar", () => {
  afterEach(() => {
    cleanup();
  });

  it("surfaces running & ready-to-review attention cards, smart cleanup archive, and separate Done tab", async () => {
    const user = userEvent.setup();
    const intelligence = buildFixture();
    const onArchiveMany = vi.fn();
    const onSelectSession = vi.fn();

    render(
      <MissionControlView
        intelligence={intelligence}
        activeKey={null}
        onSelectSession={onSelectSession}
        onSelectWorkbenchGroup={() => {}}
        onNewChat={() => {}}
        onNewChatInProject={() => {}}
        onTogglePin={() => {}}
        onArchiveMany={onArchiveMany}
        onRequestDeleteMany={() => {}}
        onRequestRename={async () => {}}
        onRequestRenameProject={() => {}}
      />,
    );

    expect(screen.getAllByText("Deploy ingress controller")).toHaveLength(1);
    expect(screen.getAllByText("Fix arm64 cache")).toHaveLength(1);
    // Done session is isolated from the Open workspace view
    expect(screen.queryByText("Old finished task")).not.toBeInTheDocument();

    // Quick-select stale candidate from overflow menu and archive it via floating pill
    await user.click(screen.getByTestId("mission-control-more-menu"));
    await user.click(screen.getByTestId("mission-control-select-stale-menu"));
    await user.click(screen.getByRole("button", { name: /^(Archive|归档)$/ }));
    expect(onArchiveMany).toHaveBeenCalledWith(["websocket:alpha-stale"], true);

    // Switching to Archived reveals archived sessions
    await user.click(screen.getByTestId("mission-control-more-menu"));
    await user.click(screen.getByTestId("mission-control-archived-toggle"));
    expect(screen.getByText("Old finished task")).toBeInTheDocument();
  });

  it("scopes Archived counts to the selected project and keeps the selected project tab visible across Active and Archived", async () => {
    const user = userEvent.setup();
    const sessions: ChatSummary[] = [
      {
        key: "websocket:alpha-open",
        channel: "websocket",
        chatId: "alpha-open",
        createdAt: minsAgo(60),
        updatedAt: minsAgo(10),
        title: "Alpha active thread",
        preview: "",
        workspaceScope: { project_path: "/code/alpha", project_name: "alpha", access_mode: "restricted" },
        projectLocked: true,
      },
      {
        key: "websocket:beta-done",
        channel: "websocket",
        chatId: "beta-done",
        createdAt: minsAgo(20_000),
        updatedAt: minsAgo(19_000),
        title: "Beta archived thread",
        preview: "",
        workspaceScope: { project_path: "/code/beta", project_name: "beta", access_mode: "restricted" },
        projectLocked: true,
      },
    ];
    const intelligence = buildSessionIntelligence(sessions, {
      pinnedKeys: [],
      archivedKeys: ["websocket:beta-done"],
      runningChatIds: [],
      updatedChatIds: [],
      recoveryChatIds: [],
      titleOverrides: {},
      projectNameOverrides: {},
      automationCountsByKey: new Map(),
      paneGroups: {},
      activeKey: null,
      defaultWorkspacePath: "/workspace",
      generalLabel: "General",
      fallbackTitle: "New chat",
      nowMs: NOW,
    });

    render(
      <MissionControlView
        intelligence={intelligence}
        activeKey={null}
        onSelectSession={() => {}}
        onSelectWorkbenchGroup={() => {}}
        onNewChat={() => {}}
        onNewChatInProject={() => {}}
        onTogglePin={() => {}}
        onArchiveMany={() => {}}
        onRequestDeleteMany={() => {}}
        onRequestRename={async () => {}}
        onRequestRenameProject={() => {}}
      />,
    );

    // Globally Archived shows beta's archived thread
    await user.click(screen.getByTestId("mission-control-more-menu"));
    await user.click(screen.getByTestId("mission-control-archived-toggle"));
    expect(screen.getByText("Beta archived thread")).toBeInTheDocument();

    // Filtering to alpha keeps the selected alpha tab visible and scopes Archived to alpha
    await user.click(screen.getByRole("button", { name: /^(Back|返回)$/ }));
    await user.click(screen.getByRole("tab", { name: "alpha" }));
    await user.click(screen.getByTestId("mission-control-more-menu"));
    await user.click(screen.getByTestId("mission-control-archived-toggle"));
    expect(screen.getByRole("tab", { name: "alpha" })).toHaveAttribute("aria-selected", "true");
    expect(screen.queryByText("Beta archived thread")).not.toBeInTheDocument();
  });

  it("supports keyboard focus navigation with scrollIntoView, Escape reset, and safe archiving on non-live rows", () => {
    vi.useFakeTimers();
    try {
      const intelligence = buildFixture();
      const onArchiveMany = vi.fn();
      const onSelectSession = vi.fn();
      const scrollSpy = vi.fn();

      const { container } = render(
        <MissionControlView
          intelligence={intelligence}
          activeKey={null}
          onSelectSession={onSelectSession}
          onSelectWorkbenchGroup={() => {}}
          onNewChat={() => {}}
          onNewChatInProject={() => {}}
          onTogglePin={() => {}}
          onArchiveMany={onArchiveMany}
          onRequestDeleteMany={() => {}}
          onRequestRename={async () => {}}
          onRequestRenameProject={() => {}}
        />,
      );

      for (const row of container.querySelectorAll("[data-mission-session-row]")) {
        row.scrollIntoView = scrollSpy;
      }

      // First j focuses the live running tile; pressing e must NOT archive a live running session
      fireEvent.keyDown(window, { key: "j" });
      expect(scrollSpy).toHaveBeenCalledTimes(1);
      fireEvent.keyDown(window, { key: "e" });
      act(() => {
        vi.advanceTimersByTime(250);
      });
      expect(onArchiveMany).not.toHaveBeenCalled();

      // Next j focuses the non-live row; Enter opens it and e archives it
      fireEvent.keyDown(window, { key: "j" });
      fireEvent.keyDown(window, { key: "Enter" });
      expect(onSelectSession).toHaveBeenCalledWith("websocket:alpha-ready");

      fireEvent.keyDown(window, { key: "e" });
      act(() => {
        vi.advanceTimersByTime(250);
      });
      expect(onArchiveMany).toHaveBeenCalledWith(["websocket:alpha-ready"], true);

      // Escape clears keyboard focus cleanly
      fireEvent.keyDown(window, { key: "Escape" });
      fireEvent.keyDown(window, { key: "Enter" });
      expect(onSelectSession).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("supports on-demand batch selection with optional stale quick-select and bulk archive", async () => {
    const user = userEvent.setup();
    const intelligence = buildFixture();
    const onArchiveMany = vi.fn();

    render(
      <MissionControlView
        intelligence={intelligence}
        activeKey={null}
        onSelectSession={() => {}}
        onSelectWorkbenchGroup={() => {}}
        onNewChat={() => {}}
        onNewChatInProject={() => {}}
        onTogglePin={() => {}}
        onArchiveMany={onArchiveMany}
        onRequestDeleteMany={() => {}}
        onRequestRename={async () => {}}
        onRequestRenameProject={() => {}}
      />,
    );

    expect(screen.queryByRole("tab", { name: /Tidy|整理/ })).not.toBeInTheDocument();
    expect(screen.queryByTestId("mission-control-batch-bar")).not.toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: /^(Select: One-off DNS lookup|选择：One-off DNS lookup)$/ }));
    const batchBar = screen.getByTestId("mission-control-batch-bar");
    expect(within(batchBar).getByText(/1 selected|已选 1 项/)).toBeInTheDocument();
    await user.click(within(batchBar).getByRole("button", { name: /^(Archive|归档)$/ }));
    expect(onArchiveMany).toHaveBeenCalledWith(["websocket:alpha-stale"], true);
  });

  it("supports creating a group from multi-selected sessions right in Overview", async () => {
    const user = userEvent.setup();
    const intelligence = buildFixture();
    const onCreateGroup = vi.fn();

    render(
      <MissionControlView
        intelligence={intelligence}
        activeKey={null}
        onSelectSession={() => {}}
        onSelectWorkbenchGroup={() => {}}
        onNewChat={() => {}}
        onNewChatInProject={() => {}}
        onTogglePin={() => {}}
        onArchiveMany={() => {}}
        onRequestDeleteMany={() => {}}
        onRequestRename={async () => {}}
        onRequestRenameProject={() => {}}
        onCreateGroup={onCreateGroup}
      />,
    );

    await user.click(screen.getByRole("button", { name: /^(Select: Fix arm64 cache|选择：Fix arm64 cache)$/ }));
    await user.click(screen.getByRole("button", { name: /^(Select: One-off DNS lookup|选择：One-off DNS lookup)$/ }));
    const batchBar = screen.getByTestId("mission-control-batch-bar");
    await user.click(within(batchBar).getByRole("button", { name: /Create group|创建分组/ }));
    expect(onCreateGroup).toHaveBeenCalledWith([
      "websocket:alpha-ready",
      "websocket:alpha-stale",
    ]);
  });

  it("switches sessions quickly from the WorkspaceTopBar breadcrumb quick-switcher", () => {
    const intelligence = buildFixture();
    const onSelectSession = vi.fn();
    const activeSession = intelligence.open[0] ?? null;
    const otherSession = intelligence.open[1]!;

    render(
      <WorkspaceTopBar
        view="chat"
        intelligence={intelligence}
        activeSession={activeSession}
        activeTemporaryTitle={null}
        activeWorkbenchGroup={null}
        theme="light"
        onOpenOverview={() => {}}
        onSelectSession={onSelectSession}
        onNewChat={() => {}}
        onDoneSession={() => {}}
        onOpenSearch={() => {}}
        onOpenApps={() => {}}
        onOpenAutomations={() => {}}
        onOpenSettings={() => {}}
        onToggleTheme={() => {}}
      />,
    );

    fireEvent.pointerDown(screen.getByTestId("topbar-session-switcher"), { button: 0 });
    const popover = screen.getByTestId("topbar-session-switcher-popover");
    fireEvent.click(within(popover).getByRole("menuitem", { name: new RegExp(otherSession.title) }));
    expect(onSelectSession).toHaveBeenCalledWith(otherSession.session.key);
  });
});
