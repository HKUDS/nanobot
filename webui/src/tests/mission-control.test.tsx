import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("@/components/remote/HostSwitcher", () => ({
  HostSwitcher: () => <button type="button" aria-label="Switch host">Host</button>,
  HostSwitcherMenuItem: () => null,
  HostSwitcherSheet: () => null,
}));

vi.mock("@/components/thread/lazy-thread-shell", () => ({ preloadThreadShellOnIntent: vi.fn() }));
import { preloadThreadShellOnIntent } from "@/components/thread/lazy-thread-shell";
import { MissionControlView, type MissionControlViewProps } from "@/components/session/MissionControlView";
import { WorkspaceTopBar, type WorkspaceTopBarProps } from "@/components/session/WorkspaceTopBar";
import i18n from "@/i18n";
import { buildSessionIntelligence, type SessionIntelligenceOptions } from "@/lib/session-intelligence";
import type { ChatSummary } from "@/lib/types";

const NOW = Date.parse("2026-11-23T12:00:00Z");
const minsAgo = (mins: number) => new Date(NOW - mins * 60_000).toISOString();

function missionProps(): MissionControlViewProps {
  return {
    intelligence: buildFixture(), activeKey: null,
    refreshAutomationCounts: vi.fn(async () => new Map()),
    onSelectSession: vi.fn(), onSelectWorkbenchGroup: vi.fn(), onNewChat: vi.fn(),
    onNewChatInProject: vi.fn(), onTogglePin: vi.fn(), onArchiveMany: vi.fn(),
    onRequestDeleteMany: vi.fn(), onRequestRename: vi.fn(async () => {}), onRequestRenameProject: vi.fn(),
  };
}

function buildFixture(extra: ChatSummary[] = [], options: Partial<SessionIntelligenceOptions> = {}) {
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
      handle: { id: "handle_0123456789abcdef0123456789abcdef", name: "malo" },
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
  return buildSessionIntelligence([...sessions, ...extra], {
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
    ...options,
  });
}

