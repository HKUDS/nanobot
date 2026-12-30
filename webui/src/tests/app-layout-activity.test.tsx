import { scenario, connectSpy, attachSpy, statusHandlers, activeDialogueHandlers, sidebarStateUpdateHandlers, updateActiveDialogueSpy, setRunning, sessionUpdateHandlers, openTopBarGlobalMenu, clickTopBarMenuItem, queryDrawerButton, getDrawerButton, findDrawerButton, resetAppScenario, archiveSessionsSpy, deleteChatSpy, setSidebarStateSpy, requestMutationSpy, sessionsChangedHandlers, getTopBar, mockFetchRoutes, archiveComposer, topicKey, archiveTopics, openArchiveTarget } from "./app-layout-fixture";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import App from "@/App";
import { openOverview } from "./open-overview";
import userEvent, { PointerEventsCheckLevel } from "@testing-library/user-event";
import i18n from "@/i18n";
import { TOAST_ACTION_MS } from "@/components/ui/toast";
import type { SidebarStatePayload } from "@/lib/types";

describe("App layout", () => {
  it("tracks session activity indicators, Active topics panel pinning, lifecycle replay, and hash restore", async () => {
    {
      scenario.mockSessions = [
        {
          key: "websocket:chat-a",
          channel: "websocket",
          chatId: "chat-a",
          createdAt: "2026-04-16T10:00:00Z",
          updatedAt: "2026-04-16T10:00:00Z",
          preview: "Working chat",
        },
        {
          key: "websocket:chat-b",
          channel: "websocket",
          chatId: "chat-b",
          createdAt: "2026-04-16T11:00:00Z",
          updatedAt: "2026-04-16T11:00:00Z",
          preview: "Quiet chat",
        },
      ];

      render(<App />);

      await waitFor(() => expect(connectSpy).toHaveBeenCalled());
      const drawer = await openOverview();
      await findDrawerButton(drawer, "Working chat");

      act(() => setRunning(true));
      expect(within(drawer).getByRole("img", { name: "Agent running" })).toBeInTheDocument();

      act(() => setRunning(false));
      expect(within(drawer).queryByRole("img", { name: "Agent running" }))
        .not.toBeInTheDocument();
      expect(within(drawer).getByRole("img", { name: "New activity" })).toBeInTheDocument();

      await act(async () => {
        fireEvent.click(getDrawerButton(drawer, "Working chat"));
      });
      expect(within(await openOverview()).queryByRole("img", { name: "New activity" }))
        .not.toBeInTheDocument();
    }

    await resetAppScenario();
    {
      scenario.mockSessions = [
        {
          key: "websocket:chat-a",
          channel: "websocket",
          chatId: "chat-a",
          createdAt: "2026-04-16T10:00:00Z",
          updatedAt: "2026-04-16T10:00:00Z",
          preview: "Active work",
        },
        {
          key: "websocket:chat-b",
          channel: "websocket",
          chatId: "chat-b",
          createdAt: "2026-04-16T11:00:00Z",
          updatedAt: "2026-04-16T11:00:00Z",
          preview: "Other chat",
        },
      ];

      render(<App />);

      await waitFor(() => expect(connectSpy).toHaveBeenCalled());
      const drawer = await openOverview();
      await findDrawerButton(drawer, "Active work");

      await act(async () => {
        fireEvent.click(getDrawerButton(drawer, "Active work"));
      });
      await waitFor(() => expect(document.title).toContain("Active work"));

      const open = await openOverview();
      act(() => setRunning(true));
      expect(within(open).getByRole("img", { name: "Agent running" })).toBeInTheDocument();

      act(() => setRunning(false));
      expect(within(open).queryByRole("img", { name: "Agent running" }))
        .not.toBeInTheDocument();
      expect(within(open).getByRole("img", { name: "New activity" })).toBeInTheDocument();

      await act(async () => {
        fireEvent.click(getDrawerButton(open, "Active work"));
      });
      expect(within(await openOverview()).queryByRole("img", { name: "New activity" }))
        .not.toBeInTheDocument();
    }

    await resetAppScenario();
    {
      scenario.mockSessions = [
        {
          key: "websocket:chat-a",
          channel: "websocket",
          chatId: "chat-a",
          createdAt: "2026-04-16T10:00:00Z",
          updatedAt: "2026-04-16T10:00:00Z",
          preview: "Open chat",
        },
        {
          key: "websocket:chat-b",
          channel: "websocket",
          chatId: "chat-b",
          createdAt: "2026-04-16T11:00:00Z",
          updatedAt: "2026-04-16T11:00:00Z",
          preview: "Scheduled update target",
        },
      ];

      render(<App />);

      await waitFor(() => expect(connectSpy).toHaveBeenCalled());
      const drawer = await openOverview();
      await act(async () => {
        fireEvent.click(await findDrawerButton(drawer, "Open chat"));
      });

      act(() => { statusHandlers.forEach(handler => handler("open")); });
      act(() => { sessionUpdateHandlers.forEach(handler => handler("chat-b", "thread")); });
      act(() => { sessionUpdateHandlers.forEach(handler => handler("chat-b", "thread")); });

      const reopened = await openOverview();
      expect(within(reopened).getByRole("img", { name: "New activity" })).toBeInTheDocument();

      await act(async () => {
        fireEvent.click(getDrawerButton(reopened, "Scheduled update target"));
      });

      const afterReading = await openOverview();
      expect(within(afterReading).queryByRole("img", { name: "New activity" })).not.toBeInTheDocument();
      await act(async () => { fireEvent.click(getDrawerButton(afterReading, "Open chat")); });
      expect(updateActiveDialogueSpy.mock.calls).toEqual([
        ["websocket:chat-a", { viewed: true, unread: false }],
        ["websocket:chat-b", { unread: true }],
        ["websocket:chat-b", { viewed: true, unread: false }],
        ["websocket:chat-a", { viewed: true, unread: false }],
      ]);
      act(() => activeDialogueHandlers.forEach(handler => handler([{
        key: "websocket:chat-b", sequence: 2, viewed_until_ms: Date.now() + 60_000, active_until_ms: 0,
        running: false, queued: false, recovery: false, unread: false, pinned: false,
      }])));
      expect(screen.queryByRole("region", { name: "Active topics" })).not.toBeInTheDocument();
      fireEvent.click(screen.getByTestId("live-pulse-trigger"));
      const activePanel = screen.getByRole("dialog", { name: "Active topics" });
      const activeRow = within(activePanel).getByRole("button", { name: /Scheduled update target/ });
      expect(activeRow).toBeVisible();
      expect(within(activeRow).queryByRole("img")).toBeNull();
      fireEvent.click(within(activePanel).getByTestId("active-dialogue-pin-websocket:chat-b"));
      expect(within(activePanel).getByTestId("active-dialogue-pin-websocket:chat-b")).toHaveAttribute("aria-pressed", "true");
      expect(setSidebarStateSpy).toHaveBeenLastCalledWith(expect.objectContaining({ pinned_keys: [topicKey("b")] }));
      fireEvent.click(within(activePanel).getByTestId("active-dialogue-archive-websocket:chat-b"));
      await waitFor(() => expect(archiveSessionsSpy).toHaveBeenCalledWith(["websocket:chat-b"], true));
    }

    await resetAppScenario();
    {
      vi.stubGlobal("innerWidth", 1440);
      scenario.mockSessions = [
        {
          key: "websocket:chat-a",
          channel: "websocket",
          chatId: "chat-a",
          createdAt: "2026-04-16T10:00:00Z",
          updatedAt: "2026-04-16T10:00:00Z",
          preview: "Open chat",
        },
        {
          key: "websocket:chat-b",
          channel: "websocket",
          chatId: "chat-b",
          createdAt: "2026-04-16T11:00:00Z",
          updatedAt: "2026-04-16T11:00:00Z",
          preview: "Background chat",
        },
      ];
      try {
        render(<App />);
        await waitFor(() => expect(connectSpy).toHaveBeenCalled());
        const drawer = await openOverview();
        await act(async () => {
          fireEvent.click(await findDrawerButton(drawer, "Open chat"));
        });
        act(() => activeDialogueHandlers.forEach(handler => handler([{
          key: "websocket:chat-b", sequence: 1, viewed_until_ms: Date.now() + 60_000, active_until_ms: 0,
          running: true, queued: false, recovery: false, unread: false, pinned: false,
        }])));
        expect(screen.getByRole("region", { name: "Active topics" })).toBeVisible();

        await openOverview();
        expect(screen.queryByRole("region", { name: "Active topics" })).not.toBeInTheDocument();
        expect(screen.getByTestId("live-pulse-trigger")).toBeVisible();

        await clickTopBarMenuItem(/^Settings/);
        expect(screen.queryByRole("region", { name: "Active topics" })).not.toBeInTheDocument();
        expect(screen.getByTestId("live-pulse-trigger")).toBeVisible();

        fireEvent.click(screen.getByTestId("live-pulse-trigger"));
        fireEvent.click(screen.getByRole("button", { name: "Dock panel" }));
        expect(screen.getByRole("region", { name: "Active topics" })).toBeVisible();

        await openOverview();
        expect(screen.getByRole("region", { name: "Active topics" })).toBeVisible();
        fireEvent.click(within(screen.getByRole("region", { name: "Active topics" })).getByRole("button", { name: /Background chat/ }));
        await waitFor(() => expect(screen.queryByTestId("mission-control-view")).not.toBeInTheDocument());
        expect(screen.getByRole("region", { name: "Active topics" })).toBeVisible();
      } finally {
        localStorage.removeItem("nanobot-webui.active-dialogues-panel");
        vi.unstubAllGlobals();
      }
    }

    await resetAppScenario();
    {
      scenario.mockSessions = [
        {
          key: "websocket:chat-a",
          channel: "websocket",
          chatId: "chat-a",
          createdAt: "2026-04-16T10:00:00Z",
          updatedAt: "2026-04-16T10:00:00Z",
          preview: "Running after reload",
          runStartedAt: 12_345,
        },
        {
          key: "websocket:chat-b",
          channel: "websocket",
          chatId: "chat-b",
          createdAt: "2026-04-16T11:00:00Z",
          updatedAt: "2026-04-16T11:00:00Z",
          preview: "Completed after reload",
        },
      ];
      localStorage.setItem(
        "nanobot-webui.sidebar.session-updates.v1",
        JSON.stringify(["chat-b"]),
      );

      const { rerender } = render(<App />);

      await waitFor(() => expect(connectSpy).toHaveBeenCalled());
      const drawer = await openOverview();
      await waitFor(() => expect(attachSpy).toHaveBeenCalledWith("chat-a"));
      expect(within(drawer).queryByRole("img", { name: "Agent running" })).not.toBeInTheDocument();
      act(() => setRunning(true));
      expect(within(drawer).getByRole("img", { name: "Agent running" })).toBeInTheDocument();
      expect(within(drawer).getByRole("img", { name: "New activity" })).toBeInTheDocument();
      act(() => setRunning(false));
      scenario.mockSessions = scenario.mockSessions.map((session) => ({ ...session }));
      rerender(<App />);
      expect(within(drawer).queryByRole("img", { name: "Agent running" })).not.toBeInTheDocument();
    }

    for (const archived of [false, true]) {
      await resetAppScenario();
      if (archived) scenario.mockArchivedKeys = ["websocket:chat-a"];
      scenario.mockSessions = [
        {
          key: "websocket:chat-a",
          channel: "websocket",
          chatId: "chat-a",
          createdAt: "2026-04-16T10:00:00Z",
          updatedAt: "2026-04-16T10:00:00Z",
          preview: "Active after reload",
        },
        {
          key: "websocket:chat-b",
          channel: "websocket",
          chatId: "chat-b",
          createdAt: "2026-04-16T11:00:00Z",
          updatedAt: "2026-04-16T11:00:00Z",
          preview: "Other chat",
        },
      ];
      window.history.replaceState(
        null,
        "",
        `/#/chat/${encodeURIComponent("websocket:chat-a")}`,
      );

      render(<App />);

      await waitFor(() => expect(connectSpy).toHaveBeenCalled());
      await waitFor(() => expect(document.title).toBe("Active after reload"));
      expect(window.location.hash).toBe(
        `#/chat/${encodeURIComponent("websocket:chat-a")}`,
      );
      const drawer = await openOverview();
      expect(Boolean(queryDrawerButton(drawer, "Active after reload"))).toBe(!archived);
    }
  }, 30_000);

  it("uses the feed for pins until sidebar preferences are available", async () => {
    vi.useFakeTimers();
    scenario.mockSessions = archiveTopics(["a", "b"]);
    const key = topicKey("b");
    mockFetchRoutes({ "/api/webui/sidebar-state": () => { throw new Error("unavailable"); } });
    render(<App />);
    await act(async () => {});
    act(() => statusHandlers.forEach(handler => handler("open")));
    const snapshot = (pinned: boolean) => act(() => activeDialogueHandlers.forEach(handler => handler([{
      key, sequence: 1, viewed_until_ms: Date.now() + 60_000, active_until_ms: 0,
      running: false, queued: false, recovery: false, unread: false, pinned,
    }])));
    snapshot(false);
    fireEvent.click(screen.getByTestId("live-pulse-trigger"));
    const pin = () => screen.getByTestId(`active-dialogue-pin-${key}`);
    fireEvent.click(pin());
    expect(updateActiveDialogueSpy.mock.calls).toEqual([[key, { pinned: true }]]);
    snapshot(true);
    expect(pin()).toHaveAttribute("aria-pressed", "true");
    act(() => statusHandlers.forEach(handler => handler("closed")));
    expect(screen.queryByTestId(`active-dialogue-pin-${key}`)).not.toBeInTheDocument();
    act(() => statusHandlers.forEach(handler => handler("open")));

    await act(async () => { await vi.advanceTimersByTimeAsync(6_000); });
    vi.useRealTimers();
    fireEvent.keyDown(pin(), { key: "Escape" });
    const drawer = await openOverview();
    fireEvent.pointerDown(within(drawer).getByRole("button", { name: "Topic actions for Topic b" }), { button: 0 });
    fireEvent.click(await screen.findByRole("menuitem", { name: "Unpin" }));
    expect(updateActiveDialogueSpy.mock.calls).toEqual([[key, { pinned: true }], [key, { pinned: false }]]);
    expect(setSidebarStateSpy).not.toHaveBeenCalled();

    act(() => sidebarStateUpdateHandlers.forEach(handler => handler({ pinned_keys: [topicKey("a")] } as SidebarStatePayload)));
    fireEvent.click(screen.getByTestId("live-pulse-trigger"));
    expect(pin()).toHaveAttribute("aria-pressed", "false");
    await act(async () => { fireEvent.click(pin()); });
    expect(setSidebarStateSpy).toHaveBeenCalledWith(expect.objectContaining({ pinned_keys: [topicKey("a"), key] }));
    expect(updateActiveDialogueSpy).toHaveBeenCalledTimes(2);
  });

  it("unifies topic pin state across Overview and Active topics and distinguishes the panel dock control", async () => {
    vi.stubGlobal("innerWidth", 1440);
    scenario.mockSessions = [
      {
        key: "websocket:chat-a",
        channel: "websocket",
        chatId: "chat-a",
        createdAt: "2026-04-16T10:00:00Z",
        updatedAt: "2026-04-16T10:00:00Z",
        preview: "Open chat",
      },
      {
        key: "websocket:chat-b",
        channel: "websocket",
        chatId: "chat-b",
        createdAt: "2026-04-16T11:00:00Z",
        updatedAt: "2026-04-16T11:00:00Z",
        preview: "Pinned target",
      },
    ];
    try {
      render(<App />);
      await waitFor(() => expect(connectSpy).toHaveBeenCalled());
      act(() => { statusHandlers.forEach(handler => handler("open")); });
      const drawer = await openOverview();
      await findDrawerButton(drawer, "Pinned target");

      let finishPin!: () => void;
      setSidebarStateSpy.mockImplementationOnce((state: SidebarStatePayload) => new Promise(resolve => {
        finishPin = () => resolve(state);
      }));
      fireEvent.pointerDown(within(drawer).getByRole("button", { name: "Topic actions for Pinned target" }), { button: 0 });
      fireEvent.click(await screen.findByRole("menuitem", { name: "Pin" }));
      await waitFor(() => expect(setSidebarStateSpy).toHaveBeenLastCalledWith(
        expect.objectContaining({ pinned_keys: ["websocket:chat-b"] }),
      ));

      fireEvent.click(screen.getByTestId("live-pulse-trigger"));
      const popover = screen.getByRole("dialog", { name: "Active topics" });
      const dockButton = within(popover).getByRole("button", { name: "Dock panel" });
      expect(dockButton.querySelector('svg[data-icon="panel-right"]')).not.toBeNull();
      expect(dockButton.querySelector('svg[data-icon="pin"]')).toBeNull();
      const topicPin = within(popover).getByTestId("active-dialogue-pin-websocket:chat-b");
      expect(topicPin).toHaveAttribute("aria-pressed", "true");
      expect(topicPin.querySelector('svg[data-icon="pin"]')).not.toBeNull();

      fireEvent.click(dockButton);
      const docked = screen.getByRole("region", { name: "Active topics" });
      const undockButton = within(docked).getByRole("button", { name: "Undock panel" });
      expect(undockButton.querySelector('svg[data-icon="panel-right-close"]')).not.toBeNull();
      expect(undockButton.querySelector('svg[data-icon="pin-off"]')).toBeNull();

      fireEvent.click(within(docked).getByTestId("active-dialogue-pin-websocket:chat-b"));
      expect(within(docked).queryByTestId("active-dialogue-pin-websocket:chat-b")).not.toBeInTheDocument();
      expect(setSidebarStateSpy).toHaveBeenCalledTimes(1);
      await act(async () => finishPin());
      await waitFor(() => expect(setSidebarStateSpy).toHaveBeenLastCalledWith(
        expect.objectContaining({ pinned_keys: [] }),
      ));
      expect(within(docked).queryByTestId("active-dialogue-pin-websocket:chat-b")).not.toBeInTheDocument();

      act(() => activeDialogueHandlers.forEach(handler => handler([{
        key: "websocket:chat-b", sequence: 1, viewed_until_ms: Date.now() + 60_000, active_until_ms: 0,
        running: false, queued: false, recovery: false, unread: false, pinned: false,
      }])));
      fireEvent.click(within(docked).getByTestId("active-dialogue-pin-websocket:chat-b"));
      expect(within(docked).getByTestId("active-dialogue-pin-websocket:chat-b")).toHaveAttribute("aria-pressed", "true");
      await waitFor(() => expect(setSidebarStateSpy).toHaveBeenLastCalledWith(
        expect.objectContaining({ pinned_keys: ["websocket:chat-b"] }),
      ));
      fireEvent.pointerDown(within(drawer).getByRole("button", { name: "Topic actions for Pinned target" }), { button: 0 });
      expect(await screen.findByRole("menuitem", { name: "Unpin" })).toBeVisible();
      expect(setSidebarStateSpy).toHaveBeenCalledTimes(3);
      expect(updateActiveDialogueSpy).not.toHaveBeenCalled();
    } finally {
      localStorage.removeItem("nanobot-webui.active-dialogues-panel");
      vi.unstubAllGlobals();
    }
  }, 30_000);
});

