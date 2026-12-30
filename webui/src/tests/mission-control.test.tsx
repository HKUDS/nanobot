import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent, { PointerEventsCheckLevel } from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("@/components/remote/LazyHostSwitcher", () => ({
  LazyHostSwitcher: () => <button type="button" aria-label="Switch host">Host</button>,
  LazyHostSwitcherMenuItem: () => null,
  LazyHostSwitcherSheet: () => null,
}));

vi.mock("@/components/thread/lazy-thread-shell", () => ({ preloadThreadShellOnIntent: vi.fn() }));
import { preloadThreadShellOnIntent } from "@/components/thread/lazy-thread-shell";
import { MissionControlView, type MissionControlViewProps } from "@/components/session/MissionControlView";
import { breadcrumbMenuAlignOffset, WorkspaceTopBar, type WorkspaceTopBarProps } from "@/components/session/WorkspaceTopBar";
import { ToastProvider } from "@/components/ui/toast";
import i18n from "@/i18n";
import { buildSessionIntelligence, type SessionIntelligenceOptions } from "@/lib/session-intelligence";
import type { ChatSummary } from "@/lib/types";

const NOW = Date.parse("2026-11-23T12:00:00Z");
const minsAgo = (mins: number) => new Date(NOW - mins * 60_000).toISOString();

function missionProps(): MissionControlViewProps {
  return {
    intelligence: buildFixture(), activeKey: null, scope: "all", onScopeChange: vi.fn(),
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
    generalLabel: "General", channelLabel: platform => platform,
    fallbackTitle: "New chat",
    nowMs: NOW,
    ...options,
  });
}

async function resetScenario() {
  cleanup();
  vi.unstubAllGlobals();
  localStorage.removeItem("nanobot-webui.active-dialogues-panel");
  await i18n.changeLanguage("en");
  document.documentElement.lang = "en";
  localStorage.setItem("nanobot.locale", "en");
  vi.mocked(preloadThreadShellOnIntent).mockClear();
}

