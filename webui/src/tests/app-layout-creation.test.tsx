import { scenario, connectSpy, archiveSessionsSpy, createChatSpy, requestMutationSpy, discardTemporaryChatSpy, sendMessageSpy, setWorkspaceScopeSpy, errorHandlers, statusHandlers, sessionUpdateHandlers, getTopBar, openTopBarGlobalMenu, getDrawerButton, findDrawerButton, mockFetchRoutes, resetAppScenario, deleteChatSpy, clickDeleteAction, queryDrawerButton, clickTopBarMenuItem, baseSettingsPayload } from "./app-layout-fixture";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent, { PointerEventsCheckLevel } from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { TOAST_ACTION_MS } from "@/components/ui/toast";
import type { WorkspaceScopePayload, SessionAutomationJob } from "@/lib/types";
import App from "@/App";
import { openOverview } from "./open-overview";
import i18n from "@/i18n";

describe("App layout", () => {
  it("manages topic creation, temporary chats, hero toggle, reload guards, and reconnect read-only", async () => {
    {
      await import("@/components/thread/ThreadShell");
      render(<App />);

      await waitFor(() => expect(connectSpy).toHaveBeenCalled());
      const firstMessage = "keep this first turn visible";
      fireEvent.change(await screen.findByRole("textbox", { name: "Message input" }), {
        target: { value: firstMessage },
      });
      fireEvent.click(screen.getByRole("button", { name: "Send message" }));

      await waitFor(() => expect(createChatSpy).toHaveBeenCalledTimes(1));
      await waitFor(() =>
        expect(window.location.hash).toBe(
          `#/chat/${encodeURIComponent("websocket:chat-1")}`,
        ),
      );
      expect(await screen.findByText(firstMessage)).toBeInTheDocument();
    }

    for (const pendingCapture of [false, true]) {
      await resetAppScenario();
      const { unmount } = render(<App />);

      await waitFor(() => expect(connectSpy).toHaveBeenCalled());
      const topBar = getTopBar();
      const firstToggle = await screen.findByRole("button", { name: "Temporary chat" });
      expect(firstToggle).toHaveAttribute("aria-pressed", "false");
      fireEvent.click(firstToggle);
      expect(firstToggle).toHaveAttribute("aria-pressed", "true");
      expect(window.location.hash).toBe("");

      fireEvent.change(screen.getByLabelText("Message input"), {
        target: { value: "first private message" },
      });
      fireEvent.click(screen.getByRole("button", { name: "Send message" }));

      await waitFor(() => expect(window.location.hash).toMatch(/^#\/temporary\/[0-9a-f-]+$/));
      const firstHash = window.location.hash;
      expect(firstHash).toMatch(/^#\/temporary\/[0-9a-f-]+$/);
      expect(screen.queryByRole("button", { name: "Temporary chat" })).not.toBeInTheDocument();
      expect(createChatSpy).not.toHaveBeenCalled();

      fireEvent.click(within(topBar).getByTestId("topbar-new-chat-button"));
      expect(discardTemporaryChatSpy).not.toHaveBeenCalled();
      const secondToggle = screen.getByRole("button", { name: "Temporary chat" });
      expect(secondToggle).toHaveAttribute("aria-pressed", "false");

      fireEvent.click(secondToggle);
      fireEvent.change(screen.getByLabelText("Message input"), {
        target: { value: "second private message" },
      });
      fireEvent.click(screen.getByRole("button", { name: "Send message" }));
      await waitFor(() => expect(window.location.hash).toMatch(/^#\/temporary\/[0-9a-f-]+$/));
      const secondHash = window.location.hash;
      expect(secondHash).toMatch(/^#\/temporary\/[0-9a-f-]+$/);
      expect(secondHash).not.toBe(firstHash);
      expect(screen.queryByRole("button", { name: "Temporary chat" })).not.toBeInTheDocument();
      expect(discardTemporaryChatSpy).not.toHaveBeenCalled();

      const openQuickSwitcher = () => {
        if (!screen.queryByTestId("topbar-session-switcher-popover")) {
          fireEvent.pointerDown(screen.getByTestId("topbar-session-switcher"), { button: 0 });
        }
        return screen.getByTestId("topbar-session-switcher-popover");
      };
      const switcher = openQuickSwitcher();
      expect(within(switcher).getByRole("menuitem", {
        name: "first private message",
      })).toBeInTheDocument();
      expect(within(switcher).queryByRole("menuitem", {
        name: "second private message",
      })).not.toBeInTheDocument();

      const descriptor = Object.getOwnPropertyDescriptor(document, "startViewTransition");
      const captures: (() => void)[] = [];
      const capture = vi.fn((update: () => void) => {
        const finished = new Promise<void>((resolve) => {
          captures.push(() => { update(); resolve(); });
        });
        return { ready: finished, finished, skipTransition: vi.fn() };
      });
      const completeCaptures = async () => {
        while (captures.length) await act(async () => { captures.shift()!(); });
      };
      Object.defineProperty(document, "startViewTransition", { configurable: true, value: capture });
      try {
        fireEvent.click(within(switcher).getByRole("menuitem", {
          name: "first private message",
        }));
        expect(capture).toHaveBeenCalledTimes(1);
        expect(window.location.hash).toBe(secondHash);
        await completeCaptures();
        await waitFor(() => expect(window.location.hash).toBe(firstHash));
        expect(within(topBar).getAllByText("first private message").length).toBeGreaterThan(0);
        await waitFor(() => expect(document.title).toBe("first private message"));
        expect(screen.queryByRole("button", { name: "Temporary chat" })).not.toBeInTheDocument();

        if (pendingCapture) {
          fireEvent.click(within(openQuickSwitcher()).getByRole("menuitem", { name: "second private message" }));
          expect(window.location.hash).toBe(firstHash);
          expect(captures).toHaveLength(1);
        }
        vi.useFakeTimers();
        try {
          fireEvent.click(within(topBar).getByRole("button", {
            name: "Close temporary chat: first private message",
          }));
          await completeCaptures();
          expect(window.location.hash).toBe(secondHash);
          expect(within(topBar).getAllByText("second private message").length).toBeGreaterThan(0);
          expect(within(topBar).queryByRole("button", { name: "Switch session" })).not.toBeInTheDocument();
          expect(within(topBar).getByRole("button", { name: "Close temporary chat: second private message" })).toBeInTheDocument();
          expect(screen.getByRole("button", { name: "Undo" })).toBeVisible();
          expect(discardTemporaryChatSpy).not.toHaveBeenCalled();
          await act(async () => { await vi.advanceTimersByTimeAsync(TOAST_ACTION_MS); });
          expect(discardTemporaryChatSpy).toHaveBeenCalledTimes(1);

          unmount();
          expect(discardTemporaryChatSpy).toHaveBeenCalledTimes(2);
        } finally {
          vi.useRealTimers();
        }
        const discardedChatIds = discardTemporaryChatSpy.mock.calls.map(([chatId]) => chatId);
        expect(new Set(discardedChatIds).size).toBe(2);
        expect(discardedChatIds).toEqual([
          "00000000-0000-4000-8000-000000000001",
          "00000000-0000-4000-8000-000000000002",
        ]);
      } finally {
        await completeCaptures();
        if (descriptor) Object.defineProperty(document, "startViewTransition", descriptor);
        else Reflect.deleteProperty(document, "startViewTransition");
      }
    }

    await resetAppScenario();
    {
      scenario.mockSessions = [{
        key: "websocket:existing-chat",
        channel: "websocket",
        chatId: "existing-chat",
        createdAt: "2026-08-06T10:00:00Z",
        updatedAt: "2026-08-06T10:00:00Z",
        preview: "Existing topic",
      }];
      mockFetchRoutes({
        "/api/workspaces": {
          schema_version: 1,
          default_access_mode: "default",
          default_scope: { project_path: "/srv/workspace", project_name: "workspace", access_mode: "restricted" },
          recent_projects: [{ name: "docs", path: "/srv/docs" }],
          controls: { can_change_project: true, can_browse_directories: true },
        },
        "/api/workspaces/directories?path=%2Fsrv%2Fworkspace&q=&hidden=0&partial=1": {
          path: "/srv/workspace", parent: "/srv", entries: [], truncated: false, host: "test-host", platform: "Linux",
        },
        "/api/workspaces/directories?path=%2Fsrv%2Fdocs&q=&hidden=0&partial=1": {
          path: "/srv/docs", parent: "/srv", entries: [], truncated: false, host: "test-host", platform: "Linux",
        },
      });
      render(<App />);

      await waitFor(() => expect(connectSpy).toHaveBeenCalled());
      const topBar = getTopBar();
      expect(within(topBar).queryByTestId("topbar-new-chat-button")).not.toBeInTheDocument();
      const heroTemporaryToggle = await within(topBar).findByRole("button", {
        name: "Temporary chat",
      });
      const globalMenu = within(topBar).getByTestId("topbar-global-menu");
      expect(within(screen.getByTestId("thread-composer-motion")).queryByRole("button", {
        name: "Temporary chat",
      })).not.toBeInTheDocument();
      expect(heroTemporaryToggle.compareDocumentPosition(globalMenu)
        & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();

      const user = userEvent.setup({ pointerEventsCheck: PointerEventsCheckLevel.Never });
      await user.hover(heroTemporaryToggle);
      const temporaryTooltip = await screen.findByRole("tooltip");
      expect(temporaryTooltip).toHaveTextContent("Temporary chat");
      await user.unhover(heroTemporaryToggle);

      fireEvent.click(getDrawerButton(await openOverview(), "Existing topic"));
      expect(window.location.hash).toBe("#/chat/websocket%3Aexisting-chat");
      expect(screen.queryByRole("button", { name: "Temporary chat" })).not.toBeInTheDocument();

      fireEvent.click(within(topBar).getByTestId("topbar-new-chat-button"));
      const switchDir = await screen.findByRole("button", { name: "Switch directory" });
      fireEvent.click(switchDir);
      fireEvent.click(await screen.findByRole("button", { name: "/srv/docs" }));
      fireEvent.click(await screen.findByRole("button", { name: "Confirm" }));
      await waitFor(() => expect(screen.getByRole("button", { name: "Switch directory" })).toHaveTextContent("docs"));

      expect(screen.queryByTestId("mission-control-view")).not.toBeInTheDocument();
      expect(screen.getByTestId("new-chat-hero-header")).toHaveTextContent("Starting in docs");
      expect(screen.getByTestId("new-chat-view-all-topics")).toBeInTheDocument();
      const temporaryToggle = screen.getByRole("button", { name: "Temporary chat" });
      expect(within(temporaryToggle).queryByText("Temporary chat")).not.toBeInTheDocument();
      fireEvent.click(temporaryToggle);
      expect(temporaryToggle).toHaveAttribute("aria-pressed", "true");
      expect(screen.queryByTestId("mission-control-view")).not.toBeInTheDocument();
      expect(screen.queryByTestId("new-chat-hero-header")).not.toBeInTheDocument();
      expect(temporaryToggle).toHaveClass("icon-action");
      expect(within(temporaryToggle).getByTestId("temporary-chat-icon")).toHaveClass(
        "motion-safe:duration-150",
        "text-[var(--temporary-control-active)]",
      );
      expect(screen.queryByRole("tooltip")).not.toBeInTheDocument();
      fireEvent.click(temporaryToggle);
      expect(temporaryToggle).toHaveAttribute("aria-pressed", "false");
      expect(screen.queryByTestId("mission-control-view")).not.toBeInTheDocument();
      expect(screen.getByTestId("new-chat-hero-header")).toHaveTextContent("Starting in docs");
      expect(within(temporaryToggle).getByTestId("temporary-chat-icon")).toHaveClass(
        "motion-safe:duration-75",
        "text-current",
      );
      expect(screen.getByRole("button", { name: "Switch directory" })).toHaveTextContent("docs");

      fireEvent.click(temporaryToggle);
      expect(window.location.hash).toBe("#/new");
      expect(temporaryToggle).toHaveAttribute("aria-pressed", "true");

      fireEvent.change(screen.getByLabelText("Message input"), {
        target: { value: "start temporary chat" },
      });
      fireEvent.click(screen.getByRole("button", { name: "Send message" }));
      await waitFor(() => expect(window.location.hash).toMatch(/^#\/temporary\/[0-9a-f-]+$/));

      expect(screen.queryByText("Not saved")).not.toBeInTheDocument();
      expect(screen.queryByRole("button", { name: "Temporary chat" })).not.toBeInTheDocument();
    }

    await resetAppScenario();
    {
      render(<App />);

      await waitFor(() => expect(connectSpy).toHaveBeenCalled());
      fireEvent.click(screen.getByRole("button", { name: "Temporary chat" }));

      const emptyUnload = new Event("beforeunload", { cancelable: true });
      act(() => window.dispatchEvent(emptyUnload));
      expect(emptyUnload.defaultPrevented).toBe(false);

      fireEvent.change(screen.getByLabelText("Message input"), {
        target: { value: "do not lose this" },
      });
      const draftUnload = new Event("beforeunload", { cancelable: true });
      act(() => window.dispatchEvent(draftUnload));
      expect(draftUnload.defaultPrevented).toBe(true);

      fireEvent.click(screen.getByRole("button", { name: "Send message" }));
      await waitFor(() => expect(window.location.hash).toMatch(/^#\/temporary\/[0-9a-f-]+$/));

      const activeUnload = new Event("beforeunload", { cancelable: true });
      act(() => window.dispatchEvent(activeUnload));
      expect(activeUnload.defaultPrevented).toBe(true);
    }

    await resetAppScenario();
    {
      render(<App />);

      await waitFor(() => expect(connectSpy).toHaveBeenCalled());
      act(() => {
        statusHandlers.forEach((handler) => handler("open"));
      });
      fireEvent.click(screen.getByRole("button", { name: "Temporary chat" }));
      fireEvent.change(await screen.findByLabelText("Message input"), {
        target: { value: "connection-sensitive message" },
      });
      fireEvent.click(screen.getByRole("button", { name: "Send message" }));
      await waitFor(() => expect(window.location.hash).toMatch(/^#\/temporary\/[0-9a-f-]+$/));
      const tempHash = window.location.hash;

      act(() => {
        statusHandlers.forEach((handler) => handler("reconnecting"));
      });

      expect(window.location.hash).toBe(tempHash);
      expect(within(screen.getByTestId("thread-message-region")).getByText("connection-sensitive message")).toBeVisible();
      expect(screen.getByLabelText("Message input")).toBeDisabled();
      const notice = await screen.findByText(
        "Connection interrupted. Temporary chat kept read-only so you can copy content.",
      );
      expect(notice.closest('[role="status"]')).not.toBeNull();
    }
  }, 25_000);

  it("preserves unsent drafts across temporary toggles, keeps temporary mode across Settings and Overview, and retains background temporary chats across disconnects", async () => {
    scenario.mockSessions = [{
      key: "websocket:existing-chat",
      channel: "websocket",
      chatId: "existing-chat",
      createdAt: "2026-08-06T10:00:00Z",
      updatedAt: "2026-08-06T10:00:00Z",
      preview: "Existing topic",
    }];
    mockFetchRoutes({
      "/api/settings": baseSettingsPayload(),
    });
    window.history.replaceState(null, "", "/#/new");
    render(<App />);

    await waitFor(() => expect(connectSpy).toHaveBeenCalled());
    act(() => statusHandlers.forEach((handler) => handler("open")));
    const topBar = getTopBar();

    // 1. Toggle temporary chat on #/new without losing unsent text or attachment.
    const input = () => screen.getByLabelText("Message input");
    fireEvent.change(input(), { target: { value: "unsent draft across toggle" } });
    fireEvent.change(input().closest("form")!.querySelector('input[type="file"]')!, {
      target: { files: [new File(["notes"], "notes.txt", { type: "text/plain" })] },
    });
    await screen.findByRole("button", { name: "notes.txt" });

    const tempToggle = () => screen.getByRole("button", { name: "Temporary chat" });
    fireEvent.click(tempToggle());
    expect(tempToggle()).toHaveAttribute("aria-pressed", "true");
    expect(input()).toHaveValue("unsent draft across toggle");
    expect(await screen.findByRole("button", { name: "notes.txt" })).toBeVisible();
    expect(localStorage.getItem("nanobot.composer-draft.v1.new:chat")).toBeNull();

    // 2. Round-trip through Settings and Overview while preserving temporary mode and draft.
    await clickTopBarMenuItem(/^Settings/, topBar);
    await screen.findByRole("navigation", { name: "Settings sections" });
    expect(window.location.hash).toBe("#/settings");
    fireEvent.click(screen.getByTestId("topbar-back-to-chat"));
    await waitFor(() => expect(window.location.hash).toBe("#/new"));
    expect(tempToggle()).toHaveAttribute("aria-pressed", "true");
    expect(input()).toHaveValue("unsent draft across toggle");
    expect(await screen.findByRole("button", { name: "notes.txt" })).toBeVisible();

    fireEvent.click(within(topBar).getByTestId("topbar-overview-button"));
    await waitFor(() => expect(window.location.hash).toBe("#/overview"));
    expect(await screen.findByTestId("mission-control-view")).toBeInTheDocument();
    expect(tempToggle()).toHaveAttribute("aria-pressed", "true");
    expect(input()).toHaveValue("unsent draft across toggle");

    // Return to #/new (e.g. via browser back) with temporary mode still enabled.
    act(() => {
      window.history.replaceState(null, "", "/#/new");
      window.dispatchEvent(new HashChangeEvent("hashchange"));
    });
    await waitFor(() => expect(window.location.hash).toBe("#/new"));
    expect(tempToggle()).toHaveAttribute("aria-pressed", "true");
    expect(input()).toHaveValue("unsent draft across toggle");

    // Explicitly opening a persisted topic exits temporary mode.
    fireEvent.click(within(topBar).getByTestId("topbar-overview-button"));
    fireEvent.click(getDrawerButton(await screen.findByTestId("mission-control-view"), "Existing topic"));
    await waitFor(() => expect(window.location.hash).toBe("#/chat/websocket%3Aexisting-chat"));
    fireEvent.click(within(topBar).getByTestId("topbar-new-chat-button"));
    expect(tempToggle()).toHaveAttribute("aria-pressed", "false");

    // 3. Background temporary chat survives transient disconnect as read-only for copying, and closing + Undo across disconnect stays read-only.
    await resetAppScenario();
    scenario.mockSessions = [{
      key: "websocket:existing-chat",
      channel: "websocket",
      chatId: "existing-chat",
      createdAt: "2026-08-06T10:00:00Z",
      updatedAt: "2026-08-06T10:00:00Z",
      preview: "Existing topic",
    }];
    scenario.mockClientStatus = "open";
    window.history.replaceState(null, "", "/#/new");
    render(<App />);

    await waitFor(() => expect(connectSpy).toHaveBeenCalled());
    act(() => statusHandlers.forEach((handler) => handler("open")));
    const reconnectTopBar = getTopBar();
    fireEvent.click(tempToggle());
    fireEvent.change(input(), { target: { value: "background private message" } });
    fireEvent.click(screen.getByRole("button", { name: "Send message" }));
    await waitFor(() => expect(window.location.hash).toMatch(/^#\/temporary\/[0-9a-f-]+$/));
    const tempHash = window.location.hash;

    fireEvent.click(getDrawerButton(await openOverview(), "Existing topic"));
    await waitFor(() => expect(window.location.hash).toBe("#/chat/websocket%3Aexisting-chat"));

    act(() => {
      scenario.mockClientStatus = "reconnecting";
      statusHandlers.forEach((handler) => handler("reconnecting"));
    });
    act(() => {
      scenario.mockClientStatus = "open";
      statusHandlers.forEach((handler) => handler("open"));
    });
    expect(await screen.findByText(
      "Connection interrupted. Temporary chat kept read-only so you can copy content.",
    )).toBeVisible();

    fireEvent.click(getDrawerButton(await openOverview(), "background private message"));
    await waitFor(() => expect(window.location.hash).toBe(tempHash));
    expect(within(screen.getByTestId("thread-message-region")).getByText("background private message")).toBeVisible();
    expect(input()).toBeDisabled();

    // Closing a live temporary chat and disconnecting during its Undo window restores it read-only on Undo.
    fireEvent.click(within(reconnectTopBar).getByTestId("topbar-new-chat-button"));
    fireEvent.click(tempToggle());
    fireEvent.change(input(), { target: { value: "closing during disconnect" } });
    fireEvent.click(screen.getByRole("button", { name: "Send message" }));
    await waitFor(() => expect(window.location.hash).toMatch(/^#\/temporary\/[0-9a-f-]+$/));
    const secondTempHash = window.location.hash;

    fireEvent.click(within(reconnectTopBar).getByRole("button", {
      name: "Close temporary chat: closing during disconnect",
    }));
    expect(screen.getByRole("button", { name: "Undo" })).toBeVisible();
    act(() => {
      scenario.mockClientStatus = "reconnecting";
      statusHandlers.forEach((handler) => handler("reconnecting"));
    });
    fireEvent.click(screen.getByRole("button", { name: "Undo" }));
    await waitFor(() => expect(window.location.hash).toBe(secondTempHash));
    expect(input()).toBeDisabled();
  }, 25_000);

  async function startProjectTopic(entry: "project menu" | "chat toolbar" = "project menu") {
    const projectScope = {
      project_path: "/tmp/selected-project",
      project_name: "selected-project",
      access_mode: "full" as const,
      restrict_to_workspace: false,
    };
    scenario.mockSessions = [{
      key: "websocket:existing-chat",
      channel: "websocket",
      chatId: "existing-chat",
      createdAt: null,
      updatedAt: null,
      preview: "Existing topic",
      workspaceScope: { ...projectScope, access_mode: "restricted", restrict_to_workspace: true },
    }];
    mockFetchRoutes({
      "/api/workspaces": {
        schema_version: 1,
        default_access_mode: "full",
        default_scope: { ...projectScope, project_path: "/tmp/workspace", project_name: "workspace" },
        controls: { can_change_project: true },
      },
    });
    window.history.replaceState(null, "", "/#/chat/websocket%3Aexisting-chat");
    render(<App />);
    await waitFor(() => expect(connectSpy).toHaveBeenCalled());
    if (entry === "chat toolbar") {
      fireEvent.click(await screen.findByTestId("topbar-new-chat-button"));
    } else {
      const projectSection = await within(await openOverview()).findByRole("region", { name: "selected-project" });
      fireEvent.click(within(projectSection).getByRole("button", { name: "Start a new topic in selected-project" }));
    }
    await waitFor(() => expect(window.location.hash).toBe("#/new"));
    expect(await screen.findByRole("button", { name: "Switch directory" }, { timeout: 5000 })).toHaveTextContent("selected-project");
    fireEvent.change(screen.getByLabelText("Message input"), {
      target: { value: "project topic" },
    });
    return projectScope;
  }

  it("manages project topic creation, unsent draft archive guard, permission preview, and scope rejection", async () => {
    for (const entry of ["project menu", "chat toolbar"] as const) {
      await resetAppScenario();
      const projectScope = await startProjectTopic(entry);
      fireEvent.click(screen.getByRole("button", { name: "Send message" }));
      await waitFor(() => expect(createChatSpy).toHaveBeenCalledWith(projectScope));
    }

    for (const entry of ["project menu", "chat toolbar"] as const) {
      await resetAppScenario();
      await startProjectTopic(entry);
      const input = () => screen.getByRole("textbox", { name: /^Message / });
      const file = { name: "notes.txt" };
      fireEvent.change(input().closest("form")!.querySelector('input[type="file"]')!, {
        target: { files: [new File(["notes"], file.name, { type: "text/plain" })] },
      });
      await screen.findByRole("button", file);
      expect(window.location.hash).toBe("#/new");
      const topBar = getTopBar();
      expect(within(topBar).queryByTestId("topbar-done-button")).not.toBeInTheDocument();
      expect(within(topBar).queryByRole("button", { name: "Archive session" })).not.toBeInTheDocument();
      const menu = await openTopBarGlobalMenu(topBar);
      expect(within(menu).queryByRole("menuitem", { name: "Archive session" })).not.toBeInTheDocument();
      fireEvent.keyDown(menu, { key: "Escape" });
      await waitFor(() => expect(screen.queryByRole("menu")).not.toBeInTheDocument());
      expect(screen.queryByText("Topic archived")).not.toBeInTheDocument();
      expect(archiveSessionsSpy).not.toHaveBeenCalled();
      expect(createChatSpy).not.toHaveBeenCalled();
      expect(input()).toHaveValue("project topic");
      expect(screen.getByRole("button", file)).toBeVisible();
      expect(screen.getByRole("button", { name: "Switch directory" })).toHaveTextContent("selected-project");
    }

    await resetAppScenario();
    {
      const confirmed: WorkspaceScopePayload = { project_path: "/repo", project_name: "repo", access_mode: "restricted", restrict_to_workspace: true };
      scenario.mockSessions = [{ key: "websocket:scoped", chatId: "scoped", channel: "websocket", title: "Scoped",
        createdAt: null, updatedAt: null, preview: "", workspaceScope: confirmed }];
      scenario.mockClientStatus = "open";
      window.history.replaceState(null, "", "/#/chat/websocket%3Ascoped");
      const user = userEvent.setup({ pointerEventsCheck: PointerEventsCheckLevel.Never });
      render(<App />);
      await act(async () => { await import("@/components/thread/ThreadShell"); });
      act(() => statusHandlers.forEach(handler => handler("open")));
      const input = await screen.findByRole("textbox");
      fireEvent.change(input, { target: { value: "keep this draft" } });
      await user.click(screen.getByRole("button", { name: "Workspace access mode: Workspace only" }));
      await user.click(await screen.findByRole("menuitemradio", { name: "Full access" }));
      expect(setWorkspaceScopeSpy).toHaveBeenCalledWith("scoped", expect.objectContaining({ access_mode: "full" }));
      expect(screen.getByRole("button", { name: "Workspace access mode: Full access" })).toBeDisabled();
      expect(screen.getByRole("button", { name: "Send message" })).toBeDisabled();
      act(() => errorHandlers.forEach(handler => handler({ kind: "workspace_scope_rejected", chatId: "scoped" })));
      expect(await screen.findByRole("button", { name: "Workspace access mode: Workspace only" })).toBeEnabled();
      expect(input).toHaveValue("keep this draft");
      fireEvent.click(screen.getByRole("button", { name: "Send message" }));
      await waitFor(() => expect(sendMessageSpy.mock.calls.at(-1)?.[3]?.workspaceScope).toEqual(confirmed));
    }

    await resetAppScenario();
    {
      mockFetchRoutes({
        "/api/workspaces": {
          schema_version: 1,
          default_access_mode: "full",
          default_scope: {
            project_path: "/tmp/workspace",
            project_name: "workspace",
            access_mode: "full",
            restrict_to_workspace: false,
          },
          controls: { can_change_project: true },
        },
      });
      render(<App />);

      await waitFor(() => expect(connectSpy).toHaveBeenCalled());
      expect(await screen.findByRole("button", { name: "Switch directory" })).toBeInTheDocument();
      act(() => {
        sessionUpdateHandlers.forEach((handler) => handler("selected-chat", "metadata", {
          project_path: "/tmp/selected-project",
          project_name: "selected-project",
          access_mode: "full",
          restrict_to_workspace: false,
        }));
      });
      fireEvent.click(screen.getByRole("button", { name: "Temporary chat" }));

      expect(screen.queryByRole("button", { name: "Switch directory" })).not.toBeInTheDocument();
      expect(screen.queryByText("Full access")).not.toBeInTheDocument();
      fireEvent.change(screen.getByLabelText("Message input"), {
        target: { value: "temporary project check" },
      });
      fireEvent.click(screen.getByRole("button", { name: "Send message" }));
      await waitFor(() => expect(sendMessageSpy).toHaveBeenCalled());
      const options = sendMessageSpy.mock.calls.at(-1)?.[3];
      expect(options?.workspaceScope).toMatchObject({
        project_path: "/tmp/workspace",
        access_mode: "restricted",
        restrict_to_workspace: true,
      });
    }

    await resetAppScenario();
    {
      const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
      try {
        const projectPath = "C:\\missing-project";
        const directory = (path: string) => ({
          path, parent: null, entries: [], partial: false,
          truncated: false, host: "test-host", platform: "Windows",
        });
        const directoryUrl = (path: string) => `/api/workspaces/directories?${new URLSearchParams({ path, q: "", hidden: "0", partial: "1" })}`;
        requestMutationSpy.mockResolvedValue({ path: projectPath, name: "missing-project" });
        createChatSpy.mockRejectedValueOnce(
          new Error("workspace_scope_rejected:project_path must be an existing directory"),
        );
        mockFetchRoutes({
          "/api/workspaces": {
            schema_version: 1,
            default_access_mode: "default",
            default_scope: {
              project_path: "C:\\workspace",
              project_name: "workspace",
              access_mode: "restricted",
              restrict_to_workspace: true,
            },
            controls: { can_change_project: true, can_browse_directories: true, can_resolve_project: true },
          },
          [directoryUrl("C:\\workspace")]: directory("C:\\workspace"),
          [directoryUrl("C:\\workspace\\")]: directory("C:\\workspace"),
          [directoryUrl(projectPath)]: directory(projectPath),
          [directoryUrl(`${projectPath}\\`)]: directory(projectPath),
        });

        render(<App />);

        await waitFor(() => expect(connectSpy).toHaveBeenCalled());
        fireEvent.click(await screen.findByRole("button", { name: "Switch directory" }));
        fireEvent.click(screen.getByRole("button", { name: /^Edit path:/ }));
        fireEvent.change(await screen.findByRole("combobox"), {
          target: { value: projectPath },
        });
        await waitFor(() => expect(screen.getByRole("button", { name: "Confirm" })).toBeEnabled());
        fireEvent.click(screen.getByRole("button", { name: "Confirm" }));
        await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());

        const message = screen.getByLabelText("Message input");
        fireEvent.change(message, { target: { value: "keep this first message" } });
        fireEvent.click(screen.getByRole("button", { name: "Send message" }));

        await waitFor(() => expect(createChatSpy).toHaveBeenCalledTimes(1));
        expect(message).toHaveValue("keep this first message");
        const projectButton = screen.getByRole("button", { name: "Switch directory" });
        await waitFor(() => expect(projectButton).toHaveFocus());
        expect(screen.getByRole("alert")).toHaveTextContent(
          "The gateway rejected this project or access mode. Choose an existing project or a different access mode, then try again.",
        );
        fireEvent.click(projectButton);
        fireEvent.click(screen.getByRole("button", { name: /^Edit path:/ }));
        const pathInput = await screen.findByRole("combobox");
        expect(pathInput).toHaveValue(`${projectPath}\\`);
        expect(pathInput).toHaveAttribute("aria-invalid", "true");
        expect(pathInput).toHaveFocus();
        expect(screen.getByRole("alert")).toHaveTextContent(
          "The gateway rejected this project or access mode. Choose an existing project or a different access mode, then try again.",
        );
        expect(window.location.hash).toBe("");
      } finally {
        consoleError.mockRestore();
      }
    }
  }, 30_000);

  it("renders embedded overview decoupled from composer workspace, explicitly starts project topics into focused new-chat view, and sends into a new chat", async () => {
    const defaultScope: WorkspaceScopePayload = {
      project_path: "/tmp/workspace",
      project_name: "workspace",
      access_mode: "restricted",
      restrict_to_workspace: true,
    };
    const alphaScope: WorkspaceScopePayload = {
      project_path: "/tmp/repo-alpha",
      project_name: "repo-alpha",
      access_mode: "restricted",
      restrict_to_workspace: true,
    };
    const betaScope: WorkspaceScopePayload = {
      project_path: "/tmp/repo-beta",
      project_name: "repo-beta",
      access_mode: "restricted",
      restrict_to_workspace: true,
    };
    scenario.mockSessions = [
      {
        key: "websocket:alpha-1",
        chatId: "alpha-1",
        channel: "websocket",
        title: "Alpha topic",
        preview: "Alpha preview",
        createdAt: "2026-04-02T09:50:00Z",
        updatedAt: "2026-04-02T10:00:00Z",
        workspaceScope: alphaScope,
      },
      {
        key: "websocket:beta-1",
        chatId: "beta-1",
        channel: "websocket",
        title: "Beta topic",
        preview: "Beta preview",
        createdAt: "2026-04-02T08:50:00Z",
        updatedAt: "2026-04-02T09:00:00Z",
        workspaceScope: betaScope,
      },
      {
        key: "websocket:general-1",
        chatId: "general-1",
        channel: "websocket",
        title: "General topic",
        preview: "General preview",
        createdAt: "2026-04-02T07:50:00Z",
        updatedAt: "2026-04-02T08:00:00Z",
        workspaceScope: defaultScope,
      },
      {
        key: "telegram:dm:1",
        chatId: "telegram:dm:1",
        kind: "channel",
        channel: "telegram",
        title: "Telegram DM",
        preview: "Channel ping",
        createdAt: "2026-04-02T06:50:00Z",
        updatedAt: "2026-04-02T07:00:00Z",
      },
    ];
    mockFetchRoutes({
      "/api/workspaces": {
        schema_version: 1,
        default_access_mode: "default",
        default_scope: defaultScope,
        controls: { can_change_project: true, can_browse_directories: true, can_resolve_project: true },
      },
    });
    window.history.replaceState(null, "", "/#/overview");

    render(<App />);

    await waitFor(() => expect(connectSpy).toHaveBeenCalled());
    const overview = await screen.findByTestId("mission-control-view");
    expect(getTopBar()).toHaveAttribute("data-topbar-overlay", "");
    expect(screen.getByTestId("thread-welcome-layout")).toHaveAttribute("data-layout", "hero");
    expect(screen.getByTestId("thread-hero-below-composer")).toContainElement(overview);
    expect(screen.queryByTestId("new-chat-hero-header")).not.toBeInTheDocument();
    expect(screen.queryByTestId("new-chat-view-all-topics")).not.toBeInTheDocument();

    const workspaceButton = () => screen.getByRole("button", { name: "Switch directory" });
    await waitFor(() => expect(workspaceButton()).toHaveTextContent("workspace"));

    fireEvent.click(within(overview).getByRole("tab", { name: "repo-alpha" }));
    expect(within(overview).getByText("Alpha topic")).toBeInTheDocument();
    expect(within(overview).queryByText("Beta topic")).not.toBeInTheDocument();
    expect(workspaceButton()).toHaveTextContent("workspace");
    expect(within(overview).getByTestId("mission-control-new-in-project")).toHaveTextContent("New topic in repo-alpha");

    fireEvent.click(within(overview).getByRole("tab", { name: "Topics" }));
    expect(within(overview).getByText("General topic")).toBeInTheDocument();
    expect(workspaceButton()).toHaveTextContent("workspace");

    fireEvent.click(within(overview).getByRole("tab", { name: "repo-beta" }));
    expect(within(overview).getByText("Beta topic")).toBeInTheDocument();
    expect(workspaceButton()).toHaveTextContent("workspace");

    fireEvent.click(within(overview).getByRole("tab", { name: "All" }));
    expect(within(overview).queryByTestId("mission-control-new-in-project")).not.toBeInTheDocument();
    expect(workspaceButton()).toHaveTextContent("workspace");

    const telegramTab = within(overview).queryByRole("tab", { name: /Telegram/i });
    if (telegramTab) {
      fireEvent.click(telegramTab);
      expect(within(overview).queryByTestId("mission-control-new-in-project")).not.toBeInTheDocument();
      expect(workspaceButton()).toHaveTextContent("workspace");
    }

    fireEvent.click(within(overview).getByRole("tab", { name: "repo-beta" }));
    expect(workspaceButton()).toHaveTextContent("workspace");
    fireEvent.click(within(overview).getByRole("button", { name: "New topic in repo-beta" }));

    await waitFor(() => expect(window.location.hash).toBe("#/new"));
    expect(screen.queryByTestId("mission-control-view")).not.toBeInTheDocument();
    expect(screen.getByTestId("new-chat-hero-header")).toHaveTextContent("Starting in repo-beta");
    expect(workspaceButton()).toHaveTextContent("repo-beta");
    const composer = screen.getByRole("textbox", { name: "Message input" });
    await waitFor(() => expect(composer).toHaveFocus());

    fireEvent.click(screen.getByRole("button", { name: "View all topics" }));
    await waitFor(() => expect(window.location.hash).toBe("#/overview"));
    const reopenedOverview = await screen.findByTestId("mission-control-view");
    expect(within(reopenedOverview).getByRole("tab", { name: "All", selected: true })).toBeInTheDocument();
    expect(within(reopenedOverview).getByText("Alpha topic")).toBeInTheDocument();
    expect(workspaceButton()).toHaveTextContent("repo-beta");

    fireEvent.click(within(reopenedOverview).getByRole("tab", { name: "repo-alpha" }));
    expect(workspaceButton()).toHaveTextContent("repo-beta");

    fireEvent.click(within(reopenedOverview).getByRole("tab", { name: "repo-beta" }));
    fireEvent.click(within(reopenedOverview).getByRole("button", { name: "New topic in repo-beta" }));
    await waitFor(() => expect(window.location.hash).toBe("#/new"));
    expect(screen.queryByTestId("mission-control-view")).not.toBeInTheDocument();

    fireEvent.change(screen.getByRole("textbox", { name: "Message input" }), {
      target: { value: "Ship hero overview" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Send message" }));

    await waitFor(() => expect(createChatSpy).toHaveBeenCalledWith(
      expect.objectContaining({ project_path: "/tmp/repo-beta" }),
    ));
    await waitFor(() => expect(window.location.hash).toBe(`#/chat/${encodeURIComponent("websocket:chat-1")}`));
    await waitFor(() => expect(sendMessageSpy).toHaveBeenCalledWith(
      "chat-1",
      "Ship hero overview",
      undefined,
      expect.objectContaining({
        workspaceScope: expect.objectContaining({ project_path: "/tmp/repo-beta" }),
      }),
    ));
    await waitFor(() => expect(screen.queryByTestId("mission-control-view")).not.toBeInTheDocument());
    expect(screen.queryByTestId("new-chat-hero-header")).not.toBeInTheDocument();
  }, 25_000);
});

describe("App layout", () => {
  it("handles pending topic deletion, active-chat switch, linked automation confirmation, and bulk delete", async () => {
    {
      scenario.mockSessions = [
        {
          key: "websocket:chat-a",
          channel: "websocket",
          chatId: "chat-a",
          createdAt: "2026-04-16T10:00:00Z",
          updatedAt: "2026-04-16T10:00:00Z",
          preview: "First chat",
        },
        {
          key: "websocket:chat-b",
          channel: "websocket",
          chatId: "chat-b",
          createdAt: "2026-04-16T11:00:00Z",
          updatedAt: "2026-04-16T11:00:00Z",
          preview: "Second chat",
        },
      ];
      window.history.replaceState(null, "", "/#/chat/websocket%3Achat-a");

      render(<App />);

      await waitFor(() => expect(connectSpy).toHaveBeenCalled());
      const drawer = await openOverview();
      expect(await findDrawerButton(drawer, "First chat")).toBeInTheDocument();
      fireEvent.pointerDown(within(drawer).getByLabelText("Topic actions for First chat"), {
        button: 0,
      });
      const deleteFirst = await screen.findByRole("menuitem", { name: "Delete" });
      vi.useFakeTimers();
      try {
        await clickDeleteAction(deleteFirst);
        expect(screen.getByText("Topic will be deleted")).toBeVisible();
        expect(screen.getByRole("button", { name: "Undo" })).toBeVisible();
        expect(queryDrawerButton(drawer, "First chat")).not.toBeInTheDocument();
        await act(async () => { await vi.advanceTimersByTimeAsync(TOAST_ACTION_MS - 1); });
        expect(deleteChatSpy).not.toHaveBeenCalled();
        await act(async () => { await vi.advanceTimersByTimeAsync(1); });
      } finally {
        vi.useRealTimers();
      }
      expect(deleteChatSpy).toHaveBeenCalledTimes(1);
      expect(deleteChatSpy).toHaveBeenCalledWith("websocket:chat-a");
      const reopen = await openOverview();
      expect(getDrawerButton(reopen, "Second chat")).toBeInTheDocument();
      expect(document.body.style.pointerEvents).not.toBe("none");

      fireEvent.pointerDown(within(reopen).getByLabelText("Topic actions for Second chat"), { button: 0 });
      const deleteLast = await screen.findByRole("menuitem", { name: "Delete" });
      vi.useFakeTimers();
      try {
        await clickDeleteAction(deleteLast);
        await act(async () => { await vi.advanceTimersByTimeAsync(TOAST_ACTION_MS); });
        expect(deleteChatSpy).toHaveBeenCalledWith("websocket:chat-b");
      } finally {
        vi.useRealTimers();
      }
    }

    for (const outcome of ["undo", "failure", "unmount"] as const) {
      await resetAppScenario();
      scenario.mockSessions = ["Review notes", "Release notes"].map((title, index) => ({
        key: `websocket:chat-${index}`,
        channel: "websocket",
        chatId: `chat-${index}`,
        createdAt: "2026-04-16T10:00:00Z",
        updatedAt: "2026-04-16T10:00:00Z",
        title,
        preview: "",
      }));
      if (outcome === "failure") deleteChatSpy.mockRejectedValueOnce(new Error("Offline"));
      const { unmount } = render(<App />);
      await screen.findByTestId("workspace-top-bar");
      const drawer = await openOverview();
      fireEvent.pointerDown(await within(drawer).findByLabelText("Topic actions for Review notes"), { button: 0 });
      const deleteItem = await screen.findByRole("menuitem", { name: "Delete" });
      vi.useFakeTimers();
      try {
        await clickDeleteAction(deleteItem);
        expect(queryDrawerButton(drawer, "Review notes")).not.toBeInTheDocument();
        expect(screen.getByText("Topic will be deleted").closest('[role="status"]')).toHaveTextContent("Review notes");
        expect(deleteChatSpy).not.toHaveBeenCalled();

        if (outcome === "undo") fireEvent.click(screen.getByRole("button", { name: "Undo" }));
        if (outcome === "unmount") unmount();
        await act(async () => { await vi.advanceTimersByTimeAsync(TOAST_ACTION_MS); });

        if (outcome === "failure") {
          expect(deleteChatSpy).toHaveBeenCalledWith("websocket:chat-0");
          expect(screen.getByRole("alert")).toHaveTextContent("Could not delete the topic");
        } else {
          expect(deleteChatSpy).not.toHaveBeenCalled();
        }
        if (outcome !== "unmount") {
          expect(getDrawerButton(drawer, "Review notes")).toBeVisible();
        }
      } finally {
        vi.useRealTimers();
      }
    }

    await resetAppScenario();
    {
      scenario.mockSessions = ["a", "b"].map((id) => ({
        key: `websocket:chat-${id}`, channel: "websocket", chatId: `chat-${id}`, title: `Topic ${id}`, preview: "",
        createdAt: "2026-04-16T10:00:00Z", updatedAt: "2026-04-16T10:00:00Z",
      }));
      const job: SessionAutomationJob = {
        id: "late-job", name: "Added during undo", enabled: true,
        schedule: { kind: "every", every_ms: 86_400_000 }, payload: { message: "Check the repo" }, state: {},
      };
      deleteChatSpy.mockResolvedValueOnce({ deleted: false, blocked_by_automations: true, automations: [job] })
        .mockResolvedValueOnce({ deleted: false, blocked_by_automations: true,
          automations: [job, { ...job, id: "another-job", name: "Added after confirmation" }],
        });
      render(<App />);
      await screen.findByTestId("workspace-top-bar");
      const drawer = await openOverview();
      fireEvent.pointerDown(await within(drawer).findByLabelText("Topic actions for Topic b"), { button: 0 });
      const deleteItem = await screen.findByRole("menuitem", { name: "Delete" });
      vi.useFakeTimers();
      try {
        await clickDeleteAction(deleteItem);
        expect(screen.getByText("Topic will be deleted")).toBeVisible();
        await act(async () => { await vi.advanceTimersByTimeAsync(TOAST_ACTION_MS); });
        expect(deleteChatSpy.mock.calls).toEqual([["websocket:chat-b"]]);
        expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument();

        const confirmToast = screen.getByText("Delete topic and linked automations?").closest<HTMLElement>("[data-toast-tone]")!;
        expect(confirmToast).toHaveAttribute("data-toast-timed", "false");
        expect(within(confirmToast).getByRole("status")).not.toHaveAttribute("title");
        fireEvent.pointerDown(within(drawer).getByLabelText("Topic actions for Topic b"), { button: 0 });
        await clickDeleteAction(screen.getByRole("menuitem", { name: "Delete" }));
        expect(getDrawerButton(drawer, "Topic b")).toBeVisible();
        expect(screen.queryByRole("button", { name: "Undo" })).not.toBeInTheDocument();
        await clickDeleteAction(within(confirmToast).getByRole("button", { name: "1 automation" }));
        const popover = screen.getByRole("dialog");
        expect(within(popover).getByText("Topic b")).toBeVisible();
        expect(within(popover).getByText("Added during undo")).toBeVisible();
        await act(async () => { await vi.advanceTimersByTimeAsync(TOAST_ACTION_MS * 3); });
        expect(deleteChatSpy).toHaveBeenCalledTimes(1);

        await clickDeleteAction(within(confirmToast).getByRole("button", { name: "Delete" }));
        expect(confirmToast).toHaveAttribute("data-toast-timed", "true");
        expect(within(confirmToast).getByText("Topic will be deleted")).toBeVisible();
        await act(async () => { await vi.advanceTimersByTimeAsync(TOAST_ACTION_MS); });
        const updated = screen.getByText("Delete topic and linked automations?").closest<HTMLElement>("[data-toast-tone]")!;
        expect(within(updated).getByRole("button", { name: "2 automations" })).toBeVisible();
        await act(async () => { await vi.advanceTimersByTimeAsync(TOAST_ACTION_MS * 2); });
        expect(getDrawerButton(drawer, "Topic b")).toBeVisible();
        expect(deleteChatSpy).toHaveBeenCalledTimes(2);
        expect(deleteChatSpy).toHaveBeenLastCalledWith("websocket:chat-b", { confirmedAutomationIds: ["late-job"] });
        await clickDeleteAction(within(updated).getByRole("button", { name: "Delete" }));
        expect(queryDrawerButton(drawer, "Topic b")).not.toBeInTheDocument();
        await act(async () => { await vi.advanceTimersByTimeAsync(TOAST_ACTION_MS); });
        expect(deleteChatSpy).toHaveBeenCalledTimes(3);
        expect(deleteChatSpy).toHaveBeenLastCalledWith("websocket:chat-b", { confirmedAutomationIds: ["late-job", "another-job"] });
      } finally {
        vi.useRealTimers();
      }
    }

    await resetAppScenario();
    {
      scenario.mockSessions = ["a", "b"].map(id => ({
        key: `websocket:chat-${id}`, channel: "websocket", chatId: `chat-${id}`, title: `Topic ${id}`,
        preview: "", createdAt: null, updatedAt: null,
      }));
      let fail!: (error: Error) => void;
      let succeed!: () => void;
      deleteChatSpy.mockImplementation(key => key.endsWith("a")
        ? new Promise((_, reject) => { fail = reject; }) : new Promise<void>(resolve => { succeed = resolve; }));
      render(<App />);
      await screen.findByTestId("workspace-top-bar");
      const drawer = await openOverview();
      fireEvent.click(await within(drawer).findByRole("button", { name: "Select: Topic a" }));
      const bar = within(screen.getByTestId("mission-control-batch-bar"));
      fireEvent.click(bar.getByRole("button", { name: "Select all" }));
      vi.useFakeTimers();
      try {
        fireEvent.click(bar.getByRole("button", { name: "Delete" }));
        expect(screen.getByRole("button", { name: "Undo" })).toBeVisible();
        expect(deleteChatSpy).not.toHaveBeenCalled();
        for (const title of ["Topic a", "Topic b"]) expect(queryDrawerButton(drawer, title)).not.toBeInTheDocument();
        await act(async () => { await vi.advanceTimersByTimeAsync(TOAST_ACTION_MS); });
        await act(async () => { fail(new Error("Offline")); });
        expect(getDrawerButton(drawer, "Topic a")).toBeVisible();
        expect(queryDrawerButton(drawer, "Topic b")).not.toBeInTheDocument();
        expect(screen.getByRole("alert")).toHaveTextContent("Could not delete the topic");
        await act(async () => { succeed(); });
        expect(queryDrawerButton(drawer, "Topic b")).not.toBeInTheDocument();
        expect(deleteChatSpy).toHaveBeenCalledTimes(2);
      } finally {
        vi.useRealTimers();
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
          preview: "First chat",
        },
        {
          key: "websocket:chat-b",
          channel: "websocket",
          chatId: "chat-b",
          createdAt: "2026-04-16T11:00:00Z",
          updatedAt: "2026-04-16T11:00:00Z",
          preview: "Second chat",
        },
      ];
      const blocked = { deleted: false, blocked_by_automations: true, automations: [{
        id: "job-1", name: "Daily repo check", enabled: true,
        schedule: { kind: "every", every_ms: 86_400_000 }, payload: { message: "Check the repo" },
        state: { next_run_at_ms: Date.UTC(2026, 3, 17, 10, 0, 0) },
      }] };
      deleteChatSpy.mockResolvedValueOnce(blocked).mockResolvedValueOnce(blocked);
      await i18n.changeLanguage("zh-CN");

      render(<App />);

      await waitFor(() => expect(connectSpy).toHaveBeenCalled());
      const drawer = await openOverview();
      await findDrawerButton(drawer, "First chat");

      fireEvent.pointerDown(within(drawer).getByLabelText(/First chat.*话题操作/), {
        button: 0,
      });
      const deleteItem = await screen.findByRole("menuitem", { name: "删除" });
      vi.useFakeTimers();
      try {
        await clickDeleteAction(deleteItem);
        await act(async () => { await vi.advanceTimersByTimeAsync(TOAST_ACTION_MS); });
        expect(getDrawerButton(drawer, "First chat")).toBeVisible();
        expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument();
        const toast = screen.getByText("删除话题及关联自动任务？").closest<HTMLElement>("[data-toast-tone]")!;
        expect(toast).toHaveAttribute("data-toast-timed", "false");
        expect(within(toast).getByRole("status")).not.toHaveAttribute("title");
        expect(toast.textContent).not.toContain("·");

        await clickDeleteAction(within(toast).getByRole("button", { name: "1 个任务" }));
        const details = screen.getByRole("dialog");
        expect(within(details).getByText("First chat")).toBeVisible();
        expect(within(details).getByText("Daily repo check")).toBeVisible();
        expect(details.textContent).not.toContain("·");

        await act(async () => { await vi.advanceTimersByTimeAsync(TOAST_ACTION_MS * 3); });
        expect(deleteChatSpy.mock.calls).toEqual([["websocket:chat-a"]]);

        await clickDeleteAction(within(details).getByRole("button", { name: "从本次删除中移除「First chat」" }));
        expect(screen.queryByText("删除话题及关联自动任务？")).not.toBeInTheDocument();
        expect(deleteChatSpy).toHaveBeenCalledTimes(1);
      } finally {
        vi.useRealTimers();
      }

      const reopen = await openOverview();
      fireEvent.pointerDown(within(reopen).getByLabelText(/First chat.*话题操作/), { button: 0 });
      const deleteAgain = await screen.findByRole("menuitem", { name: "删除" });
      vi.useFakeTimers();
      try {
        await clickDeleteAction(deleteAgain);
        await act(async () => { await vi.advanceTimersByTimeAsync(TOAST_ACTION_MS); });

        const confirmToast = screen.getByText("删除话题及关联自动任务？").closest<HTMLElement>("[data-toast-tone]")!;
        expect(document.querySelectorAll("[data-toast-tone]")).toHaveLength(1);
        await clickDeleteAction(within(confirmToast).getByRole("button", { name: "删除" }));

        expect(document.querySelectorAll("[data-toast-tone]")).toHaveLength(1);
        expect(confirmToast).toHaveAttribute("data-toast-timed", "true");
        expect(within(confirmToast).getByText("即将删除话题")).toBeVisible();
        expect(within(confirmToast).getByRole("button", { name: "撤销" })).toBeVisible();
        expect(deleteChatSpy).toHaveBeenCalledTimes(2);

        await act(async () => { await vi.advanceTimersByTimeAsync(TOAST_ACTION_MS - 1); });
        expect(deleteChatSpy).toHaveBeenCalledTimes(2);
        await act(async () => { await vi.advanceTimersByTimeAsync(1); });
        expect(deleteChatSpy).toHaveBeenCalledTimes(3);
        expect(deleteChatSpy).toHaveBeenLastCalledWith("websocket:chat-a", { confirmedAutomationIds: ["job-1"] });
      } finally {
        vi.useRealTimers();
      }
    }
  }, 30_000);
});