describe("App layout", () => {
  async function archiveFixture(ids: string[], pinned: string[], draft?: string) {
    scenario.mockSessions = archiveTopics(ids, draft);
    mockFetchRoutes({ "/api/webui/sidebar-state": { pinned_keys: pinned.map(topicKey) } });
    render(<App />);
    await screen.findByTestId("workspace-top-bar");
    act(() => statusHandlers.forEach(handler => handler("open")));
    const drawer = await openOverview();
    const menu = async (id: string, name: string) => {
      fireEvent.pointerDown(await within(drawer).findByLabelText(`Topic actions for Topic ${id}`), { button: 0 });
      const item = await screen.findByRole("menuitem", { name });
      await act(async () => { fireEvent.click(item); });
    };
    return { drawer, menu };
  }

  it("only offers commands for the visible topic and archives once through search", async () => {
    const key = topicKey("a");
    await openArchiveTarget(key, {});
    const composer = await screen.findByRole("textbox", { name: "Message Topic a" });
    const archive = { key: "E", ctrlKey: true, shiftKey: true };
    const palette = () => screen.findByRole("combobox", { name: "Commands" });
    const command = () => screen.queryByRole("option", { name: /Archive session/ });
    act(() => setRunning(true));
    fireEvent.keyDown(composer, archive);
    fireEvent.keyDown(composer, { key: "k", ctrlKey: true });
    const search = await screen.findByRole("combobox", { name: "Search" });
    fireEvent.keyDown(search, { key: ">" });
    const input = await palette();
    expect(input).toHaveFocus();
    expect(command()).toBeNull();
    act(() => setRunning(false));
    await waitFor(() => expect(command()).toBeVisible());
    fireEvent.keyDown(input, archive);
    fireEvent.change(input, { target: { value: "archive" } });
    fireEvent.keyDown(input, { key: "Enter", isComposing: true });
    expect(archiveSessionsSpy).not.toHaveBeenCalled();
    fireEvent.keyDown(input, { key: "Enter" });
    await screen.findByRole("button", { name: "Undo" });
    fireEvent.keyDown(window, archive);
    expect(archiveSessionsSpy.mock.calls).toEqual([[[key], true]]);
    expect(window.location.hash).toBe("#/overview");
  });

  it("archives unsent and persisted topics, handles top-bar unarchive, progression, and split restoration", async () => {
    for (const outcome of ["Undo", "expiry"] as const) {
      await resetAppScenario();
      const { drawer } = await archiveFixture(["a"], [], "a");
      const key = `nanobot.composer-draft.v2.${encodeURIComponent("ws://test/")}:${topicKey("a")}`;
      const draft = JSON.stringify({ text: "Unsent", sessionMentions: [], quotedContext: null,
        attachments: [{ path: "/notes.txt", name: "notes.txt", size: 5, mime: "text/plain", kind: "file", url: "" }],
      });
      localStorage.setItem(key, draft);
      fireEvent.click(await findDrawerButton(drawer, "Topic a"));
      await screen.findByRole("button", { name: "notes.txt" }, { timeout: 5000 });
      await archiveComposer(outcome === "expiry");
      expect(queryDrawerButton(await openOverview(), "Topic a")).not.toBeInTheDocument();
      if (outcome === "Undo") {
        fireEvent.click(screen.getByRole("button", { name: "Undo" }));
        const topic = await findDrawerButton(await openOverview(), "Topic a");
        await act(async () => { fireEvent.click(topic); });
        expect(screen.getByRole("textbox", { name: "Message Topic a" })).toHaveValue("Unsent");
        expect(screen.getByRole("button", { name: "notes.txt" })).toBeVisible();
      } else {
        expect(archiveSessionsSpy).toHaveBeenCalledWith([topicKey("a")], true);
        expect(localStorage.getItem(key)).toBeNull();
      }
    }

    await resetAppScenario();
    {
      const key = topicKey("a");
      scenario.mockArchivedKeys = [key];
      await openArchiveTarget(key, {});
      fireEvent.keyDown(window, { key: "E", ctrlKey: true, shiftKey: true });
      expect(archiveSessionsSpy).not.toHaveBeenCalled();
      await clickTopBarMenuItem("Unarchive");
      expect(archiveSessionsSpy).toHaveBeenCalledWith([key], false);
      const menu = await openTopBarGlobalMenu();
      const archive = await within(menu).findByRole("menuitem", { name: "Archive session" });
      expect(archive).toBeVisible();
      expect(archive).toHaveAttribute("aria-keyshortcuts", "Meta+Shift+E Control+Shift+E");
      fireEvent.keyDown(archive, { key: "E", ctrlKey: true, shiftKey: true });
      expect(archiveSessionsSpy).toHaveBeenCalledTimes(1);
      expect(window.location.hash).toBe(`#/chat/${encodeURIComponent(key)}`);
    }

    await resetAppScenario();
    {
      const topics = archiveTopics(["a", "other", "viewed", "b", "c"]);
      topics[1].workspaceScope = { project_path: "/other", project_name: "Other", access_mode: "restricted" };
      await openArchiveTarget(topicKey("a"), {}, topics);
      const rows = ["other", "viewed", "c", "b"].map((id, i) => ({ key: topicKey(id), sequence: i + 1,
        active_until_ms: 0, viewed_until_ms: Date.now() + 60_000, unread: id === "c" || id === "b",
        running: false, recovery: false, queued: false, pinned: false }));
      act(() => activeDialogueHandlers.forEach(handler => handler(rows)));
      for (const expected of [topicKey("c"), topicKey("b"), topicKey("viewed"), topicKey("other"), null]) {
        await clickTopBarMenuItem("Archive session");
        await waitFor(() => expect(window.location.hash).toBe(expected ? `#/chat/${encodeURIComponent(expected)}` : "#/overview"));
      }
    }

    await resetAppScenario();
    {
      await openArchiveTarget(topicKey("a"), { pinned_keys: [topicKey("a"), topicKey("b")] });
      let accept!: () => void;
      archiveSessionsSpy.mockImplementationOnce(() => new Promise(resolve => { accept = () => {
        scenario.mockArchivedKeys = [topicKey("a")];
        resolve({ ok: true });
      }; }));
      await clickTopBarMenuItem("Archive session");

      const undo = await screen.findByRole("button", { name: "Undo" });
      expect(archiveSessionsSpy.mock.calls).toEqual([[[topicKey("a")], true]]);
      expect(setSidebarStateSpy).not.toHaveBeenCalled();
      expect(window.location.hash).toBe(`#/chat/${encodeURIComponent(topicKey("b"))}`);
      expect(screen.getByText("Topic archived")).toBeVisible();
      fireEvent.click(undo);
      expect(archiveSessionsSpy).toHaveBeenCalledTimes(1);
      await waitFor(() => expect(window.location.hash).toBe(`#/chat/${encodeURIComponent(topicKey("a"))}`));
      expect(await within(getTopBar()).findByText("Topic a")).toBeVisible();
      await act(async () => accept());
      await waitFor(() => expect(archiveSessionsSpy.mock.calls).toEqual([[[topicKey("a")], true], [[topicKey("a")], false]]));
      expect(setSidebarStateSpy).toHaveBeenCalledWith(expect.objectContaining({ pinned_keys: [topicKey("b")] }));
      expect(setSidebarStateSpy).toHaveBeenLastCalledWith(expect.objectContaining({
        pinned_keys: [topicKey("a"), topicKey("b")],
      }));
      expect(deleteChatSpy).not.toHaveBeenCalled();
    }

    for (const outcome of ["Undo", "archive rejection", "detach rejection"] as const) {
      await resetAppScenario();
      const sibling = topicKey("a"), target = topicKey("b");
      const group = { explicit: true, title: "Research", paneKeys: [sibling, target],
        layoutPaneKeys: [target, sibling], layout: "columns", splitRatios: [0.4] };
      await openArchiveTarget(target, { workbench: { version: 1, tabs: { research: group } } });
      fireEvent.pointerDown(await screen.findByRole("region", { name: "Topic b" }), { button: 0 });
      const lastGroup = () => setSidebarStateSpy.mock.lastCall?.[0].workbench.tabs.research;
      let acknowledge!: () => void;
      setSidebarStateSpy.mockImplementationOnce((state: SidebarStatePayload) => new Promise((resolve, reject) => {
        acknowledge = () => outcome === "detach rejection" ? reject(new Error("Write failed")) : resolve(state);
      }));
      if (outcome === "archive rejection") archiveSessionsSpy.mockRejectedValueOnce(new Error("Disk full"));
      if (outcome === "Undo") {
        const composer = await screen.findByRole("textbox", { name: "Message Topic b" });
        const chord = { key: "E", metaKey: true, shiftKey: true };
        fireEvent.change(composer, { target: { value: "still editing" } });
        fireEvent.keyDown(composer, chord);
        fireEvent.keyDown(screen.getByTestId("topbar-global-menu"), chord);
        expect(setSidebarStateSpy).not.toHaveBeenCalled();
        expect(window.location.hash).toBe(`#/chat/${encodeURIComponent(target)}`);
        fireEvent.change(composer, { target: { value: "" } });
        fireEvent.keyDown(composer, { ...chord, repeat: true });
        fireEvent.keyDown(composer, { ...chord, isComposing: true });
        fireEvent.keyDown(composer, { ...chord, keyCode: 229 });
        expect(setSidebarStateSpy).not.toHaveBeenCalled();
        expect(window.location.hash).toBe(`#/chat/${encodeURIComponent(target)}`);
        fireEvent.keyDown(composer, chord);
      } else await clickTopBarMenuItem("Archive session");
      await waitFor(() => expect(lastGroup()).toMatchObject({ paneKeys: [sibling], layoutPaneKeys: [sibling] }));
      expect(window.location.hash).toBe(`#/chat/${encodeURIComponent(sibling)}`);
      const undo = screen.getByRole("button", { name: "Undo" });
      if (outcome === "Undo") fireEvent.click(undo);
      expect(archiveSessionsSpy).not.toHaveBeenCalled();
      await act(async () => acknowledge());
      if (outcome === "Undo") {
        await waitFor(() => expect(archiveSessionsSpy.mock.calls).toEqual([[[target], true], [[target], false]]));
      } else {
        await screen.findByText("Could not change archive status.");
        expect(archiveSessionsSpy.mock.calls).toEqual(outcome === "detach rejection" ? [] : [[[target], true]]);
      }
      await waitFor(() => expect(lastGroup()).toEqual(group));
      expect(screen.getByTestId("pane-grid").children).toHaveLength(2);
    }
  }, 30_000);

  it("handles optimistic archive rollback, batch restore, external restore, and multi-undo pin order", async () => {
    for (const inverse of [false, true]) {
      await resetAppScenario();
      const { drawer, menu } = await archiveFixture(["a"], ["a"]);
      let undoButton: HTMLElement | null = null;
      if (inverse) {
        await menu("a", "Archive");
        undoButton = await screen.findByRole("button", { name: "Undo" });
      }
      let reject!: (error: Error) => void;
      archiveSessionsSpy.mockImplementationOnce(() => new Promise((_resolve, fail) => { reject = fail; }));
      if (inverse) fireEvent.click(undoButton!);
      else await menu("a", "Archive");
      await waitFor(() => expect(archiveSessionsSpy).toHaveBeenLastCalledWith([topicKey("a")], !inverse));
      expect(Boolean(queryDrawerButton(drawer, "Topic a"))).toBe(inverse);
      await act(async () => sessionsChangedHandlers.forEach(handler => handler()));
      expect(Boolean(queryDrawerButton(drawer, "Topic a"))).toBe(inverse);
      await act(async () => reject(new Error("Disk full")));
      expect(await screen.findByText("Could not change archive status.")).toBeVisible();
      expect(screen.queryByRole("button", { name: "Undo" })).not.toBeInTheDocument();
      expect(Boolean(queryDrawerButton(drawer, "Topic a"))).toBe(!inverse);
      act(() => statusHandlers.forEach(handler => { handler("reconnecting"); handler("open"); }));
      expect(archiveSessionsSpy).toHaveBeenCalledTimes(inverse ? 2 : 1);
      expect(setSidebarStateSpy).toHaveBeenCalledTimes(inverse ? 1 : 0);
    }

    await resetAppScenario();
    {
      scenario.mockArchivedKeys = [topicKey("a"), topicKey("b")];
      window.history.replaceState(null, "", "/#/overview");
      const user = userEvent.setup({ pointerEventsCheck: PointerEventsCheckLevel.Never });
      const { drawer } = await archiveFixture(["a", "b", "active"], []);
      await findDrawerButton(drawer, "Topic active");
      await user.click(within(drawer).getByTestId("mission-control-more-menu"));
      await user.click(await screen.findByTestId("mission-control-archived-toggle"));
      let reject!: (error: Error) => void;
      archiveSessionsSpy.mockImplementationOnce(() => new Promise((_resolve, fail) => { reject = fail; }));
      fireEvent.click(await within(drawer).findByRole("button", { name: "Restore all" }));
      expect(archiveSessionsSpy).toHaveBeenCalledWith(scenario.mockArchivedKeys, false);
      expect(within(drawer).queryByText("Topic a")).not.toBeInTheDocument();
      expect(within(drawer).queryByText("Topic b")).not.toBeInTheDocument();
      fireEvent.click(screen.getByRole("button", { name: "Undo" }));
      expect(await within(drawer).findByText("Topic a")).toBeVisible();
      expect(within(drawer).getByText("Topic b")).toBeVisible();
      await act(async () => reject(new Error("Offline")));
      expect(await screen.findByText("Could not change archive status.")).toBeVisible();
      expect(within(drawer).getByText("Topic a")).toBeVisible();
      expect(archiveSessionsSpy).toHaveBeenCalledTimes(1);
    }

    await resetAppScenario();
    {
      const { drawer, menu } = await archiveFixture(["a"], ["a"]);
      await menu("a", "Archive");
      const undo = await screen.findByRole("button", { name: "Undo" });
      expect(queryDrawerButton(drawer, "Topic a")).not.toBeInTheDocument();
      scenario.mockArchivedKeys = [];
      act(() => sessionsChangedHandlers.forEach(handler => handler()));
      expect(await findDrawerButton(drawer, "Topic a")).toBeVisible();
      fireEvent.click(undo);
      expect(archiveSessionsSpy).toHaveBeenCalledTimes(1);
      expect(setSidebarStateSpy).toHaveBeenLastCalledWith(expect.objectContaining({ pinned_keys: [] }));
    }

    for (const [first, second] of [["a", "b"], ["b", "a"]] as const) {
      await resetAppScenario();
      const ids = ["a", "b", "c", "d"];
      const { drawer, menu } = await archiveFixture(ids, ids.slice(0, 3));
      for (const id of ["a", "b"]) {
        await menu(id, "Archive");
        await waitFor(() => expect(queryDrawerButton(drawer, `Topic ${id}`)).not.toBeInTheDocument());
      }
      await menu("d", "Pin");
      for (const id of [first, second]) {
        const card = screen.getByText(`Topic ${id}`, { selector: '[role="status"] span' }).closest<HTMLElement>("[data-toast-tone]")!;
        const undo = within(card).getByRole("button", { name: "Undo" });
        if (first === "b") {
          fireEvent.keyDown(document, { key: "F8" });
          expect(undo).toHaveFocus();
          expect(undo).toHaveAccessibleDescription(expect.stringContaining(`Topic ${id}`));
        }
        fireEvent.click(undo);
        await findDrawerButton(drawer, `Topic ${id}`);
      }
      expect(setSidebarStateSpy).toHaveBeenLastCalledWith(expect.objectContaining({ pinned_keys: ids.map(topicKey) }));
    }
  }, 30_000);

  it("handles mixed sent+unsent batch archive, batch automation aggregation, empty project rename reset, and pairing queue/Escape isolation", async () => {
    {
      scenario.mockSessions = [
        {
          key: "websocket:chat-unsent", channel: "websocket", chatId: "chat-unsent",
          title: "Unsent topic", preview: "", createdAt: null, updatedAt: null, projectLocked: false,
        },
        {
          key: "websocket:chat-sent", channel: "websocket", chatId: "chat-sent",
          title: "Sent topic", preview: "Hello", createdAt: null, updatedAt: null, projectLocked: true,
        },
      ];
      render(<App />);
      await screen.findByTestId("workspace-top-bar");
      const drawer = await openOverview();
      fireEvent.click(await within(drawer).findByRole("button", { name: "Select: Unsent topic" }));
      fireEvent.click(within(drawer).getByRole("button", { name: "Select: Sent topic" }));
      const bar = within(screen.getByTestId("mission-control-batch-bar"));
      fireEvent.click(bar.getByRole("button", { name: "Archive" }));
      expect(queryDrawerButton(drawer, "Unsent topic")).not.toBeInTheDocument();
      expect(queryDrawerButton(drawer, "Sent topic")).not.toBeInTheDocument();
      fireEvent.pointerDown(within(drawer).getByTestId("mission-control-more-menu"), { button: 0 });
      fireEvent.click(await screen.findByRole("menuitem", { name: "Archived" }));
      expect(await within(drawer).findByText("Sent topic")).toBeVisible();
      expect(within(drawer).queryByText("Unsent topic")).not.toBeInTheDocument();
      fireEvent.click(screen.getByRole("button", { name: "Undo" }));
      fireEvent.click(within(drawer).getByRole("button", { name: "Back" }));
      expect(getDrawerButton(drawer, "Unsent topic")).toBeVisible();
      expect(getDrawerButton(drawer, "Sent topic")).toBeVisible();
    }

    await resetAppScenario();
    {
      scenario.mockSessions = ["a", "b"].map((id) => ({
        key: `websocket:chat-${id}`, channel: "websocket", chatId: `chat-${id}`,
        title: `Topic ${id}`, preview: "", createdAt: null, updatedAt: null,
      }));
      deleteChatSpy.mockImplementation(async (key: string) => ({
        deleted: false,
        blocked_by_automations: true,
        automations: [{
          id: `job-${key}`, name: `Job for ${key}`, enabled: true,
          schedule: { kind: "every", every_ms: 86_400_000 }, payload: { message: "Ping" }, state: {},
        }],
      }));
      render(<App />);
      await screen.findByTestId("workspace-top-bar");
      const drawer = await openOverview();
      fireEvent.click(await within(drawer).findByRole("button", { name: "Select: Topic a" }));
      fireEvent.click(within(drawer).getByRole("button", { name: "Select: Topic b" }));
      const bar = within(screen.getByTestId("mission-control-batch-bar"));
      vi.useFakeTimers();
      try {
        fireEvent.click(bar.getByRole("button", { name: "Delete" }));
        await act(async () => { await vi.advanceTimersByTimeAsync(TOAST_ACTION_MS); });
        expect(document.querySelectorAll("[data-toast-tone]")).toHaveLength(1);
        expect(screen.getByText("Delete 2 topics and linked automations?")).toBeVisible();
        expect(screen.getByRole("button", { name: "2 automations" })).toBeVisible();
      } finally {
        vi.useRealTimers();
      }
    }

    await resetAppScenario();
    {
      const user = userEvent.setup({ pointerEventsCheck: PointerEventsCheckLevel.Never });
      const persisted: { state?: SidebarStatePayload } = {
        state: { project_name_overrides: { "/code/demo": "Custom Demo" } } as unknown as SidebarStatePayload,
      };
      mockFetchRoutes({ "/api/webui/sidebar-state": () => persisted.state ?? {} });
      setSidebarStateSpy.mockImplementation(async (state: SidebarStatePayload) => {
        persisted.state = state;
        return state;
      });
      scenario.mockSessions = [{
        key: "websocket:chat-demo", channel: "websocket", chatId: "chat-demo",
        title: "Demo topic", preview: "", createdAt: null, updatedAt: null,
        workspaceScope: { project_path: "/code/demo", project_name: "demo", access_mode: "restricted" },
      }];
      render(<App />);
      await waitFor(() => expect(connectSpy).toHaveBeenCalled());
      act(() => statusHandlers.forEach((handler) => handler("open")));
      await screen.findByTestId("workspace-top-bar");
      const drawer = await openOverview();
      const projectSection = within(drawer).getByRole("region", { name: "Custom Demo" });
      const actionsButton = within(projectSection).getByRole("button", { name: "Topic actions for Custom Demo" });
      fireEvent.pointerDown(actionsButton, { button: 0 });
      fireEvent.click(await screen.findByRole("menuitem", { name: "Rename" }));
      const dialog = await screen.findByRole("dialog", { name: "Rename project" });
      const field = within(dialog).getByRole("textbox", { name: "Project name" }) as HTMLInputElement;
      await waitFor(() => expect(field).toHaveFocus());
      expect(field.selectionStart).toBe(0);
      expect(field.selectionEnd).toBe("Custom Demo".length);
      await user.keyboard("{Escape}");
      await waitFor(() => expect(screen.queryByRole("dialog", { name: "Rename project" })).not.toBeInTheDocument());
      await waitFor(() => expect(actionsButton).toHaveFocus());
      fireEvent.pointerDown(actionsButton, { button: 0 });
      fireEvent.click(await screen.findByRole("menuitem", { name: "Rename" }));
      const reopenedDialog = await screen.findByRole("dialog", { name: "Rename project" });
      const reopenedField = within(reopenedDialog).getByRole("textbox", { name: "Project name" });
      fireEvent.change(reopenedField, { target: { value: "" } });
      fireEvent.click(within(reopenedDialog).getByRole("button", { name: "Save" }));
      await waitFor(() => expect(persisted.state?.project_name_overrides["/code/demo"]).toBeUndefined());
    }

    await resetAppScenario();
    {
      await i18n.changeLanguage("zh-CN");
      try {
        mockFetchRoutes({
          "/api/settings/pairing": {
            requests: [
              { code: "ABCD-EFGH", channel: "feishu", sender_id: "alice", delivery_status: "sent", expires_in_seconds: 240 },
              { code: "IJKL-MNOP", channel: "telegram", sender_id: "bob", delivery_status: "sent", expires_in_seconds: 30 },
            ],
          },
        });
        requestMutationSpy.mockRejectedValueOnce(new Error("Approval unavailable"));
        render(<App />);
        const popup = await screen.findByRole("dialog", { name: "账号配对" });
        expect(popup).toHaveTextContent("4:00 后过期");
        expect(within(popup).getByText("1 / 2")).toBeVisible();
        fireEvent.click(within(popup).getByRole("button", { name: "下一条配对请求" }));
        expect(within(popup).getByText("2 / 2")).toBeVisible();
        expect(popup).toHaveTextContent("0:30 后过期");
        fireEvent.click(within(popup).getByRole("button", { name: "上一条配对请求" }));
        expect(within(popup).getByText("1 / 2")).toBeVisible();
        fireEvent.change(within(popup).getByRole("textbox", { name: "配对码" }), { target: { value: "ABCD-EFGH" } });
        expect(await within(popup).findByRole("alert")).toHaveTextContent("Approval unavailable");
        fireEvent.click(within(popup).getByRole("button", { name: "稍后处理" }));
        expect(within(popup).queryByRole("alert")).not.toBeInTheDocument();
        expect(popup).toHaveTextContent("0:30 后过期");
        fireEvent.click(within(popup).getByRole("button", { name: "稍后处理" }));
        expect(screen.queryByRole("dialog", { name: "账号配对" })).not.toBeInTheDocument();
      } finally {
        await i18n.changeLanguage("en");
      }
    }
  }, 30_000);
});