describe("MissionControlView & WorkspaceTopBar", () => {
  afterEach(() => {
    cleanup();
  });

  it("warms the shared chat view on navigation intent without opening or selecting the session", async () => {
    const props = missionProps();
    const user = userEvent.setup();
    vi.mocked(preloadThreadShellOnIntent).mockClear();
    render(<MissionControlView {...props} />);
    const row = screen.getByRole("button", { name: /^Fix arm64 cache/ });
    expect(preloadThreadShellOnIntent).not.toHaveBeenCalled();
    await user.hover(row);
    fireEvent.focus(row);
    expect(preloadThreadShellOnIntent).toHaveBeenCalledTimes(2);
    expect(props.onSelectSession).not.toHaveBeenCalled();
    await user.click(row);
    expect(props.onSelectSession).toHaveBeenCalledWith("websocket:alpha-ready");
  });

  it("surfaces running & ready-to-review attention cards, smart cleanup archive, and separate Done tab", async () => {
    const user = userEvent.setup();
    const intelligence = buildFixture();
    const onArchiveMany = vi.fn();
    const onSelectSession = vi.fn();

    render(
      <MissionControlView
        refreshAutomationCounts={async () => new Map()}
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
    await user.click(screen.getByRole("button", { name: "More actions" }));
    await user.click(screen.getByRole("menuitem", { name: "Select stale 7d" }));
    await user.click(screen.getByRole("button", { name: "Archive" }));
    expect(onArchiveMany).toHaveBeenCalledWith(["websocket:alpha-stale"], true);

    // Switching to Archived reveals archived sessions
    await user.click(screen.getByRole("button", { name: "More actions" }));
    await user.click(screen.getByRole("menuitem", { name: "Archived" }));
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
        refreshAutomationCounts={async () => new Map()}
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
    await user.click(screen.getByRole("button", { name: "More actions" }));
    await user.click(screen.getByRole("menuitem", { name: "Archived" }));
    expect(screen.getByText("Beta archived thread")).toBeInTheDocument();

    // Filtering to alpha keeps the selected alpha tab visible and scopes Archived to alpha
    await user.click(screen.getByRole("button", { name: "Back" }));
    await user.click(screen.getByRole("tab", { name: "alpha" }));
    await user.click(screen.getByRole("button", { name: "More actions" }));
    await user.click(screen.getByRole("menuitem", { name: "Archived" }));
    expect(screen.getByRole("tab", { name: "alpha" })).toHaveAttribute("aria-selected", "true");
    expect(screen.queryByText("Beta archived thread")).not.toBeInTheDocument();
  });

  it("moves native focus between rendered rows without stealing Enter from other controls", async () => {
    const user = userEvent.setup();
    const props = missionProps();
    render(<MissionControlView {...props} />);
    await user.keyboard("j");
    const runningTitle = screen.getByRole("button", { name: "Deploy ingress controller infra" });
    expect(runningTitle).toHaveFocus();
    await user.tab({ shift: true });
    const runningSelect = screen.getByRole("button", { name: "Select: Deploy ingress controller" });
    await user.keyboard(" ");
    expect(runningSelect).toHaveFocus();
    expect(runningSelect).toHaveAttribute("aria-pressed", "true");
    await user.keyboard(" ");
    expect(runningSelect).toHaveAttribute("aria-pressed", "false");
    await user.tab();
    expect(runningTitle).toHaveFocus();
    await user.keyboard("ej{Enter}");
    expect(props.onSelectSession).toHaveBeenCalledWith("websocket:alpha-ready");
    expect(props.onArchiveMany).not.toHaveBeenCalled();
    await user.keyboard("e");
    await waitFor(() => expect(props.onArchiveMany).toHaveBeenCalledWith(["websocket:alpha-ready"], true));

    const select = screen.getByRole("button", { name: "Select: One-off DNS lookup" });
    act(() => select.focus());
    await user.keyboard("{Enter}");
    expect(select).toHaveAttribute("aria-pressed", "true");
    expect(props.onSelectSession).toHaveBeenCalledTimes(1);
  });

  it("wraps at the last rendered session and includes more rows after expansion", async () => {
    const user = userEvent.setup();
    const base = buildFixture().all[0].session;
    const extra = Array.from({ length: 50 }, (_, index) => ({ ...base, key: `websocket:x${index}`, chatId: `x${index}`, title: `Extra ${index}` }));
    const { container } = render(<MissionControlView {...missionProps()} intelligence={buildFixture(extra)} />);
    const rows = () => Array.from(container.querySelectorAll<HTMLButtonElement>("button[data-mission-session-row]"));
    const last = rows().at(-1)!;
    await user.keyboard("k");
    expect(last).toHaveFocus();
    await user.keyboard("j");
    expect(rows()[0]).toHaveFocus();
    await user.click(screen.getByRole("button", { name: /Show .* more/ }));
    act(() => rows()[0].focus());
    await user.keyboard("k");
    expect(rows().at(-1)).toHaveFocus();
    expect(last).not.toHaveFocus();
  });

  it("offers actions for running and waiting sessions in All without allowing them to be archived", async () => {
    const user = userEvent.setup();
    const props = missionProps();
    render(<MissionControlView {...props} intelligence={buildFixture([], { recoveryChatIds: ["alpha-ready"] })} />);
    for (const [title, key] of [["Fix arm64 cache", "websocket:alpha-ready"], ["Deploy ingress controller", "websocket:alpha-run"]]) {
      const row = screen.getByText(title).closest("li")!;
      await user.click(within(row).getByRole("button", { name: `Topic actions for ${title}` }));
      expect(screen.queryByRole("menuitem", { name: "Archive" })).not.toBeInTheDocument();
      await user.click(screen.getByRole("menuitem", { name: "Pin" }));
      expect(props.onTogglePin).toHaveBeenLastCalledWith(key);
      expect(props.onSelectSession).not.toHaveBeenCalled();
      await user.click(within(row).getByRole("button", { name: `Select: ${title}` }));
    }
    expect(screen.getByRole("button", { name: "Archive" })).toBeDisabled();
    await user.click(screen.getByRole("button", { name: "Select: One-off DNS lookup" }));
    await user.click(screen.getByRole("button", { name: "Archive" }));
    expect(props.onArchiveMany).toHaveBeenCalledWith(["websocket:alpha-stale"], true);
  });

  it("selects only stale 7d sessions and rechecks their bindings before bulk actions", async () => {
    const user = userEvent.setup();
    const props = missionProps();
    const base = props.intelligence.byKey.get("websocket:alpha-stale")!.session;
    const quick = { ...base, key: "websocket:quick", chatId: "quick", title: "Two-day quick chat", updatedAt: minsAgo(2 * 1440), createdAt: minsAgo(2 * 1440 + 1) };
    const counts = new Map([[base.key, 1]]);
    const refresh = vi.fn(async () => counts);
    const { rerender } = render(<MissionControlView {...props} intelligence={buildFixture([quick])} refreshAutomationCounts={refresh} />);
    await user.click(screen.getByRole("button", { name: "More actions" }));
    await user.click(screen.getByRole("menuitem", { name: "Select stale 7d" }));
    expect(screen.getByRole("button", { name: "Select: Two-day quick chat" })).toHaveAttribute("aria-pressed", "false");
    await user.click(screen.getByRole("button", { name: "Archive" }));
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(props.onArchiveMany).not.toHaveBeenCalled();
    rerender(<MissionControlView {...props} intelligence={buildFixture([quick], { automationCountsByKey: counts })} />);
    expect(screen.queryByTestId("mission-control-batch-bar")).not.toBeInTheDocument();
  });

  it("supports on-demand batch selection with optional stale quick-select and bulk archive", async () => {
    const user = userEvent.setup();
    const intelligence = buildFixture();
    const onArchiveMany = vi.fn();

    render(
      <MissionControlView
        refreshAutomationCounts={async () => new Map()}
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

    expect(screen.queryByRole("tab", { name: "Tidy" })).not.toBeInTheDocument();
    expect(screen.queryByTestId("mission-control-batch-bar")).not.toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Select: One-off DNS lookup" }));
    const batchBar = screen.getByTestId("mission-control-batch-bar");
    expect(within(batchBar).getByText("1 selected")).toBeInTheDocument();
    await user.click(within(batchBar).getByRole("button", { name: "Archive" }));
    expect(onArchiveMany).toHaveBeenCalledWith(["websocket:alpha-stale"], true);
  });

  it("supports creating a group from multi-selected sessions right in Overview", async () => {
    const user = userEvent.setup();
    const intelligence = buildFixture();
    const onCreateGroup = vi.fn();

    render(
      <MissionControlView
        refreshAutomationCounts={async () => new Map()}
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

    await user.click(screen.getByRole("button", { name: "Select: Fix arm64 cache" }));
    await user.click(screen.getByRole("button", { name: "Select: One-off DNS lookup" }));
    const batchBar = screen.getByTestId("mission-control-batch-bar");
    await user.click(within(batchBar).getByRole("button", { name: "Create group" }));
    expect(onCreateGroup).toHaveBeenCalledWith([
      "websocket:alpha-ready",
      "websocket:alpha-stale",
    ]);
  });

  function topBar(overrides: Partial<WorkspaceTopBarProps> = {}) {
    const intelligence = buildFixture();
    const activeSession = intelligence.byKey.get("websocket:alpha-ready")!;
    return <WorkspaceTopBar view="chat" intelligence={intelligence} theme="light"
      activeSession={activeSession} activeTemporaryTitle={null} mobile={false} activeDialogues={[]}
      visibleSessionKeys={new Set([activeSession.session.key])} onOpenOverview={vi.fn()}
      onSelectSession={vi.fn()} onRequestRename={vi.fn()} onNewChat={vi.fn()} onArchiveSession={vi.fn()} onOpenSearch={vi.fn()}
      onOpenApps={vi.fn()} onOpenAutomations={vi.fn()} onOpenSettings={vi.fn()} onToggleTheme={vi.fn()}
      {...overrides} />;
  }

  it("offers archive in the top bar and its overflow only after a session leaves running or recovery", async () => {
    await i18n.changeLanguage("fr");
    const user = userEvent.setup();
    const key = "websocket:alpha-run";
    const onArchiveSession = vi.fn();
    const view = (options: Partial<SessionIntelligenceOptions>) => {
      const intelligence = buildFixture([], { activeKey: key, ...options });
      return topBar({ intelligence, activeSession: intelligence.byKey.get(key)!, visibleSessionKeys: new Set([key]), onArchiveSession });
    };
    const mounted = render(view({ runningChatIds: ["alpha-run"] }));
    const archive = { name: "Archiver la session" };
    const openOverflow = () => user.click(screen.getByRole("button", { name: "Plus" }));
    const expectProtected = async () => {
      expect(screen.queryByRole("button", archive)).not.toBeInTheDocument();
      await openOverflow();
      expect(screen.getByRole("menu")).toBeVisible();
      expect(screen.queryByRole("menuitem", archive)).not.toBeInTheDocument();
      await user.keyboard("{Escape}");
    };
    await expectProtected();
    mounted.rerender(view({ runningChatIds: [], recoveryChatIds: ["alpha-run"] }));
    await expectProtected();
    mounted.rerender(view({ runningChatIds: [] }));
    expect(screen.getByRole("button", archive)).toBeVisible();
    await openOverflow();
    await user.click(screen.getByRole("menuitem", archive));
    expect(onArchiveSession).toHaveBeenCalledWith(key, true);
  });

  it("keeps the same active conversations reachable in both split and single-pane chat", async () => {
    const user = userEvent.setup();
    vi.stubGlobal("innerWidth", 1440);
    const intelligence = buildFixture();
    const panes = intelligence.attention;
    const active = intelligence.byKey.get("websocket:alpha-ready")!;
    const onSelectSession = vi.fn();
    const view = (keys: string[]) => topBar({ intelligence, activeSession: active,
      visibleSessionKeys: new Set(keys), onSelectSession,
      activeDialogues: panes.map(item => ({ key: item.session.key, title: item.title,
        reason: item.attention === "running" ? "running" : "updated" })),
    });
    try {
      const mounted = render(view(panes.map(pane => pane.session.key)));
      // Split chat yields auto-pin to the capsule by default and highlights only the focused pane.
      expect(screen.queryByRole("region", { name: "Chats" })).toBeNull();
      await user.click(screen.getByTestId("live-pulse-trigger"));
      const splitDialog = screen.getByRole("dialog", { name: "Chats" });
      expect(within(splitDialog).getAllByRole("listitem")).toHaveLength(2);
      expect(within(splitDialog).getByRole("button", { name: /Fix arm64 cache/ })).toHaveAttribute("aria-current", "page");
      expect(within(splitDialog).getByRole("button", { name: /Fix arm64 cache/ })).toHaveAttribute("data-pane-state", "active");
      expect(within(splitDialog).getByRole("button", { name: /Deploy ingress controller/ })).not.toHaveAttribute("aria-current");
      expect(within(splitDialog).getByRole("button", { name: /Deploy ingress controller/ })).toHaveAttribute("data-pane-state", "visible");
      await user.keyboard("{Escape}");
      mounted.rerender(view([active.session.key]));
      expect(within(screen.getByRole("region", { name: "Chats" })).getAllByRole("listitem")).toHaveLength(2);
      await user.click(within(screen.getByRole("region", { name: "Chats" })).getByRole("button", { name: /Deploy ingress controller/ }));
      expect(onSelectSession).toHaveBeenCalledWith("websocket:alpha-run");
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("auto-pins only in wide single-pane chat by default, while an explicit pin stays pinned across all views", async () => {
    const user = userEvent.setup();
    vi.stubGlobal("innerWidth", 1440);
    const intelligence = buildFixture();
    const active = intelligence.byKey.get("websocket:alpha-ready")!;
    const activeDialogues = intelligence.attention.map(item => ({
      key: item.session.key,
      title: item.title,
      reason: item.attention === "running" ? "running" as const : "updated" as const,
    }));
    try {
      const mounted = render(topBar({
        intelligence, view: "chat", activeSession: active, visibleSessionKeys: new Set([active.session.key]), activeDialogues,
      }));
      expect(screen.getByRole("region", { name: "Chats" })).toBeVisible();
      for (const view of ["overview", "settings", "apps", "automations", "remote"] as const) {
        mounted.rerender(topBar({ intelligence, view, activeSession: active, visibleSessionKeys: new Set([active.session.key]), activeDialogues }));
        expect(screen.queryByRole("region", { name: "Chats" })).toBeNull();
        expect(screen.getByTestId("live-pulse-trigger")).toBeVisible();
      }
      await user.click(screen.getByTestId("live-pulse-trigger"));
      await user.click(screen.getByRole("button", { name: "Pin panel" }));
      for (const view of ["overview", "settings", "apps", "automations", "remote", "chat"] as const) {
        mounted.rerender(topBar({ intelligence, view, activeSession: active, visibleSessionKeys: new Set([active.session.key]), activeDialogues }));
        expect(screen.getByRole("region", { name: "Chats" })).toBeVisible();
      }
    } finally {
      localStorage.removeItem("nanobot-webui.active-dialogues-panel");
      vi.unstubAllGlobals();
    }
  });

  it("closes a temporary session with the keyboard without selecting it", async () => {
    const user = userEvent.setup();
    const onCloseTemporaryChat = vi.fn(), onSelectSession = vi.fn();
    const session = { key: "websocket:temp", channel: "websocket", chatId: "temp", createdAt: null,
      updatedAt: null, preview: "Private draft" };
    render(topBar({ temporarySessions: [session], onCloseTemporaryChat, onSelectSession }));
    screen.getByRole("button", { name: "Switch session" }).focus();
    await user.keyboard("{ArrowDown}");
    expect(screen.getByRole("menuitem", { name: "New topic" })).toHaveFocus();
    await user.keyboard("{ArrowDown}");
    expect(screen.getByRole("menuitem", { name: "Private draft" })).toHaveFocus();
    await user.keyboard("{ArrowDown}");
    expect(screen.getByRole("menuitem", { name: "Close temporary chat: Private draft" })).toHaveFocus();
    await user.keyboard("{Enter}");
    expect(onCloseTemporaryChat).toHaveBeenCalledWith(session.key);
    expect(onSelectSession).not.toHaveBeenCalled();
  });

  it("offers details and dismissal in the top bar for externally managed updates", async () => {
    const onDismiss = vi.fn(), onRequestUpdate = vi.fn();
    render(topBar({ availableUpdate: { version: "0.3.6", installationMethod: "container", onDismiss, onRequestUpdate },
      onOpenUpdates: vi.fn() }));
    fireEvent.click(screen.getByRole("button", { name: "Update available v0.3.6" }));
    expect(screen.getByRole("button", { name: "View details" })).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Dismiss update notice" }));
    expect(onDismiss).toHaveBeenCalledOnce();
    expect(onRequestUpdate).not.toHaveBeenCalled();
  });

  it("switches to another session with the same title without offering the current session again", () => {
    const onSelectSession = vi.fn();
    const intelligence = buildFixture([], { titleOverrides: { "websocket:alpha-run": "Fix arm64 cache" } });
    render(topBar({ intelligence, onSelectSession }));

    const breadcrumb = screen.getByRole("navigation", { name: "Breadcrumb" });
    expect(breadcrumb).toHaveTextContent(/@malo\s*Fix arm64 cache/);
    fireEvent.pointerDown(within(breadcrumb).getByRole("button", { name: "Switch session" }), { button: 0 });
    const menu = within(screen.getByTestId("topbar-session-switcher-popover"));
    const matches = menu.getAllByRole("menuitem", { name: /Fix arm64 cache/ });
    expect(matches).toHaveLength(1);
    fireEvent.click(matches[0]);
    expect(onSelectSession).toHaveBeenCalledWith("websocket:alpha-run");
  });

  it("hides session detail at rest only while the active dialogues panel is pinned and starts new topics in the chosen workspace", async () => {
    const user = userEvent.setup();
    vi.stubGlobal("innerWidth", 1440);
    const onNewChat = vi.fn();
    const onNewChatInProject = vi.fn();
    const intelligence = buildFixture([
      {
        key: "websocket:web-1",
        channel: "websocket",
        chatId: "web-1",
        createdAt: minsAgo(40),
        updatedAt: minsAgo(5),
        title: "Polish landing page",
        preview: "Updated hero",
        workspaceScope: { project_path: "/code/web", project_name: "web", access_mode: "restricted" },
        projectLocked: true,
      },
      {
        key: "websocket:general-1",
        channel: "websocket",
        chatId: "general-1",
        createdAt: minsAgo(50),
        updatedAt: minsAgo(10),
        title: "Quick scratchpad",
        preview: "Notes",
        workspaceScope: { project_path: "/workspace", project_name: "Workspace", access_mode: "restricted" },
        projectLocked: false,
      },
    ]);
    const activeSession = intelligence.byKey.get("websocket:alpha-ready")!;
    const activeDialogues = [{
      key: activeSession.session.key,
      title: activeSession.title,
      reason: "updated" as const,
    }];
    try {
      const mounted = render(topBar({
        intelligence,
        activeSession,
        activeDialogues: [],
        onNewChat,
        onNewChatInProject,
      }));

      // Without a pinned Chats panel, the session title stays visible at rest.
      const breadcrumb = screen.getByRole("navigation", { name: "Breadcrumb" });
      expect(breadcrumb).not.toHaveClass("session-crumb-region");
      expect(breadcrumb).not.toHaveAttribute("data-menu-open");

      // Once the Chats panel auto-pins on desktop, the session title collapses behind the hover region.
      mounted.rerender(topBar({
        intelligence,
        activeSession,
        activeDialogues,
        onNewChat,
        onNewChatInProject,
      }));
      expect(screen.getByRole("region", { name: "Chats" })).toBeVisible();
      expect(breadcrumb).toHaveClass("session-crumb-region");
      expect(breadcrumb).not.toHaveAttribute("data-menu-open");

      await user.click(within(breadcrumb).getByRole("button", { name: "Switch session" }));
      expect(breadcrumb).toHaveAttribute("data-menu-open", "true");
      const switcherMenu = within(screen.getByTestId("topbar-session-switcher-popover"));
      await user.click(switcherMenu.getByRole("menuitem", { name: "New topic" }));
      expect(onNewChatInProject).toHaveBeenLastCalledWith("/code/infra", "infra");

      await user.click(within(breadcrumb).getByRole("button", { name: "Switch project" }));
      expect(breadcrumb).toHaveAttribute("data-menu-open", "true");
      screen.getByRole("menuitem", { name: "web" }).focus();
      await user.keyboard("{ArrowRight}");
      const webNewTopic = await screen.findByRole("menuitem", { name: "New topic" });
      expect(webNewTopic).toHaveFocus();
      await user.keyboard("{Enter}");
      expect(onNewChatInProject).toHaveBeenLastCalledWith("/code/web", "web");

      await user.click(within(breadcrumb).getByRole("button", { name: "Switch project" }));
      screen.getByRole("menuitem", { name: "General" }).focus();
      await user.keyboard("{ArrowRight}");
      const generalNewTopic = await screen.findByRole("menuitem", { name: "New topic" });
      expect(generalNewTopic).toHaveFocus();
      await user.keyboard("{Enter}");
      expect(onNewChatInProject).toHaveBeenLastCalledWith();
      expect(onNewChat).not.toHaveBeenCalled();

      // Unpinning the Chats panel immediately restores the always-visible session title.
      await user.click(screen.getByRole("button", { name: "Unpin panel" }));
      expect(screen.queryByRole("region", { name: "Chats" })).toBeNull();
      expect(breadcrumb).not.toHaveClass("session-crumb-region");
    } finally {
      localStorage.removeItem("nanobot-webui.active-dialogues-panel");
      vi.unstubAllGlobals();
    }
  });
});