describe("MissionControlView & WorkspaceTopBar", () => {
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    localStorage.removeItem("nanobot-webui.active-dialogues-panel");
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

  it("warms thread shell on navigation intent, surfaces attention cards and stale archive, and scopes Archived by project", async () => {
    const props = missionProps();
    const user = userEvent.setup({ pointerEventsCheck: PointerEventsCheckLevel.Never });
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

    await resetScenario();
    const onArchiveMany = vi.fn();
    render(<MissionControlView {...missionProps()} onArchiveMany={onArchiveMany} />);
    expect(screen.getAllByText("Deploy ingress controller")).toHaveLength(1);
    expect(screen.getAllByText("Fix arm64 cache")).toHaveLength(1);
    expect(screen.queryByText("Old finished task")).not.toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "More actions" }));
    await user.click(screen.getByRole("menuitem", { name: "Select stale 7d" }));
    await user.click(screen.getByRole("button", { name: "Archive" }));
    expect(onArchiveMany).toHaveBeenCalledWith(["websocket:alpha-stale"], true);

    await user.click(screen.getByRole("button", { name: "More actions" }));
    await user.click(screen.getByRole("menuitem", { name: "Archived" }));
    expect(screen.getByText("Old finished task")).toBeInTheDocument();

    await resetScenario();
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
    const scopedIntelligence = buildSessionIntelligence(sessions, {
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
      generalLabel: "General", channelLabel: platform => platform,
      fallbackTitle: "New chat",
      nowMs: NOW,
    });

    const scopedProps = { ...missionProps(), intelligence: scopedIntelligence };
    const { rerender } = render(<MissionControlView {...scopedProps} />);
    await user.click(screen.getByRole("button", { name: "More actions" }));
    await user.click(screen.getByRole("menuitem", { name: "Archived" }));
    expect(screen.getByText("Beta archived thread")).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "Back" }));
    const alphaTab = screen.getByRole("tab", { name: "alpha" });
    const alphaScope = { projectId: "project:/code/alpha" };
    await user.click(alphaTab);
    expect(scopedProps.onScopeChange).toHaveBeenCalledWith(alphaScope);
    expect(alphaTab).toHaveAttribute("aria-selected", "false");
    rerender(<MissionControlView {...scopedProps} scope={alphaScope} />);
    await user.click(screen.getByRole("button", { name: "More actions" }));
    await user.click(screen.getByRole("menuitem", { name: "Archived" }));
    expect(screen.getByRole("tab", { name: "alpha" })).toHaveAttribute("aria-selected", "true");
    expect(screen.queryByText("Beta archived thread")).not.toBeInTheDocument();
  });

  it("hides disabled archive-only channels in Active without losing their history", async () => {
    const row = (channel: string, enabled: boolean): ChatSummary => ({
      key: `${channel}:1`, channel, kind: "channel", channelPlatformEnabled: enabled,
      chatId: `channel.${channel}`, title: `${channel} chat`, preview: "", createdAt: null, updatedAt: null,
    });
    const props = { ...missionProps(), intelligence: buildFixture([
      row("wecom", false), row("feishu.work", true), row("qq", false),
    ], { archivedKeys: ["wecom:1", "feishu.work:1"] }) };
    const user = userEvent.setup({ pointerEventsCheck: PointerEventsCheckLevel.Never });
    const { rerender } = render(<MissionControlView {...props} />);
    expect(screen.queryByRole("tab", { name: "wecom" })).not.toBeInTheDocument();
    expect(screen.getByRole("tab", { name: "feishu" })).toBeVisible();
    expect(screen.getByRole("tab", { name: "qq" })).toBeVisible();

    await user.click(screen.getByRole("button", { name: "More actions" }));
    await user.click(screen.getByRole("menuitem", { name: "Archived" }));
    await user.click(screen.getByRole("tab", { name: "wecom" }));
    rerender(<MissionControlView {...props} scope={{ projectId: "workspace:channel:wecom" }} />);
    expect(screen.getByText("wecom chat")).toBeVisible();
    await user.click(screen.getByRole("button", { name: "Back" }));
    expect(screen.queryByRole("tab", { name: "wecom" })).not.toBeInTheDocument();
    expect(props.onScopeChange).toHaveBeenLastCalledWith("all");
  });

  it("moves native focus across rows without stealing Enter and wraps across expanded lists", async () => {
    const user = userEvent.setup({ pointerEventsCheck: PointerEventsCheckLevel.Never });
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
    const archivableTitle = screen.getByRole("button", { name: /^Fix arm64 cache/ });
    expect(archivableTitle).toHaveFocus();
    await user.keyboard("e");
    expect(props.onArchiveMany).not.toHaveBeenCalled();
    expect(archivableTitle).toHaveFocus();

    const archiveButton = screen.getByRole("button", { name: "Archive: Fix arm64 cache" });
    act(() => archiveButton.focus());
    await user.keyboard("{Enter}");
    expect(props.onArchiveMany).toHaveBeenCalledWith(["websocket:alpha-ready"], true);
    expect(screen.getByRole("button", { name: /^One-off DNS lookup/ })).toHaveFocus();

    const select = screen.getByRole("button", { name: "Select: One-off DNS lookup" });
    act(() => select.focus());
    await user.keyboard("{Enter}");
    expect(select).toHaveAttribute("aria-pressed", "true");
    expect(props.onSelectSession).toHaveBeenCalledTimes(1);

    await resetScenario();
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

  it.each(["updated", "pinned"])("keeps only valid selections if a stale topic is %s during delete confirmation", async change => {
    const user = userEvent.setup({ pointerEventsCheck: PointerEventsCheckLevel.Never });
    const props = missionProps();
    const base = props.intelligence.byKey.get("websocket:alpha-stale")!.session;
    const other = { ...base, key: "websocket:other", chatId: "other", title: "Old notes" };
    const { rerender } = render(<MissionControlView {...props} intelligence={buildFixture([other])} />);
    await user.click(screen.getByRole("button", { name: "More actions" }));
    await user.click(screen.getByRole("menuitem", { name: "Select stale 7d" }));
    await user.click(screen.getByRole("button", { name: "Delete" }));
    const dialog = await screen.findByRole("alertdialog", { name: /Delete 2 topics/ });

    const synced = change === "updated"
      ? buildFixture([{ ...other, updatedAt: minsAgo(1) }])
      : buildFixture([other], { pinnedKeys: [other.key] });
    rerender(<MissionControlView {...props} intelligence={synced} />);
    expect(screen.getByText("1 selected")).toBeInTheDocument();
    await user.click(within(dialog).getByRole("button", { name: "Delete" }));
    expect(props.onRequestDeleteMany).not.toHaveBeenCalled();
    expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Select: One-off DNS lookup" })).toHaveAttribute("aria-pressed", "true");
    expect(screen.getByRole("button", { name: "Select: Old notes" })).toHaveAttribute("aria-pressed", "false");
  });

  it("protects running/waiting rows from archive, rechecks stale automation bindings, and supports batch archive and group creation", async () => {
    const user = userEvent.setup({ pointerEventsCheck: PointerEventsCheckLevel.Never });

    const protectedProps = missionProps();
    render(<MissionControlView {...protectedProps} intelligence={buildFixture([], { recoveryChatIds: ["alpha-ready"] })} />);
    for (const [title, key] of [["Fix arm64 cache", "websocket:alpha-ready"], ["Deploy ingress controller", "websocket:alpha-run"]]) {
      const row = screen.getByText(title).closest("li")!;
      await user.click(within(row).getByRole("button", { name: `Topic actions for ${title}` }));
      expect(screen.queryByRole("menuitem", { name: "Archive" })).not.toBeInTheDocument();
      await user.click(screen.getByRole("menuitem", { name: "Pin" }));
      expect(protectedProps.onTogglePin).toHaveBeenLastCalledWith(key);
      expect(protectedProps.onSelectSession).not.toHaveBeenCalled();
      await user.click(within(row).getByRole("button", { name: `Select: ${title}` }));
    }
    expect(screen.getByRole("button", { name: "Archive" })).toBeDisabled();
    await user.click(screen.getByRole("button", { name: "Select: One-off DNS lookup" }));
    await user.click(screen.getByRole("button", { name: "Archive" }));
    expect(protectedProps.onArchiveMany).toHaveBeenCalledWith(["websocket:alpha-stale"], true);

    await resetScenario();
    const staleProps = missionProps();
    const base = staleProps.intelligence.byKey.get("websocket:alpha-stale")!.session;
    const quick = { ...base, key: "websocket:quick", chatId: "quick", title: "Two-day quick chat", updatedAt: minsAgo(2 * 1440), createdAt: minsAgo(2 * 1440 + 1) };
    const counts = new Map([[base.key, 1]]);
    const refresh = vi.fn(async () => counts);
    const { rerender } = render(<MissionControlView {...staleProps} intelligence={buildFixture([quick])} refreshAutomationCounts={refresh} />);
    await user.click(screen.getByRole("button", { name: "More actions" }));
    await user.click(screen.getByRole("menuitem", { name: "Select stale 7d" }));
    expect(screen.getByRole("button", { name: "Select: Two-day quick chat" })).toHaveAttribute("aria-pressed", "false");
    await user.click(screen.getByRole("button", { name: "Archive" }));
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(staleProps.onArchiveMany).not.toHaveBeenCalled();
    rerender(<MissionControlView {...staleProps} intelligence={buildFixture([quick], { automationCountsByKey: counts })} />);
    expect(screen.queryByTestId("mission-control-batch-bar")).not.toBeInTheDocument();

    await resetScenario();
    const onArchiveMany = vi.fn();
    render(<MissionControlView {...missionProps()} onArchiveMany={onArchiveMany} />);
    expect(screen.queryByTestId("mission-control-batch-bar")).not.toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Select: One-off DNS lookup" }));
    const archiveBar = screen.getByTestId("mission-control-batch-bar");
    expect(within(archiveBar).getByText("1 selected")).toBeInTheDocument();
    await user.click(within(archiveBar).getByRole("button", { name: "Archive" }));
    expect(onArchiveMany).toHaveBeenCalledWith(["websocket:alpha-stale"], true);

    await resetScenario();
    const onCreateGroup = vi.fn();
    render(<MissionControlView {...missionProps()} onCreateGroup={onCreateGroup} />);
    await user.click(screen.getByRole("button", { name: "Select: Fix arm64 cache" }));
    await user.click(screen.getByRole("button", { name: "Select: One-off DNS lookup" }));
    const groupBar = screen.getByTestId("mission-control-batch-bar");
    await user.click(within(groupBar).getByRole("button", { name: "Create group" }));
    expect(onCreateGroup).toHaveBeenCalledWith([
      "websocket:alpha-ready",
      "websocket:alpha-stale",
    ]);
  });

  it("explains stale selection and keeps the selected topics on Escape before a bulk delete", async () => {
    const user = userEvent.setup({ pointerEventsCheck: PointerEventsCheckLevel.Never });
    const deleteProps = missionProps();
    render(<MissionControlView {...deleteProps} />);
    const staleRule = "Selects unpinned, inactive topics without linked automations that have not been updated for 7 or more days.";
    await user.click(screen.getByRole("button", { name: "More actions" }));
    const staleMenuItem = screen.getByRole("menuitem", { name: "Select stale 7d" });
    expect(staleMenuItem).toHaveAttribute("title", staleRule);
    expect(staleMenuItem).toHaveAccessibleDescription(staleRule);
    await user.click(staleMenuItem);
    const batchBar = screen.getByTestId("mission-control-batch-bar");
    expect(within(batchBar).getByTestId("mission-control-select-stale")).toHaveAccessibleDescription(staleRule);

    await user.click(screen.getByRole("button", { name: "Select: Fix arm64 cache" }));
    await user.click(within(batchBar).getByRole("button", { name: "Delete" }));
    const dialog = await screen.findByRole("alertdialog", { name: "Delete 2 topics?" });
    expect(dialog).toHaveAccessibleDescription("This also deletes their message history.");
    expect(deleteProps.onRequestDeleteMany).not.toHaveBeenCalled();
    await user.keyboard("{Escape}");
    expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument();
    expect(deleteProps.onRequestDeleteMany).not.toHaveBeenCalled();
    expect(within(batchBar).getByText("2 selected")).toBeVisible();

    await user.click(within(batchBar).getByRole("button", { name: "Delete" }));
    await user.click(within(await screen.findByRole("alertdialog")).getByRole("button", { name: "Delete" }));
    expect(deleteProps.onRequestDeleteMany).toHaveBeenCalledTimes(1);
    expect(deleteProps.onRequestDeleteMany).toHaveBeenCalledWith(expect.arrayContaining([
      { key: "websocket:alpha-stale", label: "One-off DNS lookup" },
      { key: "websocket:alpha-ready", label: "Fix arm64 cache" },
    ]));
    expect(screen.queryByTestId("mission-control-batch-bar")).not.toBeInTheDocument();
  });

  it.each(["selection", "archive"])("sends a single delete from %s straight to Undo", async source => {
    const user = userEvent.setup({ pointerEventsCheck: PointerEventsCheckLevel.Never });
    const props = missionProps();
    render(<MissionControlView {...props} />);
    if (source === "archive") {
      await user.click(screen.getByRole("button", { name: "More actions" }));
      await user.click(screen.getByRole("menuitem", { name: "Archived" }));
    } else {
      await user.click(screen.getByRole("button", { name: "Select: Fix arm64 cache" }));
    }
    await user.click(screen.getByRole("button", { name: "Delete" }));
    expect(props.onRequestDeleteMany).toHaveBeenCalledWith([source === "archive"
      ? { key: "websocket:done-chat", label: "Old finished task" }
      : { key: "websocket:alpha-ready", label: "Fix arm64 cache" }]);
    expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument();
    expect(screen.queryByTestId("mission-control-batch-bar")).not.toBeInTheDocument();
  });

  it("enforces top-bar archive protection, temporary-chat keyboard close, update notice dismissal, and duplicate-title switching", async () => {
    await i18n.changeLanguage("fr");
    const user = userEvent.setup({ pointerEventsCheck: PointerEventsCheckLevel.Never });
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
    mounted.rerender(topBar({ activeSession: null, visibleSessionKeys: new Set(), onArchiveSession }));
    await expectProtected();
    const baseSession = buildFixture([], { runningChatIds: [] }).byKey.get(key)!;
    for (const draftKey of ["new:chat", "new:temporary"] as const) {
      mounted.rerender(topBar({
        activeSession: { ...baseSession, session: { ...baseSession.session, key: draftKey } },
        visibleSessionKeys: new Set([draftKey]),
        onArchiveSession,
      }));
      await expectProtected();
    }
    mounted.rerender(view({ runningChatIds: [] }));
    expect(screen.queryByRole("button", archive)).not.toBeInTheDocument();
    await openOverflow();
    const archiveItem = screen.getByRole("menuitem", archive);
    expect(archiveItem).toBeVisible();
    await user.click(archiveItem);
    expect(onArchiveSession).toHaveBeenCalledWith(key, true);

    await resetScenario();
    const onCloseTemporaryChat = vi.fn();
    const onSelectTemp = vi.fn();
    const tempSession = { key: "websocket:temp", channel: "websocket", chatId: "temp", createdAt: null,
      updatedAt: null, preview: "Private draft" };
    const intelligence = buildFixture([{ ...tempSession, kind: "channel", key: "telegram:42", channel: "telegram", chatId: "channel.dGVsZWdyYW06NDI", title: "Telegram group" }]);
    render(topBar({ intelligence, activeSession: null, activeTemporaryTitle: "Other draft", temporarySessions: [tempSession], onCloseTemporaryChat, onSelectSession: onSelectTemp }));
    screen.getByRole("button", { name: "Switch session" }).focus();
    await user.keyboard("{ArrowDown}");
    expect(screen.getByRole("menuitem", { name: "New topic" })).toHaveFocus();
    expect(screen.queryByRole("menuitem", { name: "Telegram group" })).toBeNull();
    expect(screen.getByRole("menuitem", { name: /Fix arm64 cache/ })).toBeInTheDocument();
    await user.keyboard("{ArrowDown}");
    expect(screen.getByRole("menuitem", { name: "Private draft" })).toHaveFocus();
    await user.keyboard("{ArrowDown}");
    expect(screen.getByRole("menuitem", { name: /Deploy ingress controller/ })).toHaveFocus();
    await user.keyboard("{ArrowUp}");
    expect(screen.getByRole("menuitem", { name: "Private draft" })).toHaveFocus();
    await user.keyboard("{ArrowRight}");
    expect(screen.getByRole("button", { name: "Close temporary chat: Private draft" })).toHaveFocus();
    await user.keyboard("{Enter}");
    expect(onCloseTemporaryChat).toHaveBeenCalledWith(tempSession.key);
    expect(onSelectTemp).not.toHaveBeenCalled();

    await resetScenario();
    const onDismiss = vi.fn();
    const onRequestUpdate = vi.fn();
    render(topBar({ availableUpdate: { version: "0.3.6", installationMethod: "container", onDismiss, onRequestUpdate },
      onOpenUpdates: vi.fn() }));
    fireEvent.click(screen.getByRole("button", { name: "Update available v0.3.6" }));
    expect(screen.getByRole("button", { name: "View details" })).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Dismiss update notice" }));
    expect(onDismiss).toHaveBeenCalledOnce();
    expect(onRequestUpdate).not.toHaveBeenCalled();

    await resetScenario();
    const onSelectDuplicate = vi.fn();
    const duplicateIntelligence = buildFixture([], { titleOverrides: { "websocket:alpha-run": "Fix arm64 cache" } });
    render(topBar({ intelligence: duplicateIntelligence, onSelectSession: onSelectDuplicate }));
    const breadcrumb = screen.getByRole("navigation", { name: "Breadcrumb" });
    expect(breadcrumb).toHaveTextContent(/@malo\s*Fix arm64 cache/);
    fireEvent.pointerDown(within(breadcrumb).getByRole("button", { name: "Switch session" }), { button: 0 });
    const menu = within(screen.getByTestId("topbar-session-switcher-popover"));
    const matches = menu.getAllByRole("menuitem", { name: /Fix arm64 cache/ });
    expect(matches).toHaveLength(1);
    fireEvent.click(matches[0]);
    expect(onSelectDuplicate).toHaveBeenCalledWith("websocket:alpha-run");
  });

  it("keeps active topics reachable across split/single-pane chat and respects auto-pin vs explicit pin across views", async () => {
    const user = userEvent.setup({ pointerEventsCheck: PointerEventsCheckLevel.Never });
    vi.stubGlobal("innerWidth", 1440);
    const intelligence = buildFixture();
    const panes = intelligence.attention;
    const active = intelligence.byKey.get("websocket:alpha-ready")!;
    const activeDialogues = panes.map(item => ({
      key: item.session.key,
      title: item.title,
      reason: item.attention === "running" ? "running" as const : "updated" as const,
    }));
    const onSelectSession = vi.fn();
    const splitView = (keys: string[]) => topBar({
      intelligence, activeSession: active, visibleSessionKeys: new Set(keys), onSelectSession, activeDialogues,
    });

    const splitMounted = render(splitView(panes.map(pane => pane.session.key)));
    expect(screen.queryByRole("region", { name: "Active topics" })).toBeNull();
    await user.click(screen.getByTestId("live-pulse-trigger"));
    const splitDialog = screen.getByRole("dialog", { name: "Active topics" });
    expect(within(splitDialog).getAllByRole("listitem")).toHaveLength(2);
    expect(within(splitDialog).getByRole("button", { name: /Fix arm64 cache/ })).toHaveAttribute("aria-current", "page");
    expect(within(splitDialog).getByRole("button", { name: /Fix arm64 cache/ })).toHaveAttribute("data-pane-state", "active");
    expect(within(splitDialog).getByRole("button", { name: /Deploy ingress controller/ })).not.toHaveAttribute("aria-current");
    expect(within(splitDialog).getByRole("button", { name: /Deploy ingress controller/ })).toHaveAttribute("data-pane-state", "visible");
    await user.keyboard("{Escape}");
    splitMounted.rerender(splitView([active.session.key]));
    expect(within(screen.getByRole("region", { name: "Active topics" })).getAllByRole("listitem")).toHaveLength(2);
    await user.click(within(screen.getByRole("region", { name: "Active topics" })).getByRole("button", { name: /Deploy ingress controller/ }));
    expect(onSelectSession).toHaveBeenCalledWith("websocket:alpha-run");

    await resetScenario();
    vi.stubGlobal("innerWidth", 1440);
    const pinMounted = render(topBar({
      intelligence, view: "chat", activeSession: active, visibleSessionKeys: new Set([active.session.key]), activeDialogues,
    }));
    expect(screen.getByRole("region", { name: "Active topics" })).toBeVisible();
    for (const view of ["overview", "settings", "apps", "automations", "remote"] as const) {
      pinMounted.rerender(topBar({ intelligence, view, activeSession: active, visibleSessionKeys: new Set([active.session.key]), activeDialogues }));
      expect(screen.queryByRole("region", { name: "Active topics" })).toBeNull();
      expect(screen.getByTestId("live-pulse-trigger")).toBeVisible();
    }
    await user.click(screen.getByTestId("live-pulse-trigger"));
    await user.click(screen.getByRole("button", { name: "Pin panel" }));
    for (const view of ["overview", "settings", "apps", "automations", "remote", "chat"] as const) {
      pinMounted.rerender(topBar({ intelligence, view, activeSession: active, visibleSessionKeys: new Set([active.session.key]), activeDialogues }));
      expect(screen.getByRole("region", { name: "Active topics" })).toBeVisible();
    }
  });

  it("keeps the active conversation title visible when the Active topics panel is pinned and starts new topics in the chosen workspace", async () => {
    const user = userEvent.setup({ pointerEventsCheck: PointerEventsCheckLevel.Never });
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

      const breadcrumb = screen.getByRole("navigation", { name: "Breadcrumb" });
      const titleButton = () => within(breadcrumb).getByRole("button", { name: `Rename: ${activeSession.title}` });
      expect(breadcrumb).not.toHaveClass("session-crumb-region");
      expect(breadcrumb).not.toHaveAttribute("data-menu-open");
      expect(titleButton()).toBeVisible();
      expect(titleButton().closest(".session-crumb-detail")).toBeVisible();

      mounted.rerender(topBar({
        intelligence,
        activeSession,
        activeDialogues,
        onNewChat,
        onNewChatInProject,
      }));
      expect(screen.getByRole("region", { name: "Active topics" })).toBeVisible();
      expect(breadcrumb).not.toHaveClass("session-crumb-region");
      expect(breadcrumb).not.toHaveAttribute("data-menu-open");
      expect(titleButton()).toBeVisible();
      expect(titleButton().closest(".session-crumb-detail")).toBeVisible();

      await user.click(within(breadcrumb).getByRole("button", { name: "Switch session" }));
      const switcherMenu = within(screen.getByTestId("topbar-session-switcher-popover"));
      await user.click(switcherMenu.getByRole("menuitem", { name: "New topic" }));
      expect(onNewChatInProject).toHaveBeenLastCalledWith("/code/infra", "infra");

      await user.click(within(breadcrumb).getByRole("button", { name: "Switch project" }));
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

      await user.click(screen.getByRole("button", { name: "Unpin panel" }));
      expect(screen.queryByRole("region", { name: "Active topics" })).toBeNull();
      expect(breadcrumb).not.toHaveClass("session-crumb-region");
      expect(titleButton()).toBeVisible();

      await user.click(screen.getByTestId("live-pulse-trigger"));
      await user.click(screen.getByRole("button", { name: "Pin panel" }));
      expect(screen.getByRole("region", { name: "Active topics" })).toBeVisible();
      expect(breadcrumb).not.toHaveClass("session-crumb-region");
      expect(titleButton()).toBeVisible();
    } finally {
      localStorage.removeItem("nanobot-webui.active-dialogues-panel");
      vi.unstubAllGlobals();
    }
  });

  it("surfaces stale batch count errors via Toast, exposes touch Select/split actions, handles Escape from batch controls, and commits/restores inline rename", async () => {
    const user = userEvent.setup({ pointerEventsCheck: PointerEventsCheckLevel.Never });
    const paneGroups = {
      "tab:group-1": {
        tabKey: "tab:group-1",
        title: "Split pair",
        visible: true,
        panes: [{ key: "websocket:alpha-run" }, { key: "websocket:alpha-ready" }],
      },
    };
    const intelligence = buildFixture([], { paneGroups });
    const refreshAutomationCounts = vi.fn<() => Promise<ReadonlyMap<string, number> | null>>()
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(new Map([["websocket:alpha-stale", 0]]));
    const onArchiveMany = vi.fn();
    const onAttachPanesToTab = vi.fn();
    const onDetachPaneFromTab = vi.fn();
    const onRequestRename = vi.fn(async () => {});
    const baseProps = missionProps();
    const renderView = (nextIntelligence: typeof intelligence) => (
      <ToastProvider>
        <MissionControlView
          {...baseProps}
          intelligence={nextIntelligence}
          refreshAutomationCounts={refreshAutomationCounts}
          onArchiveMany={onArchiveMany}
          onAttachPanesToTab={onAttachPanesToTab}
          onDetachPaneFromTab={onDetachPaneFromTab}
          onRequestRename={onRequestRename}
        />
      </ToastProvider>
    );

    const { rerender } = render(renderView(intelligence));

    await user.click(screen.getByTestId("mission-control-more-menu"));
    await user.click(screen.getByRole("menuitem", { name: "Select stale 7d" }));
    const bar = within(screen.getByTestId("mission-control-batch-bar"));
    await user.click(bar.getByRole("button", { name: "Archive" }));
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("Could not check linked automations.");
    expect(onArchiveMany).not.toHaveBeenCalled();

    rerender(renderView(buildFixture([], { automationCountsByKey: null, paneGroups })));
    expect(screen.queryByTestId("mission-control-batch-bar")).toBeNull();
    await user.click(screen.getByRole("button", { name: "Retry" }));
    await waitFor(() => expect(onArchiveMany).toHaveBeenCalledWith(["websocket:alpha-stale"], true));
    expect(refreshAutomationCounts).toHaveBeenCalledTimes(2);

    rerender(renderView(intelligence));

    await user.click(screen.getByRole("button", { name: "Select: One-off DNS lookup" }));
    const selectionBar = within(screen.getByTestId("mission-control-batch-bar"));
    const clearBtn = selectionBar.getByRole("button", { name: "Clear selection" });
    clearBtn.focus();
    await user.keyboard("{Escape}");
    expect(screen.queryByTestId("mission-control-batch-bar")).toBeNull();

    fireEvent.pointerDown(screen.getByRole("button", { name: "Topic actions for Fix arm64 cache" }), { button: 0 });
    expect(await screen.findByRole("menuitem", { name: "Remove from group" })).toBeVisible();
    await user.click(screen.getByRole("menuitem", { name: "Select" }));
    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
    expect(screen.getByTestId("mission-control-batch-bar")).toBeVisible();
    await user.keyboard("{Escape}");
    expect(screen.queryByTestId("mission-control-batch-bar")).toBeNull();

    const row = screen.getByRole("button", { name: /^One-off DNS lookup/ });
    row.focus();
    await user.keyboard("{F2}");
    const renameInput = screen.getByRole("textbox", { name: "Topic name" });
    expect(renameInput).toHaveFocus();
    await user.keyboard("{Escape}");
    expect(screen.queryByRole("textbox", { name: "Topic name" })).toBeNull();
    expect(screen.getByRole("button", { name: /^One-off DNS lookup/ })).toHaveFocus();

    await user.keyboard("{F2}");
    const secondInput = screen.getByRole("textbox", { name: "Topic name" });
    fireEvent.pointerDown(document.body);
    expect(secondInput).not.toBeInTheDocument();
  });

  it("omits redundant project heading when filtered to a single project and exposes project rename in the tab overflow menu", async () => {
    const user = userEvent.setup({ pointerEventsCheck: PointerEventsCheckLevel.Never });
    const props = missionProps();
    const infraScope = { projectId: "project:/code/infra" };
    const { rerender } = render(<MissionControlView {...props} scope="all" />);

    expect(screen.getByRole("heading", { level: 2, name: "infra" })).toBeVisible();

    rerender(<MissionControlView {...props} scope={infraScope} />);
    expect(screen.queryByRole("heading", { level: 2, name: "infra" })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: /^Fix arm64 cache/ })).toBeVisible();

    await user.click(screen.getByTestId("mission-control-more-menu"));
    await user.click(screen.getByTestId("mission-control-rename-project-menu"));
    expect(props.onRequestRenameProject).toHaveBeenCalledWith(
      props.intelligence.projects.find((p) => p.project.id === infraScope.projectId)!.project.key,
      "infra",
    );
  });

  it("renders Hero-matched Liquid Glass and protects external textarea input", async () => {
    const user = userEvent.setup({ pointerEventsCheck: PointerEventsCheckLevel.Never });
    const props = missionProps();
    render(
      <>
        <textarea aria-label="Hero prompt" />
        <MissionControlView {...props} />
      </>,
    );

    const view = screen.getByTestId("mission-control-view");
    const glassPanel = screen.getByTestId("mission-control-glass-panel");
    const header = view.querySelector("header")!;

    expect(view).not.toHaveClass("bg-background");
    expect(glassPanel).toHaveClass("thread-composer-surface", "liquid-glass-surface", "rounded-prominent");
    expect(header).not.toHaveClass("sticky");
    expect(header).toHaveClass("shrink-0");

    const textarea = screen.getByRole("textbox", { name: "Hero prompt" });
    await user.click(textarea);
    await user.type(textarea, "jke");
    await user.keyboard("{Escape}");
    expect(textarea).toHaveFocus();
    expect(textarea).toHaveValue("jke");
    expect(props.onArchiveMany).not.toHaveBeenCalled();
  });

  it("keeps QuickAction row buttons keyboard-reachable and implements roving tabIndex in ProjectRail", async () => {
    const user = userEvent.setup({ pointerEventsCheck: PointerEventsCheckLevel.Never });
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
    ]);
    const onScopeChange = vi.fn();
    const props = { ...missionProps(), intelligence, onScopeChange, onCreateTab: vi.fn() };
    const { rerender } = render(<MissionControlView {...props} />);

    const allTab = screen.getByRole("tab", { name: "All" });
    const infraTab = screen.getByRole("tab", { name: "infra" });
    const webTab = screen.getByRole("tab", { name: "web" });
    expect(allTab).toHaveAttribute("tabindex", "0");
    expect(infraTab).toHaveAttribute("tabindex", "-1");
    expect(webTab).toHaveAttribute("tabindex", "-1");

    allTab.focus();
    await user.keyboard("{ArrowRight}");
    expect(infraTab).toHaveFocus();
    expect(onScopeChange).toHaveBeenLastCalledWith({ projectId: "project:/code/infra" });

    rerender(<MissionControlView {...props} scope={{ projectId: "project:/code/infra" }} />);
    expect(screen.getByRole("tab", { name: "All" })).toHaveAttribute("tabindex", "-1");
    expect(screen.getByRole("tab", { name: "infra" })).toHaveAttribute("tabindex", "0");
    expect(screen.getByRole("tab", { name: "web" })).toHaveAttribute("tabindex", "-1");

    await user.keyboard("{End}");
    expect(screen.getByRole("tab", { name: "web" })).toHaveFocus();
    expect(onScopeChange).toHaveBeenLastCalledWith({ projectId: "project:/code/web" });

    await user.keyboard("{Home}");
    expect(screen.getByRole("tab", { name: "All" })).toHaveFocus();
    expect(onScopeChange).toHaveBeenLastCalledWith("all");

    rerender(<MissionControlView {...props} scope="all" />);
    const readyRow = screen.getByRole("button", { name: /^Fix arm64 cache/ });
    readyRow.focus();
    await user.tab();
    const archiveQuickAction = screen.getByRole("button", { name: "Archive: Fix arm64 cache" });
    expect(archiveQuickAction).not.toHaveAttribute("tabindex", "-1");
    expect(archiveQuickAction).toHaveFocus();
    await user.tab();
    const pinQuickAction = within(readyRow.closest("li")!).getByRole("button", { name: "Pin" });
    expect(pinQuickAction).not.toHaveAttribute("tabindex", "-1");
    expect(pinQuickAction).toHaveFocus();
    await user.tab();
    const groupQuickAction = screen.getByRole("button", { name: "Group: Fix arm64 cache" });
    expect(groupQuickAction).not.toHaveAttribute("tabindex", "-1");
    expect(groupQuickAction).toHaveFocus();
  });

  it("shows the global menu active dot only for views represented in the More menu, not remote connections", async () => {
    const user = userEvent.setup();

    {
      render(topBar({ view: "remote", onBackToChat: vi.fn() }));
      expect(screen.getByRole("button", { name: "Back to chat" })).toBeVisible();
      const globalMenu = screen.getByTestId("topbar-global-menu");
      expect(globalMenu.querySelector("span")).toBeNull();
      expect(globalMenu.className).toMatch(/(^|\s)text-muted-foreground(\s|$)/);
      expect(globalMenu.className).not.toMatch(/(^|\s)text-foreground(\s|$)/);
      await user.click(globalMenu);
      expect(screen.getAllByRole("menuitem").some(item => item.getAttribute("aria-current") === "page")).toBe(false);
      cleanup();
    }

    for (const [view, activeSettingsSection] of [
      ["settings", undefined],
      ["apps", undefined],
      ["apps", "skills"],
      ["apps", "channels"],
      ["automations", undefined],
    ] as const) {
      render(topBar({ view, activeSettingsSection }));
      const globalMenu = screen.getByTestId("topbar-global-menu");
      expect(globalMenu.querySelector("span"), `view=${view}`).not.toBeNull();
      expect(globalMenu.className, `view=${view}`).toMatch(/(^|\s)text-foreground(\s|$)/);
      cleanup();
    }

    for (const view of ["chat", "overview"] as const) {
      render(topBar({ view }));
      const globalMenu = screen.getByTestId("topbar-global-menu");
      expect(globalMenu.querySelector("span"), `view=${view}`).toBeNull();
      expect(globalMenu.className, `view=${view}`).toMatch(/(^|\s)text-muted-foreground(\s|$)/);
      cleanup();
    }
  });

  it("mirrors WorkspaceTopBar directional icons and computes RTL alignOffset for capsule-aligned breadcrumb menus", async () => {
    const user = userEvent.setup({ pointerEventsCheck: PointerEventsCheckLevel.Never });
    const previousDir = document.documentElement.dir;
    try {
      expect(breadcrumbMenuAlignOffset({ left: 20, right: 280 }, { left: 250, right: 270 }, false)).toBe(-230);
      expect(breadcrumbMenuAlignOffset({ left: 800, right: 1060 }, { left: 810, right: 830 }, true)).toBe(-230);

      document.documentElement.dir = "rtl";
      const childSession: ChatSummary = {
        key: "websocket:child-1",
        channel: "websocket",
        chatId: "child-1",
        createdAt: minsAgo(10),
        updatedAt: minsAgo(2),
        title: "Subagent task",
        preview: "",
        parentSessionKey: "websocket:alpha-ready",
        workspaceScope: { project_path: "/code/infra", project_name: "infra", access_mode: "restricted" },
        projectLocked: true,
      };
      const intelligence = buildFixture([childSession]);
      const activeSession = intelligence.byKey.get("websocket:child-1")!;
      render(topBar({ intelligence, activeSession, visibleSessionKeys: new Set([activeSession.session.key]) }));

      const projectTrigger = screen.getByRole("button", { name: "Switch project" });
      const switcherTrigger = screen.getByTestId("topbar-session-switcher");
      expect(projectTrigger.querySelector("svg")).toHaveClass("rtl:rotate-180");
      expect(switcherTrigger.querySelector("svg")).toHaveClass("rtl:rotate-180");

      const parentButton = screen.getByTestId("topbar-subagent-parent");
      expect(parentButton.querySelector("svg")).toHaveClass("rtl:-scale-x-100");

      await user.click(switcherTrigger);
      expect(switcherTrigger.querySelector("svg")).toHaveClass("rotate-90");
      expect(switcherTrigger.querySelector("svg")).not.toHaveClass("rtl:rotate-180");
      expect(screen.getByTestId("topbar-session-switcher-popover")).toBeInTheDocument();
      await user.keyboard("{Escape}");
      cleanup();

      render(topBar({ intelligence, activeSession, mobile: true, visibleSessionKeys: new Set([activeSession.session.key]) }));
      const mobileBreadcrumb = screen.getByRole("navigation", { name: "Breadcrumb" });
      const mobileChevron = mobileBreadcrumb.querySelector("svg");
      expect(mobileChevron).toHaveClass("rtl:rotate-180");

      await user.click(screen.getByTestId("topbar-global-menu"));
      const languageRow = screen.getByRole("menuitem", { name: /Language/i });
      expect(languageRow.querySelectorAll("svg").item(1)).toHaveClass("rtl:rotate-180");
      await user.click(languageRow);
      const backRow = screen.getByRole("menuitem", { name: "Back" });
      expect(backRow.querySelector("svg")).toHaveClass("rtl:rotate-180");
      cleanup();

      render(topBar({ view: "settings" }));
      const dot = screen.getByTestId("topbar-global-menu").querySelector("span");
      expect(dot).toHaveClass("end-1.5");
      expect(dot).not.toHaveClass("right-1.5");
    } finally {
      document.documentElement.dir = previousDir;
    }
  });
});
