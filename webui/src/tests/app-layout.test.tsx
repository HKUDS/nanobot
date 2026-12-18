import { connectSpy, mockFetchRoutes, baseSettingsPayload, resetAppScenario } from "./app-layout-fixture";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { useSessions } from "@/hooks/useSessions";
import {
  BootstrapAuthRequiredError, consumeUrlBootstrapSecret, fetchBootstrap, loadSavedSecret,
} from "@/lib/bootstrap";
import App from "@/App";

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

    // Bare `/` keeps an embedded overview skeleton while initial sessions load instead of flashing blank.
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

    // Bootstrap HTTP 500 exposes Retry, Reload page, and Sign in recovery actions.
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
      const user = userEvent.setup();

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
      const user = userEvent.setup();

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

      // Inline card entry opens the same help dialog and restores focus back to itself.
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
      const user = userEvent.setup();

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
      const user = userEvent.setup();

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
      expect(password).toHaveValue("");
      expect(password).toHaveAttribute("type", "password");
      expect(password).toHaveAttribute("aria-invalid", "true");
      expect(password).toHaveFocus();
      expect(connectSpy).not.toHaveBeenCalled();
      await user.type(password, "retry-password");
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
