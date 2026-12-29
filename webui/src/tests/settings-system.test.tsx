import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { pendingRestartSections } from "@/components/settings/restart-attribution";
import { installedMcpPresetsFromPayload } from "@/lib/mcp-preset-events";
import { SkillsCatalogSettings } from "@/components/settings/SkillsCatalogSettings";
import { ClientProvider } from "@/providers/ClientProvider";
import type { McpPresetInfo } from "@/lib/types";
import { NanobotClient } from "@/lib/nanobot-client";
import { runAutomationAction } from "@/lib/api";
import { __clearLogoFallbackCacheForTests } from "@/hooks/useLogoFallback";
import { requestMutationMock, jsonResponse, settingsPayload, renderSettingsView, selectToolType, showOnlyReadyTools, installSettingsViewTestHooks } from "@/tests/settings-test-utils";

const installedAnyGen = {
  name: "anygen",
  display_name: "AnyGen",
  category: "generation",
  description: "Generate docs, slides, websites and more via AnyGen cloud API",
  requires: "ANYGEN_API_KEY",
  source: "harness",
  entry_point: "cli-anything-anygen",
  install_supported: true,
  installed: true,
  available: true,
  status: "installed",
  logo_url: "https://www.google.com/s2/favicons?domain=anygen.io&sz=64",
  brand_color: "#111827",
  skill_installed: true,
};

const agentPlugin = {
  name: "plugin-computer-use",
  display_name: "Computer Use",
  category: "Plugin",
  description: "Control the desktop with a live preview.",
  docs_url: "",
  note: "",
  requires: "screen-recording, accessibility",
  transport: "stdio",
  install_supported: false,
  installed: true,
  configured: true,
  enabled: false,
  available: false,
  status: "disabled",
  required_fields: [],
  connection_summary: "",
  source: "agent-plugin",
} satisfies McpPresetInfo;

function selectAutomationFilter(name: string) {
  fireEvent.pointerDown(screen.getByRole("button", { name: /^Filter/ }), { button: 0, ctrlKey: false });
  fireEvent.click(screen.getByRole("menuitemradio", { name }));
}

function resetScenario() {
  cleanup();
  localStorage.removeItem("nanobot-webui.settings-preferences");
  requestMutationMock.mockReset().mockResolvedValue(settingsPayload());
  vi.stubGlobal("fetch", vi.fn(() => new Promise<Response>(() => {})));
}

