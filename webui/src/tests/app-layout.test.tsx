import { connectSpy, mockFetchRoutes, baseSettingsPayload, resetAppScenario, scenario, createChatSpy, toggleThemeSpy, requestMutationSpy, getTopBar, openTopBarGlobalMenu, setNavigatorPlatform } from "./app-layout-fixture";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent, { PointerEventsCheckLevel } from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { useSessions } from "@/hooks/useSessions";
import { BootstrapAuthRequiredError, consumeUrlBootstrapSecret, fetchBootstrap, loadSavedSecret } from "@/lib/bootstrap";
import App from "@/App";
import { openOverview } from "./open-overview";

describe("App layout", () => {
  it("keeps document skeletons during bootstrap", async () => {
    for (const surface of ["skills", "apps", "channels", "automations", "settings", "chat"]) {
      await resetAppScenario();
      window.history.replaceState(null, "", `/#/${surface}`);
      vi.mocked(fetchBootstrap).mockReturnValueOnce(new Promise(() => {}));
      render(<App />);
      expect(screen.getByRole("main")).toHaveAttribute("aria-busy", "true");
      expect(screen.getByRole("main")).toHaveAttribute("data-startup-surface", surface);
      expect(screen.getByRole("status")).toHaveTextContent("Loading nanobot");
    }

    await resetAppScenario();
    {
      vi.mocked(useSessions).mockReturnValue({
        sessions: [],
        archivedKeys: [],
        archivesLoaded: false,
        loading: true,
        initialLoading: true,
        error: null,
        refresh: vi.fn().mockResolvedValue(undefined),
        createChat: vi.fn(),
        forkChat: vi.fn(),
        deleteChat: vi.fn(),
        forgetOptimisticChats: vi.fn(() => new Set<string>()),
      });
      render(<App />);
      await screen.findByTestId("workspace-top-bar");
      const main = screen.getByRole("main");
      expect(main.querySelector('[data-startup-surface="overview"][aria-busy="true"]')).not.toBeNull();
    }

    await resetAppScenario();
    {
      vi.mocked(loadSavedSecret).mockReturnValue("saved-secret");
      vi.mocked(fetchBootstrap)
        .mockRejectedValueOnce(new Error("bootstrap failed: HTTP 500"))
        .mockResolvedValueOnce({
          token: "tok",
          api_token: "api-tok",
          ws_path: "/",
          expires_in: 300,
        });
      const reload = vi.spyOn(window.location, "reload").mockImplementation(() => {});
      try {
        render(<App />);
        const alert = await screen.findByRole("alert");
        expect(alert).toHaveTextContent("Couldn't reach nanobot");
        expect(alert).toHaveTextContent("bootstrap failed: HTTP 500");

        fireEvent.click(screen.getByRole("button", { name: "Reload page" }));
        expect(reload).toHaveBeenCalledOnce();

        fireEvent.click(screen.getByRole("button", { name: "Retry" }));
        await waitFor(() => expect(fetchBootstrap).toHaveBeenCalledTimes(2));
        expect(fetchBootstrap).toHaveBeenLastCalledWith("", "saved-secret");
        await waitFor(() => expect(connectSpy).toHaveBeenCalled());
      } finally {
        reload.mockRestore();
      }
    }

    await resetAppScenario();
    {
      vi.mocked(fetchBootstrap).mockRejectedValueOnce(new Error("bootstrap failed: HTTP 500"));
      render(<App />);
      await screen.findByRole("alert");
      fireEvent.click(screen.getByRole("button", { name: "Sign in" }));
      expect(await screen.findByRole("heading", { level: 1, name: "Connect to nanobot" })).toBeInTheDocument();
    }
  });

  it("handles auth sign-in form states, language switch, help dialog, and URL bootstrapSecret", async () => {
    for (const savedPassword of ["", "stale-password"]) {
      await resetAppScenario();
      vi.mocked(loadSavedSecret).mockReturnValueOnce(savedPassword);
      vi.mocked(fetchBootstrap).mockRejectedValueOnce(
        new BootstrapAuthRequiredError("bootstrap failed: HTTP 401"),
      );

      render(<App />);

      expect(await screen.findByRole("heading", { level: 1, name: "Connect to nanobot" }))
        .toBeInTheDocument();
      const password = screen.getByLabelText("WebUI password");
      expect(password).not.toHaveAttribute("aria-describedby");
      expect(password).toHaveAttribute(
        "autocomplete",
        "current-password",
      );
      expect(password).toHaveValue("");
      expect(password).toHaveFocus();
      expect(screen.queryByRole("alert")).not.toBeInTheDocument();
      expect(fetchBootstrap).toHaveBeenCalledWith("", savedPassword);
      expect(connectSpy).not.toHaveBeenCalled();
    }

    await resetAppScenario();
    {
      vi.mocked(fetchBootstrap).mockRejectedValueOnce(
        new Error("bootstrap failed: HTTP 401"),
      );
      const user = userEvent.setup({ pointerEventsCheck: PointerEventsCheckLevel.Never });

      render(<App />);

      await user.type(await screen.findByLabelText("WebUI password"), "draft-password");
      await screen.findByRole("combobox", { name: "Change language" });
      await user.tab({ shift: true });
      await user.tab({ shift: true });
      expect(screen.getByRole("combobox", { name: "Change language" })).toHaveFocus();
      await user.keyboard("{Enter}");
      await screen.findByRole("listbox");
      await user.keyboard("{ArrowDown}{Enter}");

      expect(await screen.findByRole("heading", { name: "连接到 nanobot" }))
        .toBeInTheDocument();
      const password = screen.getByLabelText("WebUI 密码");
      expect(password).toHaveValue("draft-password");
      expect(password).toHaveAttribute("placeholder", "WebUI 密码");
      expect(screen.getByRole("button", { name: "连接" })).toBeEnabled();
      expect(document.documentElement.lang).toBe("zh-CN");
      expect(localStorage.getItem("nanobot.locale")).toBe("zh-CN");
      expect(fetchBootstrap).toHaveBeenCalledTimes(1);
      expect(connectSpy).not.toHaveBeenCalled();
    }

    await resetAppScenario();
    {
      vi.mocked(fetchBootstrap).mockRejectedValueOnce(
        new Error("bootstrap failed: HTTP 401"),
      );
      const user = userEvent.setup({ pointerEventsCheck: PointerEventsCheckLevel.Never });

      render(<App />);

      const password = await screen.findByLabelText("WebUI password");
      await user.type(password, "draft-password");
      await user.tab({ shift: true });
      const helpTitle = "Where can I find the password?";
      const [help, inlineHelp] = screen.getAllByRole("button", { name: helpTitle });
      expect(help).toHaveFocus();
      expect(inlineHelp).toBeVisible();
      expect(await screen.findByRole("tooltip")).toHaveTextContent(helpTitle);

      await user.keyboard("{Enter}");

      const dialog = await screen.findByRole("dialog", { name: helpTitle });
      expect(dialog).toHaveFocus();
      expect(screen.queryByRole("tooltip")).not.toBeInTheDocument();
      expect(dialog).toHaveTextContent("nanobot webui --no-open");
      expect(dialog).toHaveTextContent("bootstrapSecret");
      expect(dialog).toHaveTextContent("~/.nanobot/config.json");
      expect(dialog).toHaveTextContent("channels.websocket.tokenIssueSecret");
      expect(dialog).toHaveTextContent("If that value is empty, use channels.websocket.token.");

      await user.keyboard("{Escape}");

      await waitFor(() => expect(help).toHaveFocus());
      expect(dialog).not.toBeInTheDocument();
      expect(password).toHaveValue("draft-password");
      expect(fetchBootstrap).toHaveBeenCalledTimes(1);

      await user.click(inlineHelp);
      const inlineDialog = await screen.findByRole("dialog", { name: helpTitle });
      expect(inlineDialog).toHaveTextContent("nanobot webui --no-open");
      await user.keyboard("{Escape}");
      await waitFor(() => expect(inlineHelp).toHaveFocus());
    }

    await resetAppScenario();
    {
      const actualBootstrap = await vi.importActual<typeof import("@/lib/bootstrap")>("@/lib/bootstrap");
      vi.mocked(consumeUrlBootstrapSecret).mockImplementation(actualBootstrap.consumeUrlBootstrapSecret);
      try {
        vi.mocked(fetchBootstrap)
          .mockRejectedValueOnce(new BootstrapAuthRequiredError("bootstrap failed: HTTP 401"))
          .mockResolvedValueOnce({
            ws_path: "/ws",
            token: "tok",
            api_token: "api-tok",
            model_name: "openai/gpt-4o",
          });
        mockFetchRoutes({
          "/api/settings": baseSettingsPayload(),
          "/api/workspaces": {
            default_scope: { project_path: "/tmp/ws", access_mode: "default" },
            controls: { can_browse: false, can_switch: false, favorite_projects: [] },
          },
          "/api/skills": { skills: [] },
          "/api/commands": { commands: [] },
          "/api/sessions": { sessions: [], archived_keys: [] },
        });

        render(<App />);
        expect(await screen.findByLabelText("WebUI password")).toBeInTheDocument();

        act(() => {
          window.history.replaceState(null, "", "/#/?bootstrapSecret=terminal-secret");
          window.dispatchEvent(new HashChangeEvent("hashchange"));
        });

        await waitFor(() => {
          expect(fetchBootstrap).toHaveBeenLastCalledWith("", "terminal-secret");
        });
        expect(window.location.hash).toBe("#/");
        expect(window.location.href).not.toContain("terminal-secret");
        await waitFor(() => {
          expect(screen.queryByLabelText("WebUI password")).not.toBeInTheDocument();
        });
      } finally {
        vi.mocked(consumeUrlBootstrapSecret).mockImplementation(() => "");
      }
    }
  }, 20_000);

  it("validates auth password visibility, empty input, submission lifecycle, and persistent errors", async () => {
    {
      vi.mocked(fetchBootstrap).mockRejectedValueOnce(
        new Error("bootstrap failed: HTTP 401"),
      );
      const user = userEvent.setup({ pointerEventsCheck: PointerEventsCheckLevel.Never });

      render(<App />);

      const password = await screen.findByLabelText("WebUI password");
      await user.type(password, "correct horse battery staple");
      expect(password).toHaveAttribute("type", "password");

      await user.click(screen.getByRole("button", { name: "Show password" }));

      expect(password).toHaveAttribute("type", "text");
      expect(password).toHaveValue("correct horse battery staple");
      const hidePassword = screen.getByRole("button", { name: "Hide password" });
      expect(hidePassword).toHaveFocus();

      await user.click(hidePassword);

      expect(password).toHaveAttribute("type", "password");
      expect(password).toHaveValue("correct horse battery staple");
      expect(screen.getByRole("button", { name: "Show password" })).toHaveFocus();
    }

    await resetAppScenario();
    {
      vi.mocked(fetchBootstrap).mockRejectedValue(
        new Error("bootstrap failed: HTTP 401"),
      );

      render(<App />);

      const password = await screen.findByLabelText("WebUI password");
      const connect = screen.getByRole("button", { name: "Connect" });
      expect(connect).toBeEnabled();
      fireEvent.click(connect);

      expect(await screen.findByRole("alert")).toHaveTextContent(
        "Enter password",
      );
      expect(password).toHaveAttribute("aria-invalid", "true");
      expect(password).toHaveAccessibleDescription("Enter password");
      expect(password).toHaveFocus();
      fireEvent.change(password, { target: { value: "   " } });
      fireEvent.click(connect);
      expect(password).toHaveValue("");
      expect(password).toHaveAccessibleDescription("Enter password");
      expect(fetchBootstrap).toHaveBeenCalledTimes(1);
    }

    await resetAppScenario();
    {
      let rejectAttempt!: (error: Error) => void;
      vi.mocked(fetchBootstrap)
        .mockRejectedValueOnce(new Error("bootstrap failed: HTTP 401"))
        .mockReturnValueOnce(new Promise((_, reject) => { rejectAttempt = reject; }));
      const user = userEvent.setup({ pointerEventsCheck: PointerEventsCheckLevel.Never });

      render(<App />);

      const password = await screen.findByLabelText("WebUI password");
      const submit = screen.getByRole("button", { name: "Connect" });
      await user.type(password, "wrong-password");
      await user.click(screen.getByRole("button", { name: "Show password" }));
      await user.click(submit);

      expect(screen.getByLabelText("WebUI password")).toBe(password);
      expect(submit).toBeDisabled();
      expect(submit).toHaveAttribute("aria-busy", "true");
      expect(password).toHaveAttribute("readonly");
      expect(fetchBootstrap).toHaveBeenCalledTimes(2);
      expect(fetchBootstrap).toHaveBeenLastCalledWith("", "wrong-password");

      await act(async () => rejectAttempt(new Error("bootstrap failed: HTTP 401")));

      expect(screen.getByRole("alert")).toHaveTextContent("Incorrect password");
      expect(screen.getByLabelText("WebUI password")).toBe(password);
      expect(submit).toBeEnabled();
      expect(password).toHaveAccessibleDescription("Incorrect password");
      expect(password).toHaveValue("wrong-password");
      expect(password).toHaveAttribute("type", "password");
      expect(password).toHaveAttribute("aria-invalid", "true");
      expect(password).toHaveFocus();
      expect((password as HTMLInputElement).selectionStart).toBe(0);
      expect((password as HTMLInputElement).selectionEnd).toBe("wrong-password".length);
      expect(connectSpy).not.toHaveBeenCalled();
      await user.keyboard("retry-password");
      expect(password).toHaveValue("retry-password");
      expect(password).not.toHaveAccessibleDescription();
      expect(password).not.toHaveAttribute("aria-invalid");
      expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    }

    await resetAppScenario();
    {
      vi.mocked(fetchBootstrap).mockRejectedValue(
        new Error("bootstrap failed: HTTP 401"),
      );
      render(<App />);
      const password = await screen.findByLabelText("WebUI password");
      vi.useFakeTimers();
      try {
        fireEvent.click(screen.getByRole("button", { name: "Connect" }));
        act(() => vi.advanceTimersByTime(5_000));
        expect(screen.getByRole("alert")).toHaveTextContent("Enter password");
        expect(password).toHaveAccessibleDescription("Enter password");
        expect(password).toHaveFocus();

        await act(async () => {
          fireEvent.change(password, { target: { value: "wrong-password" } });
          fireEvent.click(screen.getByRole("button", { name: "Connect" }));
        });
        const retryPassword = screen.getByLabelText("WebUI password");
        act(() => vi.advanceTimersByTime(5_000));
        expect(screen.getByRole("alert")).toHaveTextContent("Incorrect password");
        expect(retryPassword).toHaveAccessibleDescription("Incorrect password");
        expect(retryPassword).toHaveAttribute("aria-invalid", "true");
        expect(retryPassword).toHaveFocus();
      } finally {
        vi.useRealTimers();
      }
    }
  }, 20_000);
});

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

      fireEvent.change(within(dialog).getByRole("combobox", { name: "Search" }), {
        target: { value: "is:archived" },
      });
      expect(await within(dialog).findByText("Travel ideas")).toBeInTheDocument();
      expect(within(dialog).queryByText("Q2 roadmap")).not.toBeInTheDocument();

      fireEvent.change(within(dialog).getByRole("combobox", { name: "Search" }), {
        target: { value: "planning" },
      });

      expect(await within(dialog).findByText("Q2 roadmap")).toBeInTheDocument();
      expect(within(dialog).queryByText("Travel ideas")).not.toBeInTheDocument();
      expect(within(drawer).queryByText("Travel ideas")).not.toBeInTheDocument();

      fireEvent.change(within(dialog).getByRole("combobox", { name: "Search" }), {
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
      expect(within(dialog).getByText("Existing chat")).toBeInTheDocument();

      const textbox = within(dialog).getByRole("combobox", { name: "Search" });
      fireEvent.change(textbox, { target: { value: "missing" } });
      await waitFor(() => expect(within(dialog).queryByText("Existing chat")).not.toBeInTheDocument());

      fireEvent.change(textbox, { target: { value: "existing" } });
      expect(await within(dialog).findByRole("option", { name: /Existing chat/ })).toBeVisible();

      fireEvent.keyDown(textbox, { key: "Enter" });
      await waitFor(() =>
        expect(screen.queryByRole("dialog", { name: "Search" })).not.toBeInTheDocument(),
      );
      expect(createChatSpy).not.toHaveBeenCalled();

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
      const user = userEvent.setup({ pointerEventsCheck: PointerEventsCheckLevel.Never });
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

      await userEvent.setup({ pointerEventsCheck: PointerEventsCheckLevel.Never }).hover(await within(topBar).findByTestId("topbar-new-chat-button"));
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
      fireEvent.change(within(dialog).getByRole("combobox", { name: "Search" }), {
        target: { value: "hidden" },
      });
      expect(await within(dialog).findByRole("option", { name: /Hidden target/ })).toBeVisible();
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

  it("suppresses the CLI WebUI update notice inside managed desktop windows", async () => {
    const originalUserAgent = Object.getOwnPropertyDescriptor(window.navigator, "userAgent");
    const setUserAgent = (value: string) => {
      Object.defineProperty(window.navigator, "userAgent", { configurable: true, value });
    };
    const updateRoutes = {
      "/api/settings": baseSettingsPayload(),
      "/api/settings/version-check": {
        updateAvailable: { currentVersion: "0.3.5", latestVersion: "0.3.6" },
        installation_method: "uv",
      },
    };

    try {
      setUserAgent("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/135.0.0.0 Safari/537.36");
      mockFetchRoutes(updateRoutes);
      window.history.replaceState(null, "", "/#/settings?section=about");
      render(<App />);
      await act(async () => { await import("@/components/settings/SettingsView"); });
      expect(await screen.findByText("v0.3.6")).toBeInTheDocument();
      expect(within(getTopBar()).getByRole("button", { name: /Update available v0\.3\.6/ })).toBeVisible();

      for (const ua of [
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 nanobot-window/overlay",
        "Mozilla/5.0 (Macintosh; Intel Mac OS X 14_0) AppleWebKit/605.1.15 nanobot-window/overlay-left",
      ]) {
        await resetAppScenario();
        setUserAgent(ua);
        mockFetchRoutes(updateRoutes);
        window.history.replaceState(null, "", "/#/settings?section=about");
        render(<App />);
        await act(async () => { await import("@/components/settings/SettingsView"); });
        expect(await screen.findByText("v0.3.6")).toBeInTheDocument();
        expect(within(getTopBar()).queryByRole("button", { name: /Update available/ })).not.toBeInTheDocument();
      }
    } finally {
      if (originalUserAgent) Object.defineProperty(window.navigator, "userAgent", originalUserAgent);
      else Reflect.deleteProperty(window.navigator, "userAgent");
    }
  }, 20_000);
});
