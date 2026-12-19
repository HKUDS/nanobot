import {
  connectSpy, requestMutationSpy, getTopBar, clickTopBarMenuItem, mockFetchRoutes,
  baseSettingsPayload, resetAppScenario,
} from "./app-layout-fixture";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { fetchBootstrap } from "@/lib/bootstrap";
import App from "@/App";

describe("App layout", () => {
  it("manages remote connections, deep links, top-bar exit, and mobile host switching", async () => {
    {
      requestMutationSpy.mockResolvedValue({ hosts: [], files: [], incomplete: false });
      mockFetchRoutes({
        "/api/settings": baseSettingsPayload(),
        "/api/remote-instances": { available: true, profiles: [] },
      });
      render(<App />);
      await waitFor(() => expect(connectSpy).toHaveBeenCalled());
      const topBar = getTopBar();
      const originalHash = window.location.hash;
      const originalTitle = document.title;
      expect(within(topBar).queryByRole("button", { name: "Remote connections" })).not.toBeInTheDocument();
      fireEvent.pointerDown(await within(topBar).findByRole("button", { name: "Switch host" }), { button: 0, ctrlKey: false });
      fireEvent.click(await screen.findByRole("menuitem", { name: "Manage connections" }));
      expect(await screen.findByRole("heading", { name: "Remote connections" })).toBeVisible();
      expect(screen.getByRole("main")).toContainElement(screen.getByRole("region", { name: "Remote connections" }));
      expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
      expect(topBar).toBeVisible();
      fireEvent.click(await screen.findByRole("button", { name: "Connect to remote nanobot" }));
      fireEvent.pointerDown(screen.getByRole("button", { name: "Other ways" }), { button: 0, ctrlKey: false });
      fireEvent.click(screen.getByRole("menuitem", { name: "SSH connection" }));
      const host = await screen.findByRole("textbox", { name: "SSH address" });
      expect(screen.getByRole("dialog", { name: "Add connection" })).toContainElement(host);
      expect(window.location.hash).toBe(originalHash);
      expect(document.title).toBe(originalTitle);
      fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
      fireEvent.click(within(topBar).getByTestId("topbar-new-chat-button"));
      expect(window.location.hash).toBe("#/new");
      expect(screen.queryByRole("textbox", { name: "SSH address" })).not.toBeInTheDocument();
      act(() => {
        window.history.replaceState(null, "", "#/remote");
        window.dispatchEvent(new PopStateEvent("popstate"));
      });
      expect(await screen.findByRole("button", { name: "Connect to remote nanobot" })).toBeVisible();
      expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
      expect(within(topBar).queryByRole("button", { name: "Remote connections" })).not.toBeInTheDocument();
    }

    await resetAppScenario();
    {
      mockFetchRoutes({
        "/api/settings": baseSettingsPayload(),
        "/api/remote-instances": { available: true, profiles: [] },
      });
      render(<App />);
      const topBar = await screen.findByTestId("workspace-top-bar");
      await clickTopBarMenuItem(/^Settings/, topBar);
      const switchView = await within(topBar).findByRole("button", { name: "Switch view" });
      fireEvent.pointerDown(switchView, { button: 0, ctrlKey: false });
      fireEvent.click(await screen.findByRole("menuitem", { name: "Remote connections" }));
      expect(await screen.findByRole("region", { name: "Remote connections" })).toBeVisible();
      expect(within(topBar).getByRole("navigation", { name: "Breadcrumb" })).toHaveTextContent("Remote connections");
      fireEvent.pointerDown(switchView, { button: 0, ctrlKey: false });
      expect(screen.getByRole("menuitem", { name: "Remote connections" })).toHaveAttribute("aria-current", "page");
      fireEvent.click(screen.getByRole("menuitem", { name: "Apps" }));
      expect(await screen.findByRole("heading", { name: "Apps" }, { timeout: 4000 })).toBeInTheDocument();
      expect(within(topBar).getByRole("navigation", { name: "Breadcrumb" })).toHaveTextContent("Apps");
      expect(screen.queryByRole("region", { name: "Remote connections" })).not.toBeInTheDocument();
      expect(window.location.hash).toBe("#/apps");
    }

    await resetAppScenario();
    {
      const user = userEvent.setup();
      requestMutationSpy.mockResolvedValue({ hosts: [], files: [], incomplete: false });
      vi.stubGlobal("matchMedia", vi.fn().mockImplementation((query: string) => ({
        matches: !query.includes("1024px"), media: query, onchange: null,
        addListener: vi.fn(), removeListener: vi.fn(), addEventListener: vi.fn(),
        removeEventListener: vi.fn(), dispatchEvent: vi.fn(),
      })));
      mockFetchRoutes({
        "/api/settings": baseSettingsPayload(),
        "/api/remote-instances": { available: true, profiles: [] },
      });
      render(<App />);
      await waitFor(() => expect(connectSpy).toHaveBeenCalled());
      const topBar = getTopBar();
      fireEvent.pointerDown(within(topBar).getAllByRole("button", { name: "Switch host" })[0], { button: 0, ctrlKey: false });
      fireEvent.click(await screen.findByRole("menuitem", { name: "Manage connections" }));
      expect(screen.getByRole("main")).toContainElement(screen.getByRole("region", { name: "Remote connections" }));
      expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
      expect(await screen.findByRole("heading", { name: "Remote connections" })).toBeVisible();
      expect(window.location.hash).not.toBe("#/remote");
      expect(screen.queryByRole("button", { name: "Remote connections" })).not.toBeInTheDocument();
      await user.click(screen.getByRole("button", { name: "Connect to remote nanobot" }));
      expect(await screen.findByRole("dialog", { name: "Connect to remote nanobot" })).toBeVisible();
    }

    await resetAppScenario();
    {
      const user = userEvent.setup();
      vi.stubGlobal("matchMedia", vi.fn().mockImplementation((query: string) => ({
        matches: !query.includes("1024px"), media: query, onchange: null,
        addListener: vi.fn(), removeListener: vi.fn(), addEventListener: vi.fn(),
        removeEventListener: vi.fn(), dispatchEvent: vi.fn(),
      })));
      const profile = { id: "3b968d52-081d-4898-9970-ff0a1fc93817", name: "Team server",
        host: "team", port: null, ssh_config: "", identity_file: "",
        config_path: "~/.nanobot/config.json", runtime_user: "", connected: false };
      requestMutationSpy.mockResolvedValue({ ...profile, hostname: "team-host", gateway_id: "remote-gateway",
        url: "http://127.0.0.1:23456/#/?bootstrapSecret=test-only" });
      mockFetchRoutes({
        "/api/settings": baseSettingsPayload(),
        "/api/remote-instances": { available: true, profiles: [profile] },
      });
      render(<App />);
      await waitFor(() => expect(connectSpy).toHaveBeenCalled());
      const topBar = getTopBar();
      await user.click(within(topBar).getAllByRole("button", { name: "Switch host" })[0]);
      await user.click(await screen.findByRole("menuitem", { name: "Team server team" }));
      const frame = await screen.findByTitle("nanobot on Team server");
      fireEvent.load(frame);
      await waitFor(() => expect(document.body.style.pointerEvents).not.toBe("none"));
      expect(frame).toBeVisible();
    }

    await resetAppScenario();
    {
      requestMutationSpy.mockResolvedValue({ hosts: [], files: [], incomplete: false });
      window.history.replaceState(null, "", "#/remote");
      mockFetchRoutes({
        "/api/settings": baseSettingsPayload(),
        "/api/remote-instances": { available: true, profiles: [] },
      });
      render(<App />);
      expect(await screen.findByRole("button", { name: "Connect to remote nanobot" })).toBeVisible();
      expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
      expect(getTopBar()).toBeVisible();
      expect(screen.queryByRole("navigation", { name: "Settings sections" })).not.toBeInTheDocument();
      expect(window.location.hash).toBe("#/remote");
    }
  }, 25_000);

  it("applies native host chrome from bootstrap or host bridge overrides", async () => {
    {
      vi.mocked(fetchBootstrap).mockResolvedValue({
        token: "tok",
        api_token: "api-tok",
        ws_path: "/",
        expires_in: 300,
        runtime_surface: "native",
      });
      mockFetchRoutes({ "/api/settings": baseSettingsPayload() });

      render(<App />);

      await waitFor(() => expect(connectSpy).toHaveBeenCalled());
      const topBar = getTopBar();
      expect(topBar).toHaveClass("host-drag-region");
      expect(document.documentElement).toHaveClass("native-host");

      await clickTopBarMenuItem(/^Settings/, topBar);
      const settingsNav = await screen.findByRole("navigation", { name: "Settings sections" });
      expect(settingsNav.closest("aside")).not.toHaveClass("pt-[4.25rem]");
    }

    await resetAppScenario();
    {
      Reflect.set(window, "nanobotHost", { getRuntimeInfo: vi.fn() });
      vi.mocked(fetchBootstrap).mockResolvedValue({
        token: "tok",
        api_token: "api-tok",
        ws_path: "/",
        expires_in: 300,
        runtime_surface: "browser",
      });
      mockFetchRoutes({
        "/api/settings": {
          ...baseSettingsPayload(),
          surface: "browser",
          runtime_surface: "browser",
        },
      });

      render(<App />);

      await waitFor(() => expect(connectSpy).toHaveBeenCalled());
      await waitFor(() => {
        expect(getTopBar()).toHaveClass("host-drag-region");
      });
      expect(document.documentElement).toHaveClass("native-host");
    }
  });
});