describe("Settings system domains", () => {
  installSettingsViewTestHooks();

  it("leaves directly when changes are saved or clean, and manages the persistent restart toast across pages", async () => {
    const leaveSaved = vi.fn();
    renderSettingsView({
      initialSection: "runtime",
      initialSettings: { ...settingsPayload(), requires_restart: true, restart_required_sections: ["runtime"] },
      onBackToChat: leaveSaved,
    });
    expect(screen.getByText("Changes take effect after restart")).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Back to chat" }));
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(leaveSaved).toHaveBeenCalledTimes(1);
    expect(requestMutationMock).not.toHaveBeenCalled();
    resetScenario();

    const restartDirect = vi.fn();
    renderSettingsView({
      initialSection: "runtime",
      initialSettings: { ...settingsPayload(), requires_restart: true },
      onRestart: restartDirect,
    });
    fireEvent.click(screen.getByRole("button", { name: "Restart nanobot" }));
    expect(restartDirect).toHaveBeenCalledTimes(1);
    resetScenario();

    const leaveClean = vi.fn();
    renderSettingsView({ initialSection: "runtime", initialSettings: settingsPayload(), onBackToChat: leaveClean });
    fireEvent.click(screen.getByRole("button", { name: "Back to chat" }));
    expect(leaveClean).toHaveBeenCalledTimes(1);
    resetScenario();

    const onRestart = vi.fn();
    renderSettingsView({
      initialSection: "runtime",
      initialSettings: {
        ...settingsPayload(),
        requires_restart: true,
        restart_required_sections: ["runtime", "image"],
      },
      onRestart,
    });
    const sidebar = screen.getByRole("complementary");
    const restart = within(sidebar).getByRole("button", { name: "Restart" });
    for (const section of ["Capabilities", "Models", "Advanced", "System"]) {
      fireEvent.click(within(sidebar).getByRole("button", { name: section }));
      await waitFor(() => {
        expect(screen.getAllByRole("button", { name: "Restart" })).toEqual([restart]);
        expect(screen.getAllByText("Changes take effect after restart")).toHaveLength(1);
        const notice = screen.getByText("Changes take effect after restart");
        expect(notice).toBeVisible();
        expect(notice).not.toHaveClass("sr-only");
        expect(screen.getByRole("button", { name: "Restart nanobot" })).toBeVisible();
        expect(screen.getByRole("button", { name: "Later" })).toBeVisible();
      });
    }
    fireEvent.click(screen.getByRole("button", { name: "Restart nanobot" }));
    expect(onRestart).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole("button", { name: "Later" }));
    expect(screen.queryByText("Changes take effect after restart")).not.toBeInTheDocument();
    expect(restart).toBeVisible();
    expect(within(sidebar).getByRole("button", { name: "System" })).toHaveAttribute("data-restart-pending", "true");
    expect(within(sidebar).getByRole("button", { name: "Capabilities" })).toHaveAttribute("data-restart-pending", "true");
    expect(within(sidebar).getByRole("button", { name: "Advanced" })).not.toHaveAttribute("data-restart-pending");
  });

  it("marks restart-required rows upfront and retains desktop pending-restart badges after clicking Later until restart completes", async () => {
    const base = settingsPayload();
    const initial = {
      ...base,
      surface: "native" as const,
      runtime_surface: "native" as const,
      runtime_capabilities: { can_restart_engine: true, can_open_logs: true, can_export_diagnostics: true },
      runtime_config: {
        "agents.defaults.langfuse_enabled": false,
        "agents.defaults.dream.enabled": true,
        "agents.defaults.max_tool_iterations": 200,
        "tools.exec.enable": true,
        "tools.web.enable": true,
        "tools.restrict_to_workspace": false,
        "network.proxy": "http://127.0.0.1:7890",
        "gateway.host": "127.0.0.1",
        "gateway.port": 18790,
        "gateway.restart_mode": "auto",
      },
    };
    const afterToggle = {
      ...initial,
      advanced: { ...initial.advanced, webui_allow_local_service_access: false },
      requires_restart: true,
      restart_required_sections: ["runtime"],
      restart_required_reasons: ["tools.webui_allow_local_service_access"],
    };
    const afterRestart = {
      ...afterToggle,
      requires_restart: false,
      restart_required_sections: [],
      restart_required_reasons: [],
    };
    const restartEngine = vi.fn(async () => "fresh-token");
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const auth = (init?.headers as Record<string, string> | undefined)?.Authorization;
      if (String(input) === "/api/settings" && auth === "Bearer fresh-token") {
        return jsonResponse(afterRestart);
      }
      return new Promise<Response>(() => {});
    }));
    requestMutationMock.mockResolvedValueOnce(afterToggle);

    renderSettingsView({
      initialSection: "advanced",
      initialSettings: initial,
      showSidebar: true,
      onNativeEngineRestart: restartEngine,
    });

    const sidebar = screen.getByRole("complementary");
    const advancedNav = within(sidebar).getByRole("button", { name: "Advanced" });
    const systemNav = within(sidebar).getByRole("button", { name: "System" });
    const capabilitiesNav = within(sidebar).getByRole("button", { name: "Capabilities" });
    expect(advancedNav).not.toHaveAttribute("data-restart-pending");
    expect(systemNav).not.toHaveAttribute("data-restart-pending");

    const localServiceRow = screen.getByRole("switch", { name: "Local services" }).closest<HTMLElement>(".settings-row")!;
    const defaultAccessRow = screen.getByText("Default access").closest<HTMLElement>(".settings-row")!;
    const gatewayPortRow = screen.getByRole("spinbutton", { name: "Gateway port" }).closest<HTMLElement>(".settings-row")!;
    const restartModeRow = screen.getByRole("combobox", { name: "Restart mode" }).closest<HTMLElement>(".settings-row")!;
    const toolRoundsRow = screen.getByRole("spinbutton", { name: "Tool rounds" }).closest<HTMLElement>(".settings-row")!;
    const workspaceRow = screen.getByRole("switch", { name: "Workspace restriction" }).closest<HTMLElement>(".settings-row")!;
    const proxyRegion = screen.getByRole("region", { name: "Shared proxy" });

    expect(localServiceRow).toHaveAttribute("data-restart-state", "required");
    expect(within(localServiceRow).getByText("Requires restart")).toBeVisible();
    expect(gatewayPortRow).toHaveAttribute("data-restart-state", "required");
    expect(within(gatewayPortRow).getByText("Requires restart")).toBeVisible();
    expect(workspaceRow).toHaveAttribute("data-restart-state", "required");
    expect(within(proxyRegion).getByText("Requires restart")).toBeVisible();
    expect(defaultAccessRow).not.toHaveAttribute("data-restart-state");
    expect(restartModeRow).not.toHaveAttribute("data-restart-state");
    expect(toolRoundsRow).not.toHaveAttribute("data-restart-state");

    fireEvent.click(systemNav);
    const langfuseRow = screen.getByRole("switch", { name: "Allow Langfuse tracing" }).closest<HTMLElement>(".settings-row")!;
    const shellRow = screen.getByRole("switch", { name: "Shell tool" }).closest<HTMLElement>(".settings-row")!;
    expect(langfuseRow).toHaveAttribute("data-restart-state", "required");
    expect(shellRow).toHaveAttribute("data-restart-state", "required");

    fireEvent.click(capabilitiesNav);
    const memoryRow = screen.getByRole("switch", { name: "Memory consolidation" }).closest<HTMLElement>(".settings-row")!;
    const webRow = screen.getByRole("switch", { name: "Web access" }).closest<HTMLElement>(".settings-row")!;
    expect(memoryRow).toHaveAttribute("data-restart-state", "required");
    expect(webRow).not.toHaveAttribute("data-restart-state");

    fireEvent.click(advancedNav);
    fireEvent.click(screen.getByRole("switch", { name: "Local services" }));
    expect(await screen.findByText("Changes take effect after restart")).toBeVisible();

    fireEvent.click(screen.getByRole("button", { name: "Later" }));
    expect(screen.queryByText("Changes take effect after restart")).not.toBeInTheDocument();

    expect(advancedNav).toHaveAttribute("data-restart-pending", "true");
    expect(advancedNav).toHaveAccessibleDescription("Pending restart");
    expect(advancedNav.querySelector("[data-restart-pending-dot]")).not.toBeNull();
    expect(systemNav).not.toHaveAttribute("data-restart-pending");

    const updatedLocalRow = screen.getByRole("switch", { name: "Local services" }).closest<HTMLElement>(".settings-row")!;
    expect(updatedLocalRow).toHaveAttribute("data-restart-state", "pending");
    expect(within(updatedLocalRow).getByText("Pending restart")).toBeVisible();
    expect(within(updatedLocalRow).queryByText("Requires restart")).not.toBeInTheDocument();
    const unmodifiedPortRow = screen.getByRole("spinbutton", { name: "Gateway port" }).closest<HTMLElement>(".settings-row")!;
    expect(unmodifiedPortRow).toHaveAttribute("data-restart-state", "required");

    fireEvent.click(systemNav);
    expect(advancedNav).toHaveAttribute("data-restart-pending", "true");
    fireEvent.click(advancedNav);
    const returnedLocalRow = screen.getByRole("switch", { name: "Local services" }).closest<HTMLElement>(".settings-row")!;
    expect(returnedLocalRow).toHaveAttribute("data-restart-state", "pending");
    expect(within(returnedLocalRow).getByText("Pending restart")).toBeVisible();

    fireEvent.click(within(sidebar).getByRole("button", { name: "Restart" }));
    await waitFor(() => expect(restartEngine).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(advancedNav).not.toHaveAttribute("data-restart-pending"));
    expect(returnedLocalRow).toHaveAttribute("data-restart-state", "required");
    expect(within(returnedLocalRow).getByText("Requires restart")).toBeVisible();
    expect(within(returnedLocalRow).queryByText("Pending restart")).not.toBeInTheDocument();

    expect(pendingRestartSections({
      ...base,
      requires_restart: true,
      restart_required_sections: ["runtime"],
      restart_required_reasons: ["gateway.port", "agents.defaults.langfuse_enabled", "agents.defaults.dream.enabled"],
    })).toEqual(["advanced", "runtime", "capabilities"]);
    expect(pendingRestartSections({
      ...base,
      requires_restart: true,
      restart_required_sections: ["runtime"],
      restart_required_reasons: ["channel:discord"],
    })).toEqual(["channels"]);
    expect(pendingRestartSections({
      ...base,
      requires_restart: true,
      restart_required_sections: ["runtime", "image"],
      restart_required_reasons: [],
    })).toEqual(["runtime", "capabilities"]);
    expect(pendingRestartSections({
      ...base,
      requires_restart: false,
      restart_required_sections: ["runtime"],
      restart_required_reasons: ["gateway.port"],
    })).toEqual([]);
  });

  it("announces transient desktop utility failures once per action and keeps the exported path", async () => {
    const openLogs = vi.fn().mockRejectedValue(new Error("Host could not open the folder"));
    const exportDiagnostics = vi.fn().mockRejectedValueOnce(new Error("Host could not export"))
      .mockResolvedValueOnce("/diagnostics/report.zip");
    vi.stubGlobal("nanobotHost", { openLogs, exportDiagnostics });
    renderSettingsView({
      initialSection: "runtime",
      initialSettings: {
        ...settingsPayload(), surface: "native",
        runtime_capabilities: { can_restart_engine: false, can_open_logs: true, can_export_diagnostics: true },
      },
    });

    const open = screen.getByRole("button", { name: "Open" });
    for (const attempts of [1, 2]) {
      fireEvent.click(attempts === 1 ? open : screen.getByRole("button", { name: "Retry" }));
      await waitFor(() => expect(open).toBeEnabled());
      expect(openLogs).toHaveBeenCalledTimes(attempts);
      expect(screen.getByRole("alert")).toHaveTextContent("Could not open logs folder.");
      expect(screen.getAllByText("Could not open logs folder.")).toHaveLength(1);
    }

    const exportButton = screen.getByRole("button", { name: "Export" });
    fireEvent.click(exportButton);
    await waitFor(() => expect(exportButton).toBeEnabled());
    expect(screen.getAllByRole("alert").map((alert) => alert.textContent)).toContain("Could not export diagnostics.");
    expect(screen.getAllByText("Could not export diagnostics.")).toHaveLength(1);
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    await waitFor(() => expect(screen.queryByRole("alert")).not.toBeInTheDocument());
    expect(await screen.findByRole("status")).toHaveTextContent("Diagnostics exported to /diagnostics/report.zip.");
    const copyPathButton = screen.getByRole("button", { name: "Copy path" });
    expect(copyPathButton).toBeVisible();
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
    try {
      fireEvent.click(copyPathButton);
      await waitFor(() => expect(writeText).toHaveBeenCalledWith("/diagnostics/report.zip"));
    } finally {
      Reflect.deleteProperty(navigator, "clipboard");
    }
  });

  it("reports unavailable host actions via Toast and isolates Langfuse errors from channel capability errors", async () => {
    vi.stubGlobal("nanobotHost", undefined);
    renderSettingsView({
      initialSection: "runtime",
      initialSettings: {
        ...settingsPayload(), surface: "native",
        runtime_capabilities: { can_restart_engine: false, can_open_logs: true, can_export_diagnostics: true },
      },
    });
    fireEvent.click(screen.getByRole("button", { name: "Open" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("These actions are only available in the desktop app.");
    resetScenario();

    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === "/api/settings") return jsonResponse(settingsPayload());
      if (url === "/api/settings/cli-apps") return jsonResponse({ apps: [], installed_count: 0 });
      if (url === "/api/settings/mcp-presets") return jsonResponse({ presets: [], installed_count: 0 });
      if (url === "/api/settings/nanobot-features") {
        return jsonResponse({
          features: [
            {
              name: "telegram", display_name: "Telegram", type: "channel",
              enabled: false, configured: true, installed: true, ready: true, status: "not_enabled",
              install_supported: true, requires_restart: false,
            },
            {
              name: "langfuse", display_name: "Langfuse", type: "observability",
              enabled: false, configured: false, installed: false, ready: false, status: "missing_dependency",
              install_supported: true, requires_restart: true,
            },
          ],
          enabled_count: 0,
        });
      }
      return jsonResponse({});
    }));
    requestMutationMock
      .mockRejectedValueOnce(new Error("Telegram channel failed"))
      .mockRejectedValueOnce(new Error("Langfuse install failed"));
    renderSettingsView({ initialSection: "channels" });
    const telegramSwitch = await screen.findByRole("switch", { name: "Telegram channel" });
    fireEvent.click(telegramSwitch);
    await waitFor(() => expect(requestMutationMock).toHaveBeenCalledTimes(1));

    fireEvent.click(screen.getByRole("button", { name: "System" }));
    expect(await screen.findByRole("button", { name: "Install tracing support" })).toBeVisible();
    expect(screen.queryByText("Telegram channel failed")).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Install tracing support" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Langfuse install failed");
  });

  it("keeps enabled Agent Plugins out of MCP attachments and supports explicit enable and disable", async () => {
    const enabled = { ...agentPlugin, enabled: true, available: true, status: "enabled" };
    expect(installedMcpPresetsFromPayload({ presets: [enabled], installed_count: 1 })).toEqual([]);

    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === "/api/settings") return jsonResponse(settingsPayload());
      if (url === "/api/settings/cli-apps") return jsonResponse({ apps: [], installed_count: 0 });
      if (url === "/api/settings/mcp-presets") return jsonResponse({ presets: [agentPlugin], installed_count: 0 });
      return jsonResponse({});
    }));
    requestMutationMock.mockImplementation(async (action: string) => {
      const isEnabled = action.endsWith(".enable");
      return {
        presets: [{ ...agentPlugin, enabled: isEnabled, available: isEnabled, status: isEnabled ? "enabled" : "disabled" }],
        installed_count: Number(isEnabled),
      };
    });

    renderSettingsView();
    await selectToolType("Agent Plugins");
    await showOnlyReadyTools(false);
    expect(await screen.findByText("Computer Use")).toBeInTheDocument();
    expect(screen.getByText(/Control the desktop/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Computer Use" }));
    const dialog = screen.getByRole("dialog", { name: "Computer Use" });
    expect(within(dialog).getByText("Declared permissions")).toBeVisible();
    expect(within(dialog).getByText("screen-recording")).toBeVisible();
    expect(within(dialog).getByText("accessibility")).toBeVisible();
    expect(within(dialog).queryByRole("tab", { name: "Tools" })).not.toBeInTheDocument();
    expect(requestMutationMock).not.toHaveBeenCalled();
    fireEvent.click(within(dialog).getByRole("button", { name: "Enable" }));

    await waitFor(() => expect(requestMutationMock).toHaveBeenCalledWith(
      "settings.mcp.enable", { name: "plugin-computer-use" }, 20_000,
    ));
    const enabledButton = await screen.findByRole("button", { name: "Computer Use: Enabled" });
    await waitFor(() => expect(enabledButton).toBeEnabled());
    fireEvent.pointerDown(enabledButton, { button: 0, ctrlKey: false });
    fireEvent.click(await screen.findByRole("menuitem", { name: "Disable" }));

    await waitFor(() => expect(requestMutationMock).toHaveBeenCalledWith(
      "settings.mcp.disable", { name: "plugin-computer-use" }, 20_000,
    ));
    expect(await screen.findByRole("button", { name: "Enable" })).toBeInTheDocument();
  });

  it("groups CLI-managed plugins under their app and keeps orphaned managed plugins accessible", async () => {
    const managed = { ...agentPlugin, name: "plugin-cli-app-anygen", display_name: "Managed plugin", managed_by_cli: "anygen" };
    const separate = { ...agentPlugin, name: "plugin-cli-app-other", display_name: "Separate plugin", managed_by_cli: null };
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === "/api/settings/cli-apps") return jsonResponse({ apps: [installedAnyGen], installed_count: 1 });
      if (url === "/api/settings/mcp-presets") return jsonResponse({ presets: [managed, separate], installed_count: 1 });
      return jsonResponse(settingsPayload());
    }));
    requestMutationMock.mockResolvedValue({
      presets: [{ ...managed, enabled: true, status: "enabled" }, separate], installed_count: 2,
    });
    renderSettingsView({ initialSection: "apps" });

    expect(await screen.findByRole("heading", { name: "AnyGen" })).toBeVisible();
    expect(screen.queryByRole("heading", { name: "Managed plugin" })).not.toBeInTheDocument();
    await selectToolType("Agent Plugins");
    await showOnlyReadyTools(false);
    expect(screen.getByRole("heading", { name: "Separate plugin" })).toBeVisible();
    expect(screen.queryByRole("heading", { name: "Managed plugin" })).not.toBeInTheDocument();
    fireEvent.change(screen.getByPlaceholderText("Search tools"), { target: { value: "separate" } });
    expect(await screen.findByText("Separate", { selector: "mark" })).toBeVisible();
    expect(screen.getByRole("heading", { name: "Separate plugin" })).toBeVisible();
    await selectToolType("CLI Apps");
    expect(screen.queryByRole("heading", { name: "AnyGen" })).not.toBeInTheDocument();
    fireEvent.change(screen.getByPlaceholderText("Search tools"), { target: { value: "" } });
    fireEvent.click(screen.getByRole("button", { name: "Agent Plugin disabled" }));
    fireEvent.click(within(screen.getByRole("dialog", { name: "Managed plugin" })).getByRole("button", { name: "Enable" }));
    await waitFor(() => expect(requestMutationMock).toHaveBeenCalledWith(
      "settings.mcp.enable", { name: "plugin-cli-app-anygen" }, 20_000,
    ));
    await waitFor(() => expect(screen.queryByRole("button", { name: "Agent Plugin disabled" })).not.toBeInTheDocument());
    resetScenario();

    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === "/api/settings/cli-apps") return jsonResponse({ apps: [], installed_count: 1 });
      if (url === "/api/settings/mcp-presets") {
        return jsonResponse({ presets: [{ ...agentPlugin, managed_by_cli: "missing-app" }], installed_count: 0 });
      }
      return jsonResponse(settingsPayload());
    }));
    renderSettingsView({ initialSection: "apps" });
    await selectToolType("Agent Plugins");
    await showOnlyReadyTools(false);
    expect(await screen.findByRole("heading", { name: "Computer Use" })).toBeVisible();
  });

  it("applies standalone feature page framing, accessible headings, selected categories, and regular page width", () => {
    for (const initialSection of ["apps", "skills", "automations", "channels"] as const) {
      renderSettingsView({ initialSection, initialSettings: settingsPayload(), showSidebar: false });
      const page = screen.getByTestId("settings-section-transition");
      expect(page, initialSection).toHaveClass("settings-feature-page");
      expect(page, initialSection).toHaveClass("settings-breadcrumb-page");
      const heading = within(page).getByRole("heading", { level: 1 });
      expect(heading.parentElement, initialSection).toHaveClass("settings-feature-header");
      expect(heading, initialSection).not.toHaveAttribute("aria-hidden");
      if (initialSection === "skills") {
        const skills = screen.getByRole("button", { name: "Skills" });
        expect(skills).toBeVisible();
        expect(skills).toHaveAttribute("aria-pressed", "true");
      }
      resetScenario();
    }

    renderSettingsView({ initialSection: "models", initialSettings: settingsPayload() });
    expect(screen.getByTestId("settings-section-transition")).toHaveClass("settings-grid");
    expect(screen.getByTestId("settings-section-transition")).not.toHaveClass("settings-feature-page");
  });

  it("keeps standalone loading skeletons mounted on settings arrival and shows skills while settings are pending", async () => {
    for (const [initialSection, label] of [
      ["skills", "Loading skills"],
      ["apps", "Loading apps"],
      ["channels", "Loading channels"],
      ["automations", "Loading automations"],
    ] as const) {
      let resolveSettings!: (value: Response) => void;
      const pendingSettings = new Promise<Response>((resolve) => { resolveSettings = resolve; });
      vi.stubGlobal("fetch", vi.fn((input: RequestInfo | URL) => String(input) === "/api/settings"
        ? pendingSettings : new Promise<Response>(() => {})));
      renderSettingsView({ initialSection, initialSettings: null, skillsLoading: true, showSidebar: false });
      const skeleton = screen.getByRole("status", { name: label });
      expect(skeleton, initialSection).toHaveAttribute("aria-busy", "true");
      await act(async () => { resolveSettings(jsonResponse(settingsPayload())); });
      expect(screen.getByRole("status", { name: label }), initialSection).toBe(skeleton);
      resetScenario();
    }

    vi.stubGlobal("fetch", vi.fn(() => new Promise<Response>(() => {})));
    renderSettingsView({
      initialSection: "skills", initialSettings: null, showSidebar: false,
      skills: [{ name: "project-review", description: "Review a project.", source: "builtin", available: true, enabled: true }],
    });
    expect(screen.getByRole("button", { name: "Open details for project-review" })).toBeVisible();
    expect(screen.getByRole("textbox", { name: "Search installed skills" })).toBeVisible();
  });

  it("aligns Apps headings, renders rounded CLI and MCP icons with fallback, and excludes runtime dependencies", async () => {
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === "/api/settings") return jsonResponse(settingsPayload());
      if (url === "/api/settings/cli-apps") return jsonResponse({ apps: [installedAnyGen], installed_count: 1 });
      if (url === "/api/settings/mcp-presets") return jsonResponse({ presets: [], installed_count: 0 });
      return jsonResponse({});
    }));
    renderSettingsView({ initialSection: "apps", initialSettings: settingsPayload() });
    await screen.findByText("AnyGen");
    const title = screen.getByRole("heading", { name: "Tools" });
    expect(title.parentElement).toHaveClass("settings-section-heading");
    expect(title.nextElementSibling).toHaveTextContent("1");
    expect(title.nextElementSibling).toHaveClass("tabular-nums");
    for (const className of ["rounded-full", "bg-muted"]) {
      expect(title.nextElementSibling).not.toHaveClass(className);
    }

    await selectToolType("MCP");
    const mcpTitle = screen.getByRole("heading", { name: "MCP tools" });
    expect(mcpTitle.parentElement).toHaveClass("settings-section-heading");
    expect(mcpTitle.nextElementSibling).toHaveTextContent("0");
    expect(screen.getByRole("switch", { name: "Ready only" })).toBeChecked();
    expect(screen.getByText("No MCP tools available")).toBeVisible();
    expect(screen.getByText("Add a custom MCP server below")).toBeVisible();
    resetScenario();

    for (const kind of ["cli", "mcp"] as const) {
      __clearLogoFallbackCacheForTests();
      const name = kind === "cli" ? "AnyGen" : "Linear";
      const logoUrl = `/test-${kind}-logo.svg`;
      vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url === "/api/settings") return jsonResponse(settingsPayload());
        if (url === "/api/settings/cli-apps") {
          return jsonResponse({ apps: [{ ...installedAnyGen, logo_url: logoUrl }], installed_count: 1 });
        }
        if (url === "/api/settings/mcp-presets") {
          return jsonResponse({
            presets: [{
              ...agentPlugin, name: "linear", display_name: "Linear",
              source: "builtin", enabled: true, logo_url: logoUrl,
            }],
            installed_count: 1,
          });
        }
        return jsonResponse({});
      }));
      renderSettingsView({ initialSection: "apps", initialSettings: settingsPayload() });
      await screen.findByText("AnyGen");
      if (kind === "mcp") await selectToolType("MCP");
      const row = (await screen.findByText(name)).closest("article")!;
      const image = row.querySelector("img")!;
      expect(image, kind).toHaveAttribute("src", logoUrl);
      expect(image, kind).toHaveClass("h-full", "w-full", "object-contain");
      fireEvent.load(image);
      expect(image.parentElement, kind).toHaveClass("h-9", "w-9", "overflow-hidden", "rounded-[10px]");
      for (const tileClass of ["border", "bg-background", "bg-muted"]) {
        expect(image.parentElement, kind).not.toHaveClass(tileClass);
      }
      fireEvent.error(image);
      expect(row.querySelector("img"), kind).toBeNull();
      const fallback = within(row).getByText(name[0], { exact: true });
      expect(fallback, kind).toBeVisible();
      expect(fallback.closest(".h-9"), kind).toHaveClass("w-9", "rounded-[10px]");
      resetScenario();
    }

    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === "/api/settings") return jsonResponse(settingsPayload());
      if (url === "/api/settings/cli-apps") {
        return jsonResponse({ apps: [{ ...installedAnyGen, installed: false, status: "available" }], installed_count: 0 });
      }
      if (url === "/api/settings/mcp-presets") return jsonResponse({ presets: [], installed_count: 0 });
      if (url === "/api/settings/nanobot-features") {
        return jsonResponse({
          features: [{
            name: "api", display_name: "Api", type: "feature", enabled: true, installed: true,
            ready: true, status: "enabled", install_supported: true, requires_restart: true,
          }],
          enabled_count: 1,
        });
      }
      return jsonResponse({});
    }));
    renderSettingsView({ initialSection: "apps" });
    expect(await screen.findByText("AnyGen")).toBeInTheDocument();
    expect(screen.getByRole("switch", { name: "Ready only" })).not.toBeChecked();
    const filters = within(screen.getByRole("radiogroup", { name: "Tool type" }));
    expect(filters.getByRole("radio", { name: "All" })).toBeChecked();
    for (const name of ["CLI Apps", "Agent Plugins", "MCP"]) {
      expect(filters.getByRole("radio", { name })).toBeInTheDocument();
    }
  });

  it("loads skill detail bodies with retry preservation and keeps natural group labels during filtering", async () => {
    const skill = { name: "pr-review", description: "Review pull requests", source: "builtin", available: false, enabled: true };
    let finish!: (response: Response) => void;
    vi.stubGlobal("fetch", vi.fn(() => new Promise<Response>((resolve) => { finish = resolve; })));
    render(<ClientProvider client={{} as never} token="tok"><SkillsCatalogSettings skills={[skill]} /></ClientProvider>);
    fireEvent.click(screen.getByRole("button", { name: "Open details for pr-review" }));
    const detail = screen.getByRole("dialog");
    expect(within(detail).getByText("Review pull requests")).toBeVisible();
    expect(within(detail).getByRole("status", { name: "Loading skill details" })).toHaveAttribute("aria-busy", "true");
    await act(async () => finish(jsonResponse({
      ...skill, raw_markdown: "Review repository changes.",
      requirements: { bins: ["gh"], env: [], missing_bins: ["gh"], missing_env: [] },
    })));
    const toggle = within(detail).getByRole("switch");
    expect(within(detail).getByText("Skill instructions")).toBeVisible();
    let fail!: (error: Error) => void;
    vi.mocked(fetch).mockImplementationOnce(() => new Promise((_, reject) => { fail = reject; }));
    fireEvent.click(within(detail).getByRole("button", { name: "Check again" }));
    expect(within(detail).getByText("Skill instructions")).toBeVisible();
    expect(toggle).toBeDisabled();
    expect(within(detail).queryByRole("status", { name: "Loading skill details" })).not.toBeInTheDocument();
    await act(async () => fail(new Error("Read failed")));
    expect(screen.getByRole("alert")).toHaveTextContent("Could not load skill details.");
    expect(screen.getByRole("button", { name: "Retry" })).toBeVisible();
    expect(within(detail).getByText("Skill instructions")).toBeVisible();
    expect(toggle).toBeEnabled();
    resetScenario();

    render(<ClientProvider client={{} as never} token="tok">
      <SkillsCatalogSettings skills={[
        { name: "pr-review", description: "Review pull requests", source: "workspace", available: true },
        { name: "cron", description: "Schedule reminders", source: "builtin", available: true },
        { name: "team-guide", description: "Team conventions", source: "team", available: true },
      ]} />
    </ClientProvider>);
    for (const name of ["Custom", "Built-in", "Other"]) {
      const title = screen.getByRole("heading", { name });
      expect(title).toHaveClass("text-[13px]", "font-medium", "leading-5");
      for (const className of ["uppercase", "tracking-[0.08em]"]) {
        expect(title).not.toHaveClass(className);
      }
      expect(title.nextElementSibling).toHaveTextContent("1");
      expect(title.nextElementSibling).toHaveClass("leading-5");
    }
    fireEvent.change(screen.getByRole("textbox", { name: "Search installed skills" }), { target: { value: "cron" } });
    expect(screen.queryByRole("heading", { name: "Custom" })).not.toBeInTheDocument();
    expect(screen.queryByRole("heading", { name: "Other" })).not.toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "Built-in" })).toBeVisible();
    expect(screen.getByRole("button", { name: "Open details for cron" })).toBeVisible();
  });

  it("reuses the automation list after a chat action but always rechecks editable settings", async () => {
    const client = new NanobotClient({ url: "ws://example.test" });
    const job = {
      id: "daily", name: "Daily summary", enabled: true, schedule: { kind: "cron", expr: "0 9 * * *" },
      payload: { message: "Summarize the day" }, state: { next_run_at_ms: Date.now() + 60_000 },
    };
    const fetcher = vi.fn(async (url: string) => jsonResponse(url === "/api/settings" ? settingsPayload() : { jobs: [job] }));
    vi.stubGlobal("fetch", fetcher);
    const open = () => renderSettingsView({ client, initialSection: "automations", initialSettings: settingsPayload(), showSidebar: false });
    const first = open();
    expect(await screen.findByRole("button", { name: /Daily summary/ })).toBeVisible();
    first.unmount();
    const second = open();
    expect(screen.getByRole("button", { name: /Daily summary/ })).toBeVisible();
    await act(async () => {});
    second.unmount();
    client.requestMutation = vi.fn().mockResolvedValue({ jobs: [] });
    await runAutomationAction(client, "delete", "daily");
    open();
    await act(async () => {});
    expect(document.querySelector(".automation-calendar-day")).toBeVisible();
    expect(screen.queryByRole("button", { name: /Daily summary/ })).toBeNull();
    expect(fetcher.mock.calls.filter(([url]) => url === "/api/webui/automations")).toHaveLength(1);
    expect(fetcher.mock.calls.filter(([url]) => url === "/api/settings")).toHaveLength(3);
  });

  it("creates automations from the empty state, filters statuses, offers empty-filter recovery, and coalesces focus refreshes", async () => {
    const onBackToChat = vi.fn();
    const onStartAutomationChat = vi.fn().mockResolvedValue(true);
    const settings = settingsPayload();
    settings.providers = [{ name: "openai", label: "OpenAI", configured: true }];
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === "/api/settings") return jsonResponse(settings);
      if (url === "/api/webui/automations") return jsonResponse({ jobs: [] });
      return jsonResponse({});
    }));
    renderSettingsView({
      initialSection: "automations", initialSettings: settings, showSidebar: false,
      onBackToChat, onStartAutomationChat,
    });
    expect(screen.getByRole("heading", { name: "Automations" })).toBeInTheDocument();
    await waitFor(() => expect(document.querySelectorAll(".automation-calendar-day").length).toBeGreaterThanOrEqual(35));
    expect(screen.queryByText("No automations yet.")).not.toBeInTheDocument();
    const input = screen.getByRole("textbox", { name: "Describe an automation" });
    expect(input).toHaveAttribute("placeholder", "What should nanobot automate?");
    fireEvent.change(input, { target: { value: "Summarize updates every weekday at 9" } });
    fireEvent.click(screen.getByRole("button", { name: "Send message" }));
    await waitFor(() => expect(onStartAutomationChat).toHaveBeenCalledWith(
      "Summarize updates every weekday at 9", undefined, { intent: "create_automation" }, null,
    ));
    fireEvent.click(screen.getByRole("button", { name: "Back to chat" }));
    expect(onBackToChat).toHaveBeenCalledTimes(1);
    resetScenario();

    vi.stubGlobal("fetch", vi.fn(async (inputUrl: RequestInfo | URL) => {
      const url = String(inputUrl);
      if (url === "/api/settings") return jsonResponse(settingsPayload());
      if (url === "/api/webui/automations") {
        return jsonResponse({
          jobs: [{
            id: "job-1", name: "Daily summary", enabled: true,
            schedule: { kind: "cron", expr: "0 9 * * *" },
            payload: { message: "Summarize the day" },
            state: { next_run_at_ms: Date.now() + 60_000 },
          }],
        });
      }
      return jsonResponse({});
    }));
    renderSettingsView({ initialSection: "automations", initialSettings: settingsPayload(), showSidebar: false });
    expect(await screen.findByRole("button", { name: /Daily summary/ })).toBeInTheDocument();
    selectAutomationFilter("Disabled 0");
    expect(screen.queryByRole("button", { name: /Daily summary/ })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Today" })).toBeVisible();
    selectAutomationFilter("All 1");
    expect(await screen.findByRole("button", { name: /Daily summary/ })).toBeInTheDocument();
    resetScenario();

    vi.stubGlobal("fetch", vi.fn(async (inputUrl: RequestInfo | URL) => {
      if (String(inputUrl) === "/api/settings") return jsonResponse(settingsPayload());
      if (String(inputUrl) === "/api/webui/automations") {
        return jsonResponse({
          jobs: [
            {
              id: "dream", name: "dream", enabled: true, protected: true,
              schedule: { kind: "every", every_ms: 1_800_000 },
              payload: { message: "System-managed automation" }, state: { next_run_at_ms: Date.now() + 60_000 },
            },
            {
              id: "paused-job", name: "Paused reminder", enabled: false,
              schedule: { kind: "every", every_ms: 86_400_000 },
              payload: { message: "Check the repo" },
              state: { last_run_at_ms: Date.now() - 60_000, last_status: "ok" },
            },
          ],
        });
      }
      return jsonResponse({});
    }));
    renderSettingsView({ initialSection: "automations", initialSettings: settingsPayload(), showSidebar: false });
    const trigger = await screen.findByRole("button", { name: "Filter" });
    expect(screen.queryByRole("menu")).not.toBeInTheDocument();
    fireEvent.pointerDown(trigger, { button: 0, ctrlKey: false });
    const menu = screen.getByRole("menu", { name: "Filter" });
    expect(within(menu).getAllByRole("menuitemradio")).toHaveLength(4);
    expect(within(menu).getByRole("menuitemradio", { name: "All 1" })).toHaveAttribute("aria-checked", "true");
    expect(within(menu).queryByRole("menuitemradio", { name: /System/ })).not.toBeInTheDocument();
    fireEvent.click(within(menu).getByRole("menuitemradio", { name: "Disabled 1" }));
    expect(screen.getByRole("button", { name: "Filter: Disabled" })).toBeVisible();
    expect(screen.getByRole("button", { name: /Paused reminder/ })).toBeVisible();
    expect(screen.queryByRole("button", { name: /dream/ })).not.toBeInTheDocument();
    resetScenario();

    let resolveAutomations!: (response: Response) => void;
    const pendingAutomations = new Promise<Response>((resolve) => { resolveAutomations = resolve; });
    const fetchMock = vi.fn(async (inputUrl: RequestInfo | URL) => {
      const url = String(inputUrl);
      if (url === "/api/settings") return jsonResponse(settingsPayload());
      if (url === "/api/webui/automations") return pendingAutomations;
      return jsonResponse({});
    });
    vi.stubGlobal("fetch", fetchMock);
    renderSettingsView({ initialSection: "automations", initialSettings: settingsPayload(), showSidebar: false });
    await waitFor(() => {
      expect(fetchMock.mock.calls.filter(([url]) => String(url) === "/api/webui/automations")).toHaveLength(1);
    });
    window.dispatchEvent(new Event("focus"));
    window.dispatchEvent(new Event("focus"));
    expect(fetchMock.mock.calls.filter(([url]) => String(url) === "/api/webui/automations")).toHaveLength(1);
    await act(async () => {
      resolveAutomations(jsonResponse({ jobs: [] }));
      await pendingAutomations;
    });
  });

  it("previews an automation pause in the active filter and restores the task on failure", async () => {
    const job = {
      id: "daily", name: "Daily review", enabled: true, schedule: { kind: "every", every_ms: 60_000 },
      payload: { message: "Review" }, state: { next_run_at_ms: Date.now() + 60_000 }, origin: { channel: "websocket", chat_id: "demo" },
    };
    vi.stubGlobal("fetch", vi.fn(async (url: string) => jsonResponse(url === "/api/webui/automations" ? { jobs: [job] } : settingsPayload())));
    let reject!: (cause: Error) => void;
    requestMutationMock.mockImplementationOnce(() => new Promise((_resolve, fail) => { reject = fail; }));
    renderSettingsView({ initialSection: "automations", initialSettings: settingsPayload(), showSidebar: false });
    await screen.findByRole("button", { name: /Daily review/ });
    selectAutomationFilter("Active 1");
    fireEvent.click(screen.getByRole("button", { name: /Daily review/ }));
    fireEvent.pointerDown(screen.getByRole("button", { name: "More actions" }), { button: 0, ctrlKey: false });
    fireEvent.click(screen.getByRole("menuitem", { name: "Disable" }));
    expect(within(screen.getByRole("dialog")).getByRole("status")).toHaveTextContent(/saving/i);
    fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(screen.queryByRole("button", { name: /Daily review/ })).toBeNull();
    await act(async () => reject(new Error("offline")));
    expect(await screen.findByRole("button", { name: /Daily review/ })).toBeVisible();
  });

  it("refreshes plugin ownership on CLI app install, announces prompt copy failures, and caches uninstall results", async () => {
    let installed = false;
    const managed = { ...agentPlugin, name: "plugin-cli-app-anygen", display_name: "Managed plugin", enabled: true, managed_by_cli: "anygen" };
    const installFetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === "/api/settings/cli-apps") {
        return jsonResponse({ apps: [{ ...installedAnyGen, installed: false }], installed_count: 0 });
      }
      if (url === "/api/settings/mcp-presets") {
        return jsonResponse({ presets: installed ? [managed] : [], installed_count: Number(installed) });
      }
      return jsonResponse(settingsPayload());
    });
    vi.stubGlobal("fetch", installFetch);
    requestMutationMock.mockImplementation(async () => {
      installed = true;
      return { apps: [installedAnyGen], installed_count: 1 };
    });
    renderSettingsView({ initialSection: "apps" });
    fireEvent.click(await screen.findByRole("button", { name: "Install app" }));
    await waitFor(() => expect(installFetch.mock.calls.filter(([url]) => String(url) === "/api/settings/mcp-presets")).toHaveLength(2));
    const appAction = await screen.findByRole("button", { name: "App ready" });
    fireEvent.pointerDown(appAction, { button: 0, ctrlKey: false });
    fireEvent.click(await screen.findByRole("menuitem", { name: "Agent Plugin" }));
    expect(screen.getByRole("dialog", { name: "Managed plugin" })).toBeVisible();
    expect(installFetch.mock.calls.filter(([url]) => String(url) === "/api/settings/cli-apps")).toHaveLength(1);
    resetScenario();

    const writeText = vi.fn().mockRejectedValue(new Error("Clipboard blocked"));
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
    try {
      vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
        if (String(input) === "/api/settings/cli-apps") {
          return jsonResponse({ apps: [{ ...installedAnyGen, installed: false }], installed_count: 0 });
        }
        if (String(input) === "/api/settings/mcp-presets") return jsonResponse({ presets: [], installed_count: 0 });
        return jsonResponse(settingsPayload());
      }));
      requestMutationMock.mockResolvedValue({ apps: [installedAnyGen], installed_count: 1 });
      renderSettingsView({ initialSection: "apps" });
      fireEvent.click(await screen.findByRole("button", { name: "Install app" }));
      fireEvent.click(await screen.findByRole("button", { name: "Try @anygen" }));
      expect(await screen.findByRole("alert")).toHaveTextContent("Could not copy. Please try again.");
      expect(writeText).toHaveBeenCalledWith("Ask nanobot to use @anygen for this task.");
    } finally {
      Reflect.deleteProperty(navigator, "clipboard");
      resetScenario();
    }

    const uninstallFetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === "/api/settings") return jsonResponse(settingsPayload());
      if (url === "/api/settings/cli-apps") {
        return jsonResponse({ apps: [installedAnyGen], installed_count: 1, catalog_updated_at: "2026-04-18" });
      }
      if (url === "/api/settings/mcp-presets") return jsonResponse({ presets: [], installed_count: 0 });
      return { ok: false, status: 404, json: async () => ({}) } as Response;
    });
    vi.stubGlobal("fetch", uninstallFetch);
    requestMutationMock.mockResolvedValueOnce({
      apps: [{ ...installedAnyGen, installed: false, status: "available" }],
      installed_count: 0,
      catalog_updated_at: "2026-04-18",
      last_action: { ok: true, message: "Uninstalled CLI for AnyGen.", still_available: false },
    });
    const client = { requestMutation: requestMutationMock, status: "open", onStatus: () => () => {} } as never;
    renderSettingsView({ client });
    expect(await screen.findByText("AnyGen")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Uninstall app" }));
    const uninstallConfirm = await screen.findByRole("alertdialog", { name: "Uninstall AnyGen?" });
    fireEvent.click(within(uninstallConfirm).getByRole("button", { name: "Cancel" }));
    expect(requestMutationMock).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Uninstall app" }));
    fireEvent.click(within(await screen.findByRole("alertdialog", { name: "Uninstall AnyGen?" })).getByRole("button", { name: "Uninstall app" }));
    await waitFor(() =>
      expect(requestMutationMock).toHaveBeenCalledWith("settings.cli_app.uninstall", { name: "anygen" }, 20_000),
    );
    expect(await screen.findByText("Uninstalled CLI for AnyGen.")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Dismiss" }));
    cleanup();
    uninstallFetch.mockClear();
    renderSettingsView({ client, initialSettings: settingsPayload() });
    expect(screen.getByText("AnyGen")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Uninstall app" })).not.toBeInTheDocument();
    expect(uninstallFetch.mock.calls.filter(([url]) => String(url).includes("cli-apps"))).toHaveLength(0);
    resetScenario();

    let failFirst = true;
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === "/api/settings") return jsonResponse(settingsPayload());
      if (url === "/api/settings/cli-apps" || url === "/api/settings/mcp-presets") {
        if (failFirst) {
          return { ok: false, status: 500, text: async () => JSON.stringify({ detail: "Catalog service unavailable" }) } as Response;
        }
        if (url === "/api/settings/cli-apps") return jsonResponse({ apps: [installedAnyGen], installed_count: 1 });
        return jsonResponse({ presets: [], installed_count: 0 });
      }
      return jsonResponse({});
    }));
    renderSettingsView({ initialSection: "apps" });
    expect(await screen.findByRole("alert")).toHaveTextContent("Catalog service unavailable");
    expect(screen.queryByText("No tools available")).not.toBeInTheDocument();
    expect(screen.queryByText(/\{"detail":/)).not.toBeInTheDocument();
    failFirst = false;
    fireEvent.click(screen.getAllByRole("button", { name: "Retry" })[0]);
    expect(await screen.findByRole("heading", { name: "AnyGen" })).toBeVisible();
  });

  it("installs optional channel support before enabling, configuring, and disabling it", async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === "/api/settings") return jsonResponse(settingsPayload());
      if (url === "/api/settings/cli-apps") return jsonResponse({ apps: [], installed_count: 0 });
      if (url === "/api/settings/mcp-presets") return jsonResponse({ presets: [], installed_count: 0 });
      if (url === "/api/settings/nanobot-features") {
        return jsonResponse({
          features: [{
            name: "matrix", display_name: "Matrix", webui: "webui/index.ts", type: "channel",
            enabled: false, configured: true, installed: false, ready: false,
            status: "missing_dependency", install_supported: true, requires_restart: true,
          }],
          enabled_count: 0,
        });
      }
      return { ok: false, status: 404, json: async () => ({}) } as Response;
    });
    vi.stubGlobal("fetch", fetchMock);
    requestMutationMock.mockImplementation(async (action: string, values: Record<string, unknown>) => {
      if (action === "settings.feature.enable") {
        const enabled = values.install_only !== true;
        return {
          features: [{
            name: "matrix", display_name: "Matrix", webui: "webui/index.ts", type: "channel",
            enabled, running: enabled, runtime_status: enabled ? "running" : "stopped",
            configured: true, installed: true, ready: true,
            status: enabled ? "enabled" : "not_enabled", install_supported: true, requires_restart: true,
          }],
          enabled_count: enabled ? 1 : 0,
          last_action: {
            ok: true,
            message: enabled ? "Enabled channel 'matrix'" : "Installed support for channel 'matrix'",
            enabled,
          },
        };
      }
      if (action === "settings.feature.disable") {
        return {
          features: [{
            name: "matrix", display_name: "Matrix", webui: "webui/index.ts", type: "channel",
            enabled: false, installed: true, ready: false, status: "not_enabled",
            install_supported: true, requires_restart: true,
          }],
          enabled_count: 0,
          requires_restart: true,
          last_action: { ok: true, message: "Disabled channel 'matrix'", enabled: false },
        };
      }
      return settingsPayload();
    });

    renderSettingsView({ initialSection: "channels" });
    const matrixRow = await screen.findByRole("button", { name: "View Matrix settings" });
    expect(screen.queryByRole("switch", { name: "Matrix channel" })).not.toBeInTheDocument();
    fireEvent.click(matrixRow);
    const previewDialog = await screen.findByRole("dialog");
    expect(within(previewDialog).getByRole("button", { name: "Install dependencies" })).toBeEnabled();
    expect(requestMutationMock).not.toHaveBeenCalled();
    fireEvent.click(within(previewDialog).getByRole("button", { name: "Close" }));
    fireEvent.click(screen.getByRole("button", { name: "Install Matrix" }));
    const confirmDialog = await screen.findByRole("dialog", { name: "Install support for Matrix?" });
    expect(requestMutationMock).not.toHaveBeenCalled();
    fireEvent.click(within(confirmDialog).getByRole("button", { name: "Install support" }));

    await waitFor(() =>
      expect(requestMutationMock).toHaveBeenCalledWith(
        "settings.feature.enable", { name: "matrix", install_only: true }, 150_000,
      ),
    );
    const matrixToggle = await screen.findByRole("switch", { name: "Matrix channel" });
    expect(matrixToggle).toHaveAttribute("aria-checked", "false");
    expect(requestMutationMock).toHaveBeenCalledTimes(1);
    fireEvent.click(matrixToggle);

    await waitFor(() =>
      expect(requestMutationMock).toHaveBeenCalledWith("settings.feature.enable", { name: "matrix" }, 150_000),
    );
    await waitFor(() =>
      expect(screen.getByRole("switch", { name: "Matrix channel" })).toHaveAttribute("aria-checked", "true"),
    );
    expect(screen.getAllByText("On").length).toBeGreaterThan(0);

    const installedRow = screen.getByRole("button", { name: "View Matrix settings" });
    expect(installedRow).toHaveAttribute("aria-haspopup", "dialog");
    fireEvent.click(installedRow);
    expect(screen.getByLabelText("Homeserver")).toBeInTheDocument();
    expect(screen.getByLabelText("User ID")).toBeInTheDocument();
    expect(screen.getByLabelText("Device ID")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    fireEvent.click(screen.getByRole("switch", { name: "Matrix channel" }));
    await waitFor(() =>
      expect(requestMutationMock).toHaveBeenCalledWith("settings.feature.disable", { name: "matrix" }, 20_000),
    );
    await waitFor(() =>
      expect(screen.getByRole("switch", { name: "Matrix channel" })).toHaveAttribute("aria-checked", "false"),
    );
  });
});
