import {
  scenario, connectSpy, createChatSpy, toggleThemeSpy, requestMutationSpy, getTopBar,
  openTopBarGlobalMenu, setNavigatorPlatform, mockFetchRoutes, baseSettingsPayload,
  resetAppScenario,
} from "./app-layout-fixture";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import App from "@/App";
import { openOverview } from "./open-overview";

describe("App layout", () => {
  it("supports session search dialog, keyboard shortcuts, tooltips, and blank start page", async () => {
    {
      scenario.mockSessions = [
        {
          key: "websocket:chat-alpha",
          channel: "websocket",
          chatId: "chat-alpha",
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
          title: "Q2 roadmap",
          preview: "Project planning notes",
        },
        {
          key: "websocket:chat-beta",
          channel: "websocket",
          chatId: "chat-beta",
          createdAt: "2026-04-15T10:00:00Z",
          updatedAt: "2026-04-15T10:00:00Z",
          preview: "Travel ideas",
        },
      ];

      scenario.mockArchivedKeys = ["websocket:chat-beta"];
      render(<App />);

      await waitFor(() => expect(connectSpy).toHaveBeenCalled());
      const topBar = getTopBar();
      const drawer = await openOverview();
      expect(within(drawer).getByText("Q2 roadmap")).toBeInTheDocument();
      expect(within(drawer).queryByText("Travel ideas")).not.toBeInTheDocument();
      expect(within(topBar).queryByTestId("topbar-new-chat-button")).not.toBeInTheDocument();
      const searchButton = within(topBar).getByTestId("topbar-search-button");

      fireEvent.click(searchButton);
      const dialog = await screen.findByRole("dialog", { name: "Search" });
      expect(dialog).toHaveClass("origin-center");
      expect(dialog.className).not.toContain("translate-x");
      expect(dialog.className).not.toContain("translate-y");
      expect(within(dialog).getByText("Q2 roadmap")).toBeInTheDocument();
      expect(within(dialog).queryByText("Travel ideas")).not.toBeInTheDocument();
      expect(within(dialog).queryByText("websocket")).not.toBeInTheDocument();
      expect(within(dialog).queryByText("#1")).not.toBeInTheDocument();

      fireEvent.change(within(dialog).getByRole("textbox", { name: "Search" }), {
        target: { value: "is:archived" },
      });
      expect(await within(dialog).findByText("Travel ideas")).toBeInTheDocument();
      expect(within(dialog).queryByText("Q2 roadmap")).not.toBeInTheDocument();

      fireEvent.change(within(dialog).getByRole("textbox", { name: "Search" }), {
        target: { value: "planning" },
      });

      expect(await within(dialog).findByText("Q2 roadmap")).toBeInTheDocument();
      expect(within(dialog).queryByText("Travel ideas")).not.toBeInTheDocument();
      expect(within(drawer).queryByText("Travel ideas")).not.toBeInTheDocument();

      fireEvent.change(within(dialog).getByRole("textbox", { name: "Search" }), {
        target: { value: "road q2" },
      });

      const result = (await within(dialog).findByText("road", { selector: "mark" })).closest("button")!;
      expect(result).toHaveTextContent("Q2 roadmap");
      expect(within(dialog).queryByText("Travel ideas")).not.toBeInTheDocument();

      fireEvent.click(result);

      await waitFor(() =>
        expect(screen.queryByRole("dialog", { name: "Search" })).not.toBeInTheDocument(),
      );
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
          preview: "Existing chat",
        },
      ];

      render(<App />);

      await waitFor(() => expect(connectSpy).toHaveBeenCalled());
      fireEvent.keyDown(window, { key: "k", metaKey: true });

      const dialog = await screen.findByRole("dialog", { name: "Search" });
      expect(within(dialog).queryByText("Global actions")).not.toBeInTheDocument();
      expect(within(dialog).getByText("Existing chat")).toBeInTheDocument();

      const textbox = within(dialog).getByRole("textbox", { name: "Search" });
      fireEvent.change(textbox, { target: { value: "missing" } });
      await waitFor(() => expect(within(dialog).queryByText("Existing chat")).not.toBeInTheDocument());

      fireEvent.change(textbox, { target: { value: "existing" } });
      expect(await within(dialog).findByRole("button", { name: /Existing chat/ })).toBeVisible();

      fireEvent.keyDown(textbox, { key: "Enter" });
      await waitFor(() =>
        expect(screen.queryByRole("dialog", { name: "Search" })).not.toBeInTheDocument(),
      );
      expect(createChatSpy).not.toHaveBeenCalled();

      // Blocks navigation shortcuts while Search dialog is open; Cmd/Ctrl+K toggles Search closed.
      fireEvent.keyDown(window, { key: "k", metaKey: true });
      expect(await screen.findByRole("dialog", { name: "Search" })).toBeInTheDocument();
      const hashBeforeShortcut = window.location.hash;
      fireEvent.keyDown(window, { key: "O", shiftKey: true, metaKey: true });
      expect(screen.getByRole("dialog", { name: "Search" })).toBeInTheDocument();
      expect(window.location.hash).toBe(hashBeforeShortcut);

      fireEvent.keyDown(window, { key: "k", metaKey: true });
      await waitFor(() =>
        expect(screen.queryByRole("dialog", { name: "Search" })).not.toBeInTheDocument(),
      );
    }

    // Blocks global shortcuts through open modal dialogs and Remote Connections management surface.
    await resetAppScenario();
    {
      requestMutationSpy.mockResolvedValue({ hosts: [], files: [], incomplete: false });
      mockFetchRoutes({
        "/api/settings": baseSettingsPayload(),
        "/api/remote-instances": { available: true, profiles: [] },
      });
      render(<App />);
      await waitFor(() => expect(connectSpy).toHaveBeenCalled());
      const topBar = getTopBar();
      fireEvent.pointerDown(await within(topBar).findByRole("button", { name: "Switch host" }), { button: 0, ctrlKey: false });
      fireEvent.click(await screen.findByRole("menuitem", { name: "Manage connections" }));
      expect(await screen.findByRole("region", { name: "Remote connections" })).toBeVisible();

      fireEvent.keyDown(window, { key: "k", ctrlKey: true });
      fireEvent.keyDown(window, { key: "1", code: "Digit1", ctrlKey: true });
      fireEvent.keyDown(window, { key: "O", shiftKey: true, ctrlKey: true });
      fireEvent.keyDown(window, { key: ",", ctrlKey: true });
      expect(screen.queryByRole("dialog", { name: "Search" })).not.toBeInTheDocument();
      expect(screen.getByRole("region", { name: "Remote connections" })).toBeVisible();

      fireEvent.click(await screen.findByRole("button", { name: "Connect to remote nanobot" }));
      fireEvent.pointerDown(screen.getByRole("button", { name: "Other ways" }), { button: 0, ctrlKey: false });
      fireEvent.click(screen.getByRole("menuitem", { name: "SSH connection" }));
      const host = await screen.findByRole("textbox", { name: "SSH address" });
      fireEvent.change(host, { target: { value: "dev@example.test" } });

      fireEvent.keyDown(window, { key: "k", ctrlKey: true });
      fireEvent.keyDown(window, { key: "1", code: "Digit1", ctrlKey: true });
      fireEvent.keyDown(window, { key: "O", shiftKey: true, ctrlKey: true });
      expect(screen.queryByRole("dialog", { name: "Search" })).not.toBeInTheDocument();
      expect(screen.getByRole("dialog", { name: "Add connection" })).toBeVisible();
      expect(host).toHaveValue("dev@example.test");
    }

    await resetAppScenario();
    {
      mockFetchRoutes({ "/api/settings": baseSettingsPayload() });
      window.history.replaceState(null, "", "#/settings?section=models");
      render(<App />);
      await act(async () => { await import("@/components/settings/SettingsView"); });
      fireEvent.click(await screen.findByRole("button", { name: "Manage providers" }));
      expect(await screen.findByRole("dialog", { name: "Manage providers" })).toBeVisible();

      fireEvent.keyDown(window, { key: "k", ctrlKey: true });
      fireEvent.keyDown(window, { key: "O", shiftKey: true, ctrlKey: true });
      fireEvent.keyDown(window, { key: "1", code: "Digit1", ctrlKey: true });
      expect(screen.queryByRole("dialog", { name: "Search" })).not.toBeInTheDocument();
      expect(screen.getByRole("dialog", { name: "Manage providers" })).toBeVisible();
      expect(window.location.hash).toBe("#/settings?section=models");
    }

    for (const [name, hash, key, code, ariaShortcut] of [
      ["Apps", "#/apps", "!", "Digit1", "Meta+Shift+1 Control+Shift+1"],
      ["Automations", "#/automations", "@", "Digit2", "Meta+Shift+2 Control+Shift+2"],
      ["Settings", "#/settings", ",", "Comma", "Meta+, Control+,"],
    ] as const) {
      await resetAppScenario();
      mockFetchRoutes({ "/api/settings": baseSettingsPayload() });
      render(<App />);
      await waitFor(() => expect(connectSpy).toHaveBeenCalled());
      const topBar = getTopBar();
      const menu = await openTopBarGlobalMenu(topBar);
      expect(within(menu).getByRole("menuitem", { name: new RegExp(`^${name}`) })).toHaveAttribute("aria-keyshortcuts", ariaShortcut);
      fireEvent.keyDown(window, { key: "Escape" });
      fireEvent.keyDown(window, { key, code, shiftKey: code !== "Comma", ctrlKey: true });
      await waitFor(() => expect(window.location.hash).toBe(hash));
    }

    for (const modifier of [{ metaKey: true }, { ctrlKey: true }]) {
      await resetAppScenario();
      scenario.mockSessions = [
        {
          key: "websocket:chat-a",
          channel: "websocket",
          chatId: "chat-a",
          createdAt: "2026-04-16T10:00:00Z",
          updatedAt: "2026-04-16T10:00:00Z",
          preview: "Existing chat",
        },
      ];

      render(<App />);

      await waitFor(() => expect(connectSpy).toHaveBeenCalled());
      fireEvent.keyDown(window, { key: "O", shiftKey: true, ...modifier });

      expect(window.location.hash).toBe("#/new");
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
          preview: "Existing chat",
        },
      ];
      window.history.replaceState(null, "", "/#/chat/websocket%3Achat-a");
      render(<App />);
      const user = userEvent.setup();
      await waitFor(() => expect(connectSpy).toHaveBeenCalled());
      const topBar = getTopBar();
      const newChatButton = await within(topBar).findByTestId("topbar-new-chat-button");
      const searchButton = within(topBar).getByTestId("topbar-search-button");
      expect(
        newChatButton.compareDocumentPosition(searchButton) &
          Node.DOCUMENT_POSITION_FOLLOWING,
      ).toBeTruthy();
      await user.hover(newChatButton);
      const tooltip = await screen.findByRole("tooltip");
      expect(tooltip).toHaveTextContent("New topic");
      expect(tooltip.querySelector("kbd")).toHaveTextContent("Ctrl+Shift+O");
      expect(newChatButton).toHaveAttribute(
        "aria-keyshortcuts",
        "Meta+Shift+O Control+Shift+O",
      );

      await user.click(newChatButton);
      const composer = await screen.findByRole("textbox", { name: "Message input" });
      await waitFor(() => expect(composer).toHaveFocus());
      expect(within(topBar).queryByTestId("topbar-new-chat-button")).not.toBeInTheDocument();
      expect(await screen.findByTestId("mission-control-view")).toBeInTheDocument();
      await user.keyboard("Hello");
      expect(composer).toHaveValue("Hello");
    }

    await resetAppScenario();
    {
      setNavigatorPlatform("MacIntel");
      scenario.mockSessions = [
        {
          key: "websocket:chat-a",
          channel: "websocket",
          chatId: "chat-a",
          createdAt: "2026-04-16T10:00:00Z",
          updatedAt: "2026-04-16T10:00:00Z",
          preview: "Existing chat",
        },
      ];
      window.history.replaceState(null, "", "/#/chat/websocket%3Achat-a");
      render(<App />);

      await waitFor(() => expect(connectSpy).toHaveBeenCalled());
      const topBar = getTopBar();

      await userEvent.setup().hover(await within(topBar).findByTestId("topbar-new-chat-button"));
      const tooltip = await screen.findByRole("tooltip");
      expect(tooltip).toHaveTextContent("New topic");
      expect(tooltip.querySelector("kbd")).toHaveTextContent("⌘⇧O");
    }

    await resetAppScenario();
    {
      scenario.mockSessions = Array.from({ length: 170 }, (_, index) => {
        const chatId = `chat-${index}`;
        return {
          key: `websocket:${chatId}`,
          channel: "websocket" as const,
          chatId,
          createdAt: new Date(Date.UTC(2026, 3, 16, 12, 0 - index)).toISOString(),
          updatedAt: new Date(Date.UTC(2026, 3, 16, 12, 0 - index)).toISOString(),
          title: index === 169 ? "Hidden target" : `Bulk chat ${index}`,
          preview: "",
        };
      });

      render(<App />);

      await waitFor(() => expect(connectSpy).toHaveBeenCalled());
      fireEvent.click(within(getTopBar()).getByTestId("topbar-search-button"));
      const dialog = await screen.findByRole("dialog", { name: "Search" });
      fireEvent.change(within(dialog).getByRole("textbox", { name: "Search" }), {
        target: { value: "hidden" },
      });
      expect(await within(dialog).findByRole("button", { name: /Hidden target/ })).toBeVisible();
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
          preview: "Existing chat",
        },
      ];

      const matchMedia = vi.fn().mockImplementation((query: string) => ({
        matches: query.includes("1024px"),
        media: query,
        onchange: null,
        addListener: vi.fn(),
        removeListener: vi.fn(),
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        dispatchEvent: vi.fn(),
      }));
      vi.stubGlobal("matchMedia", matchMedia);

      render(<App />);

      await waitFor(() => expect(connectSpy).toHaveBeenCalled());
      const topBar = getTopBar();

      const menu = await openTopBarGlobalMenu(topBar);
      fireEvent.click(within(menu).getByRole("menuitem", { name: "Switch to dark mode" }));
      expect(toggleThemeSpy).toHaveBeenCalledTimes(1);

      expect(within(topBar).queryByTestId("topbar-new-chat-button")).not.toBeInTheDocument();
      const initialDrawer = await openOverview();
      expect(within(initialDrawer).getByText("Existing chat")).toBeInTheDocument();
      fireEvent.click(within(initialDrawer).getByRole("button", { name: /^Existing chat/ }));

      fireEvent.click(await within(topBar).findByTestId("topbar-new-chat-button"));
      expect(createChatSpy).not.toHaveBeenCalled();
      expect(await screen.findByRole("heading", { level: 1, name: "New topic" })).toBeInTheDocument();
      expect(within(topBar).getByTestId("topbar-global-menu")).toBeInTheDocument();
      expect(within(topBar).queryByTestId("topbar-new-chat-button")).not.toBeInTheDocument();

      const drawer = await openOverview();
      expect(within(drawer).getByText("Existing chat")).toBeInTheDocument();
    }
  }, 30_000);
});
