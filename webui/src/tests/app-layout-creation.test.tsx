import {
  scenario, connectSpy, archiveSessionsSpy, createChatSpy, requestMutationSpy,
  discardTemporaryChatSpy, sendMessageSpy, setWorkspaceScopeSpy, errorHandlers, statusHandlers,
  sessionUpdateHandlers, getTopBar, getDrawerButton, findDrawerButton, mockFetchRoutes,
  resetAppScenario, archiveComposer,
} from "./app-layout-fixture";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { TOAST_ACTION_MS } from "@/components/ui/toast";
import type { WorkspaceScopePayload } from "@/lib/types";
import App from "@/App";
import { openOverview } from "./open-overview";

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

      // Native capture delays the update callback, so React can run the route
      // cleanup effect before it. Do not replace transitionSession with a sync mock.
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

      const user = userEvent.setup();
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

      expect(screen.getByTestId("mission-control-view")).toBeInTheDocument();
      const temporaryToggle = screen.getByRole("button", { name: "Temporary chat" });
      expect(within(temporaryToggle).queryByText("Temporary chat")).not.toBeInTheDocument();
      fireEvent.click(temporaryToggle);
      expect(temporaryToggle).toHaveAttribute("aria-pressed", "true");
      expect(screen.queryByTestId("mission-control-view")).not.toBeInTheDocument();
      expect(temporaryToggle).toHaveClass("icon-action");
      expect(within(temporaryToggle).getByTestId("temporary-chat-icon")).toHaveClass(
        "motion-safe:duration-150",
        "text-[var(--temporary-control-active)]",
      );
      expect(screen.queryByRole("tooltip")).not.toBeInTheDocument();
      fireEvent.click(temporaryToggle);
      expect(temporaryToggle).toHaveAttribute("aria-pressed", "false");
      expect(screen.getByTestId("mission-control-view")).toBeInTheDocument();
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
      expect(screen.queryByRole("button", { name: "Clear chat" })).not.toBeInTheDocument();
      expect(screen.queryByRole("button", { name: "Temporary chat" })).not.toBeInTheDocument();
    }

    await resetAppScenario();
    {
      render(<App />);

      await waitFor(() => expect(connectSpy).toHaveBeenCalled());
      fireEvent.click(screen.getByRole("button", { name: "Temporary chat" }));

      // Empty temporary chat does not block reload.
      const emptyUnload = new Event("beforeunload", { cancelable: true });
      act(() => window.dispatchEvent(emptyUnload));
      expect(emptyUnload.defaultPrevented).toBe(false);

      // Typing an unsent draft in temporary mode enables beforeunload protection.
      fireEvent.change(screen.getByLabelText("Message input"), {
        target: { value: "do not lose this" },
      });
      const draftUnload = new Event("beforeunload", { cancelable: true });
      act(() => window.dispatchEvent(draftUnload));
      expect(draftUnload.defaultPrevented).toBe(true);

      // Sending creates an active temporary chat which also blocks accidental reload.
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

      // Does not silently redirect to #/new or wipe the user's messages.
      expect(window.location.hash).toBe(tempHash);
      expect(within(screen.getByTestId("thread-message-region")).getByText("connection-sensitive message")).toBeVisible();
      expect(screen.getByLabelText("Message input")).toBeDisabled();
      const notice = await screen.findByText(
        "Connection interrupted. Temporary chat kept read-only so you can copy content.",
      );
      expect(notice.closest('[role="status"]')).not.toBeNull();
    }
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

  it("manages project topic creation, unsent draft dismissal, permission preview, and scope rejection", async () => {
    for (const entry of ["project menu", "chat toolbar"] as const) {
      await resetAppScenario();
      const projectScope = await startProjectTopic(entry);
      fireEvent.click(screen.getByRole("button", { name: "Send message" }));
      await waitFor(() => expect(createChatSpy).toHaveBeenCalledWith(projectScope));
    }

    for (const outcome of ["Undo", "newer draft", "expiry"] as const) {
      await resetAppScenario();
      const projectScope = await startProjectTopic();
      const input = () => screen.getByRole("textbox", { name: /^Message / });
      const file = { name: "notes.txt" };
      fireEvent.change(input().closest("form")!.querySelector('input[type="file"]')!, {
        target: { files: [new File(["notes"], file.name, { type: "text/plain" })] },
      });
      await screen.findByRole("button", file);
      await archiveComposer(outcome === "expiry");
      expect(screen.queryByTestId("topbar-new-chat-button")).not.toBeInTheDocument();
      expect(input()).toHaveValue("");
      expect(screen.queryByRole("button", file)).not.toBeInTheDocument();
      expect(archiveSessionsSpy).not.toHaveBeenCalled();
      if (outcome === "expiry") {
        expect(createChatSpy).not.toHaveBeenCalled();
        continue;
      }
      if (outcome === "newer draft") fireEvent.change(input(), { target: { value: "Newer topic" } });
      fireEvent.click(screen.getByRole("button", { name: "Undo" }));
      if (outcome === "newer draft") {
        await screen.findByText("Topic unarchived");
        expect(createChatSpy).toHaveBeenCalledWith(projectScope);
        expect(input()).toHaveValue("Newer topic");
        fireEvent.click(await findDrawerButton(await openOverview(), "New topic"));
      } else {
        expect(createChatSpy).not.toHaveBeenCalled();
        expect(screen.getByRole("button", { name: "Switch directory" })).toHaveTextContent("selected-project");
      }
      expect(input()).toHaveValue("project topic");
      expect(await screen.findByRole("button", file)).toBeVisible();
    }

    await resetAppScenario();
    {
      const confirmed: WorkspaceScopePayload = { project_path: "/repo", project_name: "repo", access_mode: "restricted", restrict_to_workspace: true };
      scenario.mockSessions = [{ key: "websocket:scoped", chatId: "scoped", channel: "websocket", title: "Scoped",
        createdAt: null, updatedAt: null, preview: "", workspaceScope: confirmed }];
      scenario.mockClientStatus = "open";
      window.history.replaceState(null, "", "/#/chat/websocket%3Ascoped");
      const user = userEvent.setup();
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

  it("renders the real hero composer above embedded overview, syncs project tabs to draft workspace scope, and sends into a new chat", async () => {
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

    const workspaceButton = () => screen.getByRole("button", { name: "Switch directory" });
    await waitFor(() => expect(workspaceButton()).toHaveTextContent("workspace"));

    fireEvent.click(within(overview).getByRole("tab", { name: "repo-alpha" }));
    await waitFor(() => expect(workspaceButton()).toHaveTextContent("repo-alpha"));

    fireEvent.click(within(overview).getByRole("tab", { name: "Topics" }));
    await waitFor(() => expect(workspaceButton()).toHaveTextContent("workspace"));

    fireEvent.click(within(overview).getByRole("tab", { name: "repo-beta" }));
    await waitFor(() => expect(workspaceButton()).toHaveTextContent("repo-beta"));

    // Returning to All preserves the selected workspace scope.
    fireEvent.click(within(overview).getByRole("tab", { name: "All" }));
    expect(workspaceButton()).toHaveTextContent("repo-beta");

    // Selecting a channel tab leaves the composer workspace scope untouched.
    const telegramTab = within(overview).queryByRole("tab", { name: /Telegram/i });
    if (telegramTab) {
      fireEvent.click(telegramTab);
      expect(workspaceButton()).toHaveTextContent("repo-beta");
    }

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
  }, 25_000);
});
