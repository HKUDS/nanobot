import {
  scenario, connectSpy, getTopBar, openTopBarGlobalMenu, clickTopBarMenuItem, mockFetchRoutes,
  baseSettingsPayload, resetAppScenario,
} from "./app-layout-fixture";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import App from "@/App";
import { openOverview } from "./open-overview";

describe("App layout", () => {
  it("enforces desktop settings layout, single load, attachment errors, and first-run model setup", async () => {
    {
      scenario.mockSessions = [{
        key: "websocket:chat-a",
        channel: "websocket",
        chatId: "chat-a",
        createdAt: "2026-04-16T10:00:00Z",
        updatedAt: "2026-04-16T10:00:00Z",
        preview: "First chat",
      }];
      vi.stubGlobal("matchMedia", vi.fn().mockImplementation((query: string) => ({
        matches: query.includes("1024px"), media: query, onchange: null,
        addListener: vi.fn(), removeListener: vi.fn(), addEventListener: vi.fn(),
        removeEventListener: vi.fn(), dispatchEvent: vi.fn(),
      })));
      const { container } = render(<App />);

      await waitFor(() => expect(connectSpy).toHaveBeenCalled());

      const main = container.querySelector("main");
      expect(main).toBeInTheDocument();
      expect(main).not.toHaveAttribute("style");
      const topBar = getTopBar();
      expect(topBar).toBeInTheDocument();
      await openOverview();
      expect(main).not.toHaveAttribute("style");
    }

    await resetAppScenario();
    {
      window.location.hash = "#/settings";
      mockFetchRoutes({ "/api/settings": baseSettingsPayload(), "/api/settings/usage": { days: [] } });
      render(<App />);
      await act(async () => { await import("@/components/settings/SettingsView"); });
      expect(await screen.findByRole("navigation", { name: "Settings sections" })).toBeInTheDocument();
      expect(await screen.findByText("Token usage")).toBeInTheDocument();
      const reads = () => vi.mocked(fetch).mock.calls.filter(([url]) => String(url) === "/api/settings");
      expect(reads()).toHaveLength(1);
      fireEvent.click(within(getTopBar()).getByTestId("topbar-back-to-chat"));
      await screen.findByRole("heading", { level: 1, name: "New topic" });
      expect(reads()).toHaveLength(1);
    }

    await resetAppScenario();
    {
      mockFetchRoutes({ "/api/settings": baseSettingsPayload() });
      const { container } = render(<App />);
      await act(async () => { await import("@/components/thread/ThreadShell"); });
      const composer = await screen.findByRole("textbox", { name: /^Message / });
      const topBar = getTopBar();
      fireEvent.change(composer.closest("form")!.querySelector('input[type="file"]')!, {
        target: { files: [new File([], "empty.csv", { type: "text/csv" })] },
      });
      const notice = screen.getByText("Empty files cannot be attached");
      expect(notice).toBeVisible();
      await clickTopBarMenuItem(/^Settings/, topBar);
      await act(async () => { await import("@/components/settings/SettingsView"); });

      const settingsNav = screen.getByRole("navigation", { name: "Settings sections" });
      expect(settingsNav).toBeInTheDocument();
      expect(within(topBar).getByTestId("topbar-back-to-chat")).toBeInTheDocument();
      expect(within(container.querySelector("main")!).queryByRole("button", { name: "Back to chat" })).not.toBeInTheDocument();
      expect(container.querySelectorAll("main")).toHaveLength(1);

      fireEvent.click(within(topBar).getByTestId("topbar-back-to-chat"));
      await waitFor(() => expect(notice).toBeVisible());
      fireEvent.click(within(notice.closest("[data-toast-tone]") as HTMLElement).getByRole("button", { name: "Dismiss" }));
      expect(notice).not.toBeInTheDocument();
    }

    await resetAppScenario();
    {
      const user = userEvent.setup();
      const base = baseSettingsPayload();
      mockFetchRoutes({
        "/api/settings": {
          ...base,
          agent: {
            ...base.agent,
            model: "",
            resolved_provider: "",
            has_api_key: false,
            model_preset: "",
          },
          model_presets: [],
          model_call_order: [],
        },
      });

      render(<App />);

      await waitFor(() => expect(connectSpy).toHaveBeenCalled());
      await user.click(await screen.findByRole("button", { name: "Set up model" }));

      expect(
        await screen.findByRole("navigation", { name: "Settings sections" }),
      ).toBeInTheDocument();
      expect(screen.getByRole("heading", { name: "Model presets" })).toBeInTheDocument();
      await user.click(screen.getByRole("button", { name: "Manage providers" }));
      expect(screen.getByRole("dialog", { name: "Manage providers" })).toBeInTheDocument();
      expect(screen.getByRole("button", { name: "Add provider" })).toBeInTheDocument();
      expect(screen.queryByRole("dialog", { name: "Choose model" })).not.toBeInTheDocument();
    }
  }, 20_000);

  it("opens Apps catalog and preserves focus and independent searches across sections", async () => {
    {
      scenario.mockSessions = [{ key: "websocket:chat-a", channel: "websocket", chatId: "chat-a", createdAt: null, updatedAt: null, preview: "First chat" }];
      mockFetchRoutes({
        "/api/settings": baseSettingsPayload(),
        "/api/settings/cli-apps": { apps: [], installed_count: 0 },
        "/api/settings/mcp-presets": { presets: [], installed_count: 0 },
        "/api/remote-instances": { available: true, profiles: [] },
      });
      render(<App />);

      await waitFor(() => expect(connectSpy).toHaveBeenCalled());
      const topBar = getTopBar();
      await within(topBar).findByRole("button", { name: "Switch host" });
      const menu = await openTopBarGlobalMenu(topBar);
      expect(within(menu).getByRole("menuitem", { name: /^Apps/ })).toBeInTheDocument();
      expect(within(menu).getByRole("menuitem", { name: /^Automations/ })).toBeInTheDocument();
      expect(within(menu).getByRole("menuitem", { name: /^Settings/ })).toBeInTheDocument();
      fireEvent.click(within(menu).getByRole("menuitem", { name: /^Apps/ }));
      await act(async () => { await import("@/components/settings/SettingsView"); });
      const sections = await screen.findByRole("group", { name: "Apps" });
      expect(within(sections).getAllByRole("button").map((button) => button.textContent)).toEqual(["Tools", "Skills", "Channels"]);
      expect(within(sections).getByRole("button", { name: "Tools" })).toHaveAttribute("aria-pressed", "true");
    }

    await resetAppScenario();
    {
      mockFetchRoutes({
        "/api/settings": baseSettingsPayload(),
        "/api/settings/cli-apps": { apps: [], installed_count: 0 },
        "/api/settings/mcp-presets": { presets: [], installed_count: 0 },
        "/api/settings/nanobot-features": { features: [], enabled_count: 0 },
      });
      render(<App />);
      await waitFor(() => expect(connectSpy).toHaveBeenCalled());
      const topBar = getTopBar();
      await clickTopBarMenuItem(/^Apps/, topBar);
      await act(async () => { await import("@/components/settings/SettingsView"); });
      await screen.findByRole("button", { name: "Tools", pressed: true });
      const search = screen.getByLabelText("Search tools");
      fireEvent.change(search, { target: { value: "mcp" } });
      fireEvent.click(screen.getByRole("button", { name: "Channels" }));
      expect(await screen.findByRole("searchbox", { name: "Search channels" })).toBe(search);
      expect(search).toHaveValue("");
      expect(window.location.hash).toBe("#/apps?section=channels");
      expect(within(topBar).getByRole("navigation", { name: "Breadcrumb" })).toHaveTextContent("Channels");
      expect(document.title).toBe("Apps");
      fireEvent.change(search, { target: { value: "telegram" } });
      search.focus();

      act(() => {
        window.history.replaceState(window.history.state, "", "#/apps?section=skills");
        window.dispatchEvent(new PopStateEvent("popstate"));
      });
      expect(await screen.findByLabelText("Search installed skills")).toBe(search);
      expect(search).toHaveFocus();
      expect(search).toHaveValue("");
      fireEvent.click(screen.getByRole("button", { name: "Channels" }));
      expect(await screen.findByRole("searchbox", { name: "Search channels" })).toHaveValue("telegram");
      fireEvent.click(screen.getByRole("button", { name: "Tools" }));
      expect(await screen.findByLabelText("Search tools")).toHaveValue("mcp");
    }
  }, 15_000);

  it("resets Tools Ready filter and keeps Apps navigation stable across tab transitions", async () => {
    {
      const app = {
        name: "example", display_name: "Example App", category: "productivity", description: "Example",
        requires: "", source: "catalog", entry_point: "example", install_supported: true,
        installed: true, available: true, status: "installed", skill_installed: false,
      };
      mockFetchRoutes({
        "/api/settings": baseSettingsPayload(),
        "/api/settings/cli-apps": { apps: [app], installed_count: 1 },
        "/api/settings/mcp-presets": { presets: [], installed_count: 0 },
        "/api/webui/skills": { skills: [] },
      });
      render(<App />);
      await waitFor(() => expect(connectSpy).toHaveBeenCalled());
      await clickTopBarMenuItem(/^Apps/);
      await act(async () => { await import("@/components/settings/SettingsView"); });
      expect(await screen.findByRole("heading", { name: "Example App" })).toBeInTheDocument();
      expect(screen.getByRole("switch", { name: "Ready only" })).toBeChecked();
      const types = within(screen.getByRole("radiogroup", { name: "Tool type" }));
      await userEvent.click(types.getByRole("radio", { name: "MCP" }));
      expect(types.getByRole("radio", { name: "MCP" })).toBeChecked();
      fireEvent.click(screen.getByRole("button", { name: "Skills" }));
      expect(screen.getByRole("button", { name: "Skills" })).toHaveAttribute("aria-pressed", "true");
      fireEvent.click(screen.getByRole("button", { name: "Tools" }));
      expect(await screen.findByRole("heading", { name: "Example App" })).toBeInTheDocument();
      expect(screen.getByRole("switch", { name: "Ready only" })).toBeChecked();
    }

    await resetAppScenario();
    {
      mockFetchRoutes({
        "/api/settings": baseSettingsPayload(),
        "/api/settings/cli-apps": { apps: [], installed_count: 0, catalog_updated_at: "2026-04-18" },
        "/api/settings/mcp-presets": { presets: [], installed_count: 0 },
        "/api/webui/skills": { skills: [] },
      });

      render(<App />);

      await waitFor(() => expect(connectSpy).toHaveBeenCalled());
      const topBar = getTopBar();
      await clickTopBarMenuItem(/^Apps/, topBar);

      expect(await screen.findByRole("heading", { name: "Apps" })).toBeInTheDocument();
      expect(screen.queryByText("Add tools to nanobot, then @ them in chat.")).not.toBeInTheDocument();
      expect(topBar).toBeInTheDocument();
      expect(screen.queryByRole("navigation", { name: "Settings sections" })).not.toBeInTheDocument();
      expect(within(topBar).getByRole("navigation", { name: "Breadcrumb" })).toHaveTextContent("Apps");
      expect(screen.getByTestId("settings-section-transition")).toHaveAttribute(
        "data-settings-section",
        "apps",
      );
      expect(screen.getByTestId("settings-section-transition")).toHaveClass(
        "zen-settings-section-enter",
      );
      expect(document.title).toBe("Apps");
      const sections = screen.getByRole("group", { name: "Apps" });
      fireEvent.click(within(sections).getByRole("button", { name: "Skills" }));

      expect(screen.getByRole("group", { name: "Apps" })).toBe(sections);
      expect(within(sections).getByRole("button", { name: "Skills" })).toHaveAttribute("aria-pressed", "true");
      expect(window.location.hash).toBe("#/apps?section=skills");
      expect(screen.getByRole("textbox", { name: "Search installed skills" })).toBeVisible();
      await waitFor(() => {
        expect(screen.getByTestId("settings-section-transition")).toHaveAttribute(
          "data-settings-section",
          "skills",
        );
      });
      expect(within(topBar).getByRole("navigation", { name: "Breadcrumb" })).toHaveTextContent("Skills");
      expect(document.title).toBe("Apps");
    }
  }, 15_000);
});
