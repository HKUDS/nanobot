import { act, cleanup, fireEvent, screen, render, waitFor, within } from "@testing-library/react";
import { describe, expect, it, vi, onTestFinished, beforeEach } from "vitest";
import type { CliAppInfo, McpPresetInfo, NanobotFeatureInfo, ProviderModelsPayload } from "@/lib/types";
import type { NanobotClient } from "@/lib/nanobot-client";
import { invalidateToolsCatalog, TOOLS_CATALOG_TTL_MS } from "@/lib/tools-catalog-cache";
import { CLI_APPS_REFRESH_RETRY_MS } from "@/components/settings/system/AppsSettings";
import { installSettingsViewTestHooks, jsonResponse, renderSettingsView, selectToolType, showOnlyReadyTools, settingsPayload, openPopover, requestMutationMock } from "@/tests/settings-test-utils";
import i18n from "@/i18n";
import { AgentPluginDialog } from "@/components/settings/system/AgentPluginDialog";
import * as clipboard from "@/lib/clipboard";
import { ModelIdPicker } from "@/components/settings/shared/ModelControls";
import en from "@/i18n/locales/en/common.json";
import zhCN from "@/i18n/locales/zh-CN/common.json";

describe("catalog-loading", () => {
  function deferred<T>() {
    let resolve!: (value: T) => void;
    const promise = new Promise<T>((res) => { resolve = res; });
    return { promise, resolve };
  }

  const app: CliAppInfo = {
    name: "anygen", display_name: "AnyGen", category: "generation",
    description: "Generate documents.", requires: "ANYGEN_API_KEY", source: "harness",
    entry_point: "cli-anything-anygen", install_supported: true, installed: true,
    available: true, status: "installed", skill_installed: true,
  };
  const plugin: McpPresetInfo = {
    name: "plugin-computer-use", display_name: "Computer Use", category: "Plugin",
    description: "Control the desktop.", requires: "accessibility", transport: "stdio",
    install_supported: false, installed: true, configured: true, enabled: false,
    available: false, status: "disabled", required_fields: [], source: "agent-plugin",
    docs_url: "", note: "", connection_summary: "",
  };
  const channel: NanobotFeatureInfo = {
    name: "discord", display_name: "Discord", type: "channel", installed: true,
    configured: false, enabled: false, ready: false, status: "not_enabled",
    install_supported: true, requires_restart: false,
  };

  describe("catalog loading", () => {
    installSettingsViewTestHooks();

    it("reuses both catalogs after leaving settings and keeps expired rows visible during refresh", async () => {
      const client = { status: "open", onStatus: () => () => {} } as unknown as NanobotClient;
      const cli = deferred<Response>();
      const mcp = deferred<Response>();
      let refresh = false;
      const fetch = vi.fn((input: RequestInfo | URL) => {
        const url = String(input);
        if (url === "/api/settings/cli-apps") return refresh ? cli.promise : Promise.resolve(jsonResponse({ apps: [app], installed_count: 1 }));
        if (url === "/api/settings/mcp-presets") return refresh ? mcp.promise : Promise.resolve(jsonResponse({ presets: [plugin], installed_count: 1 }));
        return Promise.resolve(jsonResponse(settingsPayload()));
      });
      vi.stubGlobal("fetch", fetch);
      renderSettingsView({ client, initialSettings: settingsPayload() });
      await act(async () => {});
      cleanup();
      fetch.mockClear();
      renderSettingsView({ client, initialSettings: settingsPayload() });
      await selectToolType("CLI Apps");
      expect(screen.getByRole("heading", { name: "AnyGen" })).toBeInTheDocument();
      await selectToolType("Agent Plugins");
      await showOnlyReadyTools(false);
      expect(screen.getByRole("heading", { name: "Computer Use" })).toBeInTheDocument();
      expect(screen.queryByRole("status", { name: "Loading apps" })).not.toBeInTheDocument();
      expect(fetch.mock.calls.filter(([url]) => String(url).match(/cli-apps|mcp-presets/))).toHaveLength(0);
      cleanup();
      refresh = true;
      const now = vi.spyOn(Date, "now").mockReturnValue(Date.now() + TOOLS_CATALOG_TTL_MS + 1);
      try {
        renderSettingsView({ client, initialSettings: settingsPayload() });
        await selectToolType("CLI Apps");
        expect(screen.getByRole("heading", { name: "AnyGen" })).toBeInTheDocument();
        await selectToolType("Agent Plugins");
        await showOnlyReadyTools(false);
        expect(screen.getByRole("heading", { name: "Computer Use" })).toBeInTheDocument();
        expect(screen.queryByRole("status", { name: "Loading apps" })).not.toBeInTheDocument();
        expect(fetch.mock.calls.filter(([url]) => String(url).match(/cli-apps|mcp-presets/))).toHaveLength(2);
        await act(async () => {
          cli.resolve(jsonResponse({ apps: [{ ...app, display_name: "Updated app" }], installed_count: 1 }));
          mcp.resolve(jsonResponse({ presets: [{ ...plugin, display_name: "Updated plugin" }], installed_count: 1 }));
        });
        expect(screen.getByRole("heading", { name: "Updated plugin" })).toBeInTheDocument();
        await selectToolType("CLI Apps");
        expect(screen.getByRole("heading", { name: "Updated app" })).toBeInTheDocument();
      } finally {
        now.mockRestore();
      }
    });

    it("refreshes an invalidated initial read immediately and ignores its superseded response", async () => {
      const client = { status: "open", onStatus: () => () => {} } as unknown as NanobotClient;
      const old = deferred<Response>();
      let reads = 0;
      vi.stubGlobal("fetch", vi.fn((input: RequestInfo | URL) => {
        if (String(input) === "/api/settings") return Promise.resolve(jsonResponse(settingsPayload()));
        if (String(input) === "/api/settings/cli-apps") {
          reads++;
          return reads === 1 ? old.promise : Promise.resolve(jsonResponse({ apps: [app], installed_count: 1 }));
        }
        return Promise.resolve(jsonResponse({ presets: [], installed_count: 0 }));
      }));
      renderSettingsView({ client, initialSettings: settingsPayload() });
      await act(async () => { invalidateToolsCatalog(client); });
      expect(reads).toBe(2);
      expect(screen.getByRole("heading", { name: "AnyGen" })).toBeInTheDocument();
      await act(async () => { old.resolve(jsonResponse({ apps: [], installed_count: 0 })); });
      expect(screen.getByRole("heading", { name: "AnyGen" })).toBeInTheDocument();
    });

    it("resumes a pending CLI catalog refresh after remount", async () => {
      vi.useFakeTimers();
      const client = { status: "open", onStatus: () => () => {} } as unknown as NanobotClient;
      let reads = 0;
      vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
        if (String(input) === "/api/settings") return jsonResponse(settingsPayload());
        if (String(input) === "/api/settings/cli-apps") {
          reads++;
          return jsonResponse({ apps: [{ ...app, display_name: reads === 1 ? "AnyGen" : "Refreshed app" }], installed_count: 1, catalog_refresh_pending: reads === 1 });
        }
        return jsonResponse({ presets: [], installed_count: 0 });
      }));
      renderSettingsView({ client, initialSettings: settingsPayload() });
      await act(async () => {});
      cleanup();
      renderSettingsView({ client, initialSettings: settingsPayload() });
      expect(screen.getByRole("heading", { name: "AnyGen" })).toBeInTheDocument();
      expect(reads).toBe(1);
      await act(async () => { await vi.advanceTimersByTimeAsync(CLI_APPS_REFRESH_RETRY_MS); });
      expect(reads).toBe(2);
      expect(screen.getByRole("heading", { name: "Refreshed app" })).toBeInTheDocument();
    });

    it("replaces the initial placeholders with ready MCP tools before CLI apps arrive", async () => {
      const cli = deferred<Response>();
      const mcp = deferred<Response>();
      vi.stubGlobal("fetch", vi.fn((input: RequestInfo | URL) => {
        const url = String(input);
        if (url === "/api/settings/cli-apps") return cli.promise;
        if (url === "/api/settings/mcp-presets") return mcp.promise;
        return Promise.resolve(jsonResponse(settingsPayload()));
      }));
      renderSettingsView({ initialSettings: settingsPayload() });
      expect(screen.getByRole("status", { name: "Loading apps" })).toHaveAttribute("aria-busy", "true");

      const linear: McpPresetInfo = {
        name: "linear", display_name: "Linear", category: "Workflow", description: "Track issues.",
        transport: "streamableHttp", install_supported: true, installed: true, configured: true,
        available: true, status: "configured", runtime_status: "connected", required_fields: [],
        docs_url: "", note: "", requires: "", connection_summary: "",
      };
      await act(async () => { mcp.resolve(jsonResponse({ presets: [linear], installed_count: 1 })); });
      expect(screen.getByRole("button", { name: "Manage Linear" })).toBeInTheDocument();
      expect(screen.queryByRole("status", { name: "Loading apps" })).not.toBeInTheDocument();

      await act(async () => { cli.resolve(jsonResponse({ apps: [app], installed_count: 1 })); });
      expect(screen.getByRole("button", { name: "Manage Linear" })).toBeInTheDocument();
      expect(screen.getByRole("heading", { name: "AnyGen" })).toBeInTheDocument();
    });

    it("searches MCP independently and waits for Apps only after switching tabs", async () => {
      const cli = deferred<Response>();
      vi.stubGlobal("fetch", vi.fn((input: RequestInfo | URL) => {
        const url = String(input);
        if (url === "/api/settings/cli-apps") return cli.promise;
        if (url === "/api/settings/mcp-presets") {
          return Promise.resolve(jsonResponse({ presets: [], installed_count: 0 }));
        }
        return Promise.resolve(jsonResponse(settingsPayload()));
      }));
      renderSettingsView({ initialSettings: settingsPayload() });
      await act(async () => {});
      expect(screen.getByRole("status", { name: "Loading apps" })).toBeInTheDocument();
      expect(screen.queryByText("No tools available")).not.toBeInTheDocument();

      await selectToolType("MCP");
      await showOnlyReadyTools(false);
      expect(screen.getByText("No MCP tools available")).toBeInTheDocument();
      expect(screen.queryByRole("status", { name: "Loading apps" })).not.toBeInTheDocument();
      fireEvent.change(screen.getByPlaceholderText("Search tools"), { target: { value: "AnyGen" } });
      expect(await screen.findByText("No tools match your search")).toBeInTheDocument();
      expect(screen.queryByRole("status", { name: "Loading apps" })).not.toBeInTheDocument();
      await selectToolType("CLI Apps");
      expect(screen.getByRole("status", { name: "Loading apps" })).toBeInTheDocument();
      expect(screen.queryByText("No tools match your search")).not.toBeInTheDocument();
      await act(async () => { cli.resolve(jsonResponse({ apps: [app], installed_count: 1 })); });
      expect(screen.getByRole("heading", { name: "AnyGen" })).toBeInTheDocument();
      expect(screen.queryByRole("status", { name: "Loading apps" })).not.toBeInTheDocument();
    });

    it.each(["apps", "channels"] as const)("reports a failed %s read without claiming an empty catalog", async (section) => {
      vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url === "/api/settings") return jsonResponse(settingsPayload());
        if (url === "/api/settings/mcp-presets") return jsonResponse({ presets: [], installed_count: 0 });
        throw new Error("Catalog offline");
      }));
      renderSettingsView({ initialSection: section, initialSettings: settingsPayload() });
      expect(await screen.findByText("Catalog offline")).toBeInTheDocument();
      expect(screen.queryByRole("status", { name: /Loading (apps|channels)/ })).not.toBeInTheDocument();
      expect(screen.queryByText("No tools available")).not.toBeInTheDocument();
      expect(screen.queryByText("No channels match this filter")).not.toBeInTheDocument();
    });

    it("shows Channels placeholders until the first response and preserves rows on a focus refresh", async () => {
      const initial = deferred<Response>();
      const refresh = deferred<Response>();
      const fetchFeatures = vi.fn().mockReturnValueOnce(initial.promise).mockReturnValue(refresh.promise);
      vi.stubGlobal("fetch", vi.fn((input: RequestInfo | URL) => (
        String(input) === "/api/settings/nanobot-features"
          ? fetchFeatures() : Promise.resolve(jsonResponse(settingsPayload()))
      )));
      renderSettingsView({ initialSection: "channels", initialSettings: settingsPayload() });
      expect(screen.getByRole("status", { name: "Loading channels" })).toHaveAttribute("aria-busy", "true");
      fireEvent.change(screen.getByRole("searchbox", { name: "Search channels" }), {
        target: { value: "discord" },
      });
      await act(async () => { initial.resolve(jsonResponse({ features: [channel], enabled_count: 0 })); });
      expect(screen.getByRole("button", { name: "View Discord settings" })).toBeInTheDocument();
      expect(screen.queryByRole("status", { name: "Loading channels" })).not.toBeInTheDocument();

      act(() => { window.dispatchEvent(new Event("focus")); });
      expect(fetchFeatures).toHaveBeenCalledTimes(2);
      expect(screen.getByRole("button", { name: "View Discord settings" })).toBeInTheDocument();
      expect(screen.queryByRole("status", { name: "Loading channels" })).not.toBeInTheDocument();
      await act(async () => { refresh.resolve(jsonResponse({ features: [], enabled_count: 0 })); });
      expect(screen.getByText("No channels match this filter")).toBeInTheDocument();
    });
  });
});

describe("settings-apps-default", () => {
  const app = {
    name: "example", display_name: "Example App", category: "productivity", description: "Example app",
    requires: "", source: "catalog", entry_point: "example", install_supported: true,
    installed: false, available: false, status: "not_installed", skill_installed: false,
  };
  const mcp = {
    name: "docs", display_name: "Docs MCP", category: "productivity", description: "Example MCP",
    docs_url: "", transport: "stdio", requires: "", note: "", install_supported: true,
    installed: true, configured: true, available: true, status: "configured", required_fields: [],
    connection_summary: "", source: "preset", runtime_status: "connected",
  };
  const plugin = { ...mcp, name: "plugin", display_name: "Example Plugin", source: "agent-plugin", enabled: true };

  function deferred<T>() {
    let resolve!: (value: T) => void;
    const promise = new Promise<T>((done) => { resolve = done; });
    return { promise, resolve };
  }

  describe("Apps default filter", () => {
    installSettingsViewTestHooks();

    it("updates CLI and MCP actions after a language change without losing focus", async () => {
      const language = i18n.language;
      onTestFinished(async () => { await i18n.changeLanguage(language); });
      vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
        if (String(input) === "/api/settings/cli-apps") return jsonResponse({ apps: [app], installed_count: 0 });
        if (String(input) === "/api/settings/mcp-presets") return jsonResponse({
          presets: [{ ...mcp, installed: false, configured: false, available: false, runtime_status: "disconnected" }], installed_count: 0,
        });
        return jsonResponse(settingsPayload());
      }));
      renderSettingsView({ initialSettings: settingsPayload() });
      const install = await screen.findByRole("button", { name: i18n.t("settings.cliApps.install") });
      const connect = screen.getByRole("button", { name: i18n.t("settings.mcp.connectTitle", { name: mcp.display_name }) });
      connect.focus();
      await act(() => i18n.changeLanguage("zh-CN"));
      expect(install).toHaveAccessibleName("安装应用");
      expect(connect).toHaveAccessibleName("连接 Docs MCP");
      expect(connect).toHaveFocus();
    });

    it("opens Apps when nothing is ready, including disconnected MCP and disabled plugins", async () => {
      vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
        if (String(input) === "/api/settings/cli-apps") return jsonResponse({ apps: [app], installed_count: 0 });
        if (String(input) === "/api/settings/mcp-presets") return jsonResponse({
          presets: [{ ...mcp, runtime_status: "disconnected" }, { ...plugin, enabled: false }], installed_count: 2,
        });
        return jsonResponse(settingsPayload());
      }));
      renderSettingsView({ initialSettings: settingsPayload() });

      const appHeading = await screen.findByRole("heading", { name: "Example App" });
      expect(appHeading).toBeInTheDocument();
      expect(appHeading.closest("article")).not.toHaveClass("settings-hover");
      expect(screen.getByRole("radio", { name: "All" })).toBeChecked();
      expect(screen.getByRole("switch", { name: "Ready only" })).not.toBeChecked();
      const mcpHeading = screen.getByRole("heading", { name: "Docs MCP" });
      expect(mcpHeading).toBeInTheDocument();
      expect(mcpHeading.closest("article")).toHaveClass("settings-hover");
      expect(screen.getByRole("heading", { name: "Example Plugin" })).toBeInTheDocument();
      expect(screen.getByRole("heading", { name: "Example Plugin" }).parentElement).toHaveClass(
        "flex-col", "items-start", "sm:flex-row", "sm:items-baseline",
      );
    });

    it("preserves a manual choice while MCP loads, then defaults to the cached Ready items on re-entry", async () => {
      const client = { status: "open", onStatus: () => () => {} } as unknown as NanobotClient;
      const pending = deferred<Response>();
      vi.stubGlobal("fetch", vi.fn((input: RequestInfo | URL) => {
        if (String(input) === "/api/settings/cli-apps") return Promise.resolve(jsonResponse({ apps: [app], installed_count: 0 }));
        if (String(input) === "/api/settings/mcp-presets") return pending.promise;
        return Promise.resolve(jsonResponse(settingsPayload()));
      }));
      renderSettingsView({ client, initialSettings: settingsPayload() });
      await act(async () => {});
      expect(screen.queryByRole("heading", { name: "Example App" })).not.toBeInTheDocument();
      await selectToolType("CLI Apps");
      await showOnlyReadyTools(false);
      await act(async () => { pending.resolve(jsonResponse({ presets: [mcp], installed_count: 1 })); });
      expect(screen.getByRole("radio", { name: "CLI Apps" })).toBeChecked();
      expect(screen.getByRole("switch", { name: "Ready only" })).not.toBeChecked();
      expect(screen.getByRole("heading", { name: "Example App" })).toBeInTheDocument();

      cleanup();
      renderSettingsView({ client, initialSettings: settingsPayload() });
      expect(screen.getByRole("switch", { name: "Ready only" })).toBeChecked();
      expect(screen.getByRole("heading", { name: "Docs MCP" })).toBeInTheDocument();
    });
  });
});

describe("agent-plugin-dialog", () => {
  const workflowsPlugin: McpPresetInfo = {
    name: "plugin-nanobot-workflows",
    display_name: "Nanobot Workflows",
    category: "Workflow",
    version: "1.4.0",
    description:
      "Engineering workflows for maintaining software projects, delivered as a nanobot Agent Plugin with on-demand project adapters.",
    docs_url: "https://github.com/nanobot-ai/nanobot-workflows",
    transport: "stdio",
    requires:
      "Project files and task-scoped history, User-authorized shell and browser verification, Private subagents when permitted",
    permissions: [
      "Project files and task-scoped history",
      "User-authorized shell and browser verification",
      "Private subagents when permitted",
    ],
    plugin_skills: [
      { name: "review-pr", description: "Inspect pull requests against architecture and test rules." },
      { name: "fix-issue", description: "Reproduce, isolate, and verify a bug fix end to end." },
      { name: "release-prep", description: "Check changelog, version pins, and release gates." },
      { name: "sync-docs", description: "Align reference docs with code contracts." },
      { name: "perf-profile", description: "Capture trace hotspots and summarize regressions." },
    ],
    plugin_servers: [],
    note: "",
    install_supported: false,
    installed: true,
    configured: true,
    enabled: true,
    available: true,
    status: "enabled",
    required_fields: [],
    connection_summary: "",
    source: "agent-plugin",
  };

  const serverOnlyPlugin: McpPresetInfo = {
    ...workflowsPlugin,
    name: "plugin-desktop-control",
    display_name: "Desktop Control",
    category: "Plugin",
    version: undefined,
    description: "Control the local desktop with a live preview.",
    docs_url: "",
    requires: "Screen recording, Accessibility access",
    permissions: ["Screen recording", "Accessibility access"],
    plugin_skills: [],
    plugin_servers: ["desktop", "clipboard"],
    connection_summary: "desktop, clipboard",
    enabled: false,
    available: false,
    status: "disabled",
  };

  describe("AgentPluginDialog", () => {
    beforeEach(async () => {
      await i18n.changeLanguage("en");
    });

    it("renders structured overview, skills preview, searchable skills tab, and disable action", async () => {
      const onOpenChange = vi.fn();
      const onAction = vi.fn();
      render(
        <AgentPluginDialog
          plugin={workflowsPlugin}
          open
          actionKey={null}
          onOpenChange={onOpenChange}
          onAction={onAction}
        />,
      );

      const dialog = screen.getByRole("dialog", { name: "Nanobot Workflows" });
      expect(dialog).toHaveClass("h-[min(35rem,calc(100dvh-2rem))]");
      expect(within(dialog).getByRole("tab", { name: "Overview" })).toHaveAttribute("aria-selected", "true");
      expect(within(dialog).getByRole("tab", { name: /Skills/ })).toBeInTheDocument();
      expect(within(dialog).queryByRole("tab", { name: "Tools" })).not.toBeInTheDocument();
      expect(within(dialog).getByRole("link", { name: "Open docs" })).toHaveAttribute(
        "href",
        "https://github.com/nanobot-ai/nanobot-workflows",
      );
      expect(within(dialog).getByText("Declared permissions")).toBeVisible();
      expect(within(dialog).getByText("Project files and task-scoped history")).toBeVisible();
      expect(within(dialog).getByText("User-authorized shell and browser verification")).toBeVisible();
      expect(within(dialog).getByText("Private subagents when permitted")).toBeVisible();
      expect(within(dialog).getByText("nanobot-workflows")).toBeVisible();
      expect(within(dialog).getByText("v1.4.0")).toBeVisible();

      fireEvent.click(within(dialog).getByRole("button", { name: "+1" }));
      expect(within(dialog).getByRole("tab", { name: /Skills/ })).toHaveAttribute("aria-selected", "true");
      expect(within(dialog).getByText("5 included")).toBeVisible();
      expect(within(dialog).getByText("perf-profile")).toBeVisible();

      const search = within(dialog).getByRole("textbox", { name: "Search skills" });
      fireEvent.change(search, { target: { value: "hotspots" } });
      await waitFor(() => expect(within(dialog).queryByText("review-pr")).not.toBeInTheDocument());
      expect(within(dialog).getByText("perf-profile")).toBeVisible();
      expect(within(dialog).getByText("hotspots", { selector: "mark" })).toBeVisible();
      expect(within(dialog).getByText("1 / 5")).toBeVisible();

      fireEvent.change(search, { target: { value: "missing-skill" } });
      await waitFor(() => expect(within(dialog).getByText("No skills match this search")).toBeVisible());
      fireEvent.click(within(dialog).getByText("Clear search"));
      await waitFor(() => expect(within(dialog).getByText("review-pr")).toBeVisible());

      fireEvent.click(within(dialog).getByRole("button", { name: "Disable" }));
      expect(onOpenChange).toHaveBeenCalledWith(false);
      expect(onAction).toHaveBeenCalledWith("disable", "plugin-nanobot-workflows");
    });

    it("renders a compact untabbed layout for plugins without skills and enables them", () => {
      const onOpenChange = vi.fn();
      const onAction = vi.fn();
      render(
        <AgentPluginDialog
          plugin={serverOnlyPlugin}
          open
          actionKey={null}
          onOpenChange={onOpenChange}
          onAction={onAction}
        />,
      );

      const dialog = screen.getByRole("dialog", { name: "Desktop Control" });
      expect(dialog).toHaveClass("max-h-[min(35rem,calc(100dvh-2rem))]");
      expect(within(dialog).queryByRole("tab")).not.toBeInTheDocument();
      expect(within(dialog).getByRole("heading", { name: "MCP servers" })).toBeVisible();
      expect(within(dialog).getByText("desktop")).toBeVisible();
      expect(within(dialog).getByText("clipboard")).toBeVisible();
      expect(within(dialog).getByText("Screen recording")).toBeVisible();
      expect(within(dialog).getByText("Accessibility access")).toBeVisible();
      expect(within(dialog).getByText("desktop-control")).toBeVisible();

      fireEvent.click(within(dialog).getByRole("button", { name: "Enable" }));
      expect(onOpenChange).toHaveBeenCalledWith(false);
      expect(onAction).toHaveBeenCalledWith("enable", "plugin-desktop-control");
      cleanup();

      render(
        <AgentPluginDialog
          plugin={{ ...serverOnlyPlugin, permissions: [], requires: "", plugin_servers: [], connection_summary: "" }}
          open
          actionKey="enable:plugin-desktop-control"
          onOpenChange={vi.fn()}
          onAction={vi.fn()}
        />,
      );
      const minimalDialog = screen.getByRole("dialog", { name: "Desktop Control" });
      expect(within(minimalDialog).queryByText("Declared permissions")).not.toBeInTheDocument();
      expect(within(minimalDialog).queryByText(/operating-system permissions/)).not.toBeInTheDocument();
      expect(within(minimalDialog).getByRole("button", { name: "Enable" })).toBeDisabled();
    });
  });
});

describe("copilot-device-login", () => {
  describe("Copilot device sign-in", () => {
    installSettingsViewTestHooks();

    it.each(["approve", "close", "unmount", "close-before-start"])("handles %s without losing the preset draft", async (ending) => {
      const payload = settingsPayload();
      payload.providers = [{
        name: "github_copilot", label: "GitHub Copilot", configured: true,
        auth_type: "oauth", model_catalog: "hybrid", oauth_login_supported: true,
      }];
      const flow = {
        status: "authorization_required", provider: "github_copilot", flow_id: "device-flow",
        authorization_url: "https://github.com/login/device", user_code: "ABCD-EFGH",
        completion_input: "device_code", expires_in: 600,
      };
      let approved = false;
      let recovered = false;
      let resolveStart!: (value: typeof flow) => void;
      requestMutationMock.mockImplementation(async (action, args) => {
        if (action === "settings.provider.oauth_login") {
          return ending === "close-before-start"
            ? new Promise((resolve) => { resolveStart = resolve; }) : flow;
        }
        if (action === "settings.provider.oauth_complete") {
          if (args.cancel) return { status: "cancelled", provider: flow.provider, flow_id: flow.flow_id };
          if (!approved) return { status: "pending", provider: flow.provider, flow_id: flow.flow_id };
          recovered = true;
          return { ...payload, providers: payload.providers.map((row) => ({ ...row })) };
        }
        throw new Error(`Unexpected mutation: ${action}`);
      });
      vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
        if (String(input).includes("/provider-models?")) return jsonResponse({
          provider: "github_copilot", status: "available", catalog_kind: "hybrid",
          source: recovered ? "remote" : "fallback", error_kind: recovered ? null : "auth_required",
          models: [{ id: "github-copilot/new-model" }],
        });
        return jsonResponse(payload);
      }));
      renderSettingsView({ initialSection: "models" });
      fireEvent.click(await screen.findByRole("button", { name: "New preset" }));
      fireEvent.change(screen.getByRole("textbox", { name: "Preset name" }), { target: { value: "Draft" } });
      await openPopover(screen.getByRole("combobox", { name: "Select model" }));
      fireEvent.click(await screen.findByRole("button", { name: "Sign in again" }));
      if (ending === "close-before-start") {
        cleanup();
        await act(async () => { resolveStart(flow); });
      } else {
        const dialog = await screen.findByRole("dialog", { name: "GitHub Copilot" });
        expect(within(dialog).getByRole("textbox", { name: "Device code" })).toHaveValue("ABCD-EFGH");
        expect(within(dialog).queryByRole("button", { name: "Finish sign-in" })).not.toBeInTheDocument();
        expect(within(dialog).queryByRole("textbox", { name: "Authorization code" })).not.toBeInTheDocument();
        if (ending === "approve") {
          const copy = vi.spyOn(clipboard, "copyTextToClipboard").mockResolvedValue(true);
          const open = vi.spyOn(window, "open").mockReturnValue(null);
          try {
            fireEvent.click(within(dialog).getByRole("button", { name: "Copy" }));
            await within(dialog).findByRole("button", { name: "Copied" });
            expect(copy).toHaveBeenCalledWith("ABCD-EFGH");
            fireEvent.click(within(dialog).getByRole("button", { name: "Open GitHub" }));
            expect(open).toHaveBeenCalledWith(flow.authorization_url, "_blank", "noopener,noreferrer");
            approved = true;
            await waitFor(() => expect(recovered).toBe(true), { timeout: 3000 });
            expect(screen.queryByRole("dialog", { name: "GitHub Copilot" })).not.toBeInTheDocument();
            expect(screen.getByRole("textbox", { name: "Preset name" })).toHaveValue("Draft");
            await openPopover(screen.getByRole("combobox", { name: "Select model" }));
            expect(await screen.findByRole("option", { name: /new-model/ })).toBeVisible();
            expect(requestMutationMock.mock.calls.some(([, args]) => args.cancel)).toBe(false);
          } finally {
            copy.mockRestore();
            open.mockRestore();
          }
          return;
        }
        if (ending === "unmount") cleanup();
        else fireEvent.keyDown(dialog, { key: "Escape" });
      }
      await waitFor(() => expect(requestMutationMock).toHaveBeenCalledWith(
        "settings.provider.oauth_complete",
        { provider: "github_copilot", flow_id: "device-flow", cancel: true },
        expect.any(Number),
      ));
      expect(recovered).toBe(false);
    });
  });
});

describe("model-catalog-feedback", () => {
  async function openModelPicker(input = screen.getByRole("combobox", { name: "Select model" })) {
    await openPopover(input);
  }

  function settings() {
    return {
      ...settingsPayload(),
      providers: [{
        name: "openai_codex", label: "OpenAI Codex", configured: true,
        auth_type: "oauth" as const, model_catalog: "hybrid" as const,
        oauth_login_supported: true,
      }],
    };
  }

  function catalog(
    source: ProviderModelsPayload["source"],
    error_kind: ProviderModelsPayload["error_kind"],
  ): ProviderModelsPayload {
    return {
      provider: "openai_codex", label: "OpenAI Codex", status: "available",
      catalog_kind: "hybrid", source, error_kind,
      models: [{ id: "openai-codex/offline-model", label: "Offline model" }],
      model_count: 1,
      message: "private upstream response fixture",
    };
  }

  function resetScenario() {
    cleanup();
    localStorage.removeItem("nanobot-webui.settings-preferences");
    vi.stubGlobal("fetch", vi.fn(() => new Promise<Response>(() => {})));
  }

  describe("OAuth catalog feedback", () => {
    installSettingsViewTestHooks();

    it("replaces stale or fallback models with sign-in after auth fails and removes pending custom choices", async () => {
      for (const source of ["stale", "fallback"] as const) {
        vi.stubGlobal("fetch", vi.fn(async () => jsonResponse(catalog(source, "auth_required"))));
        const onChange = vi.fn();
        const login = vi.fn();
        render(<ModelIdPicker token="tok" settings={settings()} provider="openai_codex"
          value="openai-codex/saved-model" showProviderLogos onChange={onChange} onProviderOAuthLogin={login} />);
        await openModelPicker();
        const notice = await screen.findByRole("status");
        expect(notice, source).toHaveTextContent("Authorization expired. Please sign in again.");
        expect(notice, source).not.toHaveTextContent("out of date");
        expect(screen.queryByText(/private upstream/), source).not.toBeInTheDocument();
        expect(screen.queryByRole("option"), source).not.toBeInTheDocument();
        expect(screen.queryByRole("listbox"), source).not.toBeInTheDocument();
        expect(screen.getByRole("combobox"), source).toHaveAttribute("readonly");
        expect(screen.getByRole("combobox"), source).toHaveValue("openai-codex/saved-model");
        expect(onChange, source).not.toHaveBeenCalled();
        const signIn = screen.getByRole("button", { name: "Sign in again" });
        expect(signIn, source).toHaveAttribute("aria-describedby", notice.id);
        expect(signIn, source).toHaveFocus();
        fireEvent.click(signIn);
        expect(login, source).toHaveBeenCalledWith("openai_codex");
        expect(screen.getByRole("combobox"), source).toHaveAttribute("readonly");
        resetScenario();
      }

      let finish!: (response: Response) => void;
      vi.stubGlobal("fetch", vi.fn(() => new Promise<Response>((resolve) => { finish = resolve; })));
      const onChange = vi.fn();
      render(<ModelIdPicker token="tok" settings={settings()} provider="openai_codex"
        value="" showProviderLogos onChange={onChange} onProviderOAuthLogin={vi.fn()} />);
      await openModelPicker();
      fireEvent.change(screen.getByRole("combobox"), { target: { value: "openai-codex/custom-model" } });
      expect(screen.getByRole("option", { name: /Use.*custom-model/ })).toBeVisible();
      await act(async () => { finish(jsonResponse(catalog("stale", "auth_required"))); });
      expect(screen.getByRole("combobox")).toHaveAttribute("readonly");
      expect(screen.queryByRole("option")).not.toBeInTheDocument();
      expect(screen.getByRole("button", { name: "Sign in again" })).toHaveFocus();
      expect(onChange).not.toHaveBeenCalled();
    });

    it("keeps stale and fallback models for temporary or legacy failures", async () => {
      for (const [source, kind] of [
        ["fallback", "unavailable"], ["fallback", undefined], ["stale", "unavailable"],
      ] as const) {
        vi.stubGlobal("fetch", vi.fn(async () => jsonResponse(catalog(source, kind))));
        const onChange = vi.fn();
        render(<ModelIdPicker token="tok" settings={settings()} provider="openai_codex"
          value="" showProviderLogos onChange={onChange} onProviderOAuthLogin={vi.fn()} />);
        await openModelPicker();
        const notice = await screen.findByRole("status");
        expect(notice, `${source}:${kind}`).toHaveTextContent("Refresh failed. Click to retry");
        expect(notice, `${source}:${kind}`).toHaveTextContent(source === "stale" ? "Cached list" : "Built-in list");
        expect(notice, `${source}:${kind}`).toHaveTextContent("out of date");
        expect(screen.queryByRole("button", { name: "Sign in again" }), `${source}:${kind}`).not.toBeInTheDocument();
        expect(screen.getByRole("option", { name: /Offline model/ }), `${source}:${kind}`).toBeVisible();
        const search = screen.getByRole("combobox");
        expect(search, `${source}:${kind}`).toHaveAttribute("aria-describedby", notice.id);
        fireEvent.change(search, { target: { value: "openai-codex/custom-model" } });
        fireEvent.click(screen.getByRole("option", { name: /Use.*custom-model/ }));
        expect(onChange, `${source}:${kind}`).toHaveBeenCalledWith("openai-codex/custom-model");
        resetScenario();
      }
    });

    it("preserves known catalog state on reopen/refresh and isolates or clears stale auth failures", async () => {
      for (const errorKind of ["auth_required", null] as const) {
        let finish!: (response: Response) => void;
        const fetchMock = vi.fn()
          .mockResolvedValueOnce(jsonResponse(catalog(errorKind ? "fallback" : "remote", errorKind)))
          .mockImplementationOnce(() => new Promise<Response>((resolve) => { finish = resolve; }));
        vi.stubGlobal("fetch", fetchMock);
        const onChange = vi.fn();
        render(<ModelIdPicker token="tok" settings={settings()} provider="openai_codex"
          value="" showProviderLogos onChange={onChange} onProviderOAuthLogin={vi.fn()} />);
        const trigger = screen.getByRole("combobox", { name: "Select model" });
        await openModelPicker(trigger);
        if (errorKind) await screen.findByRole("button", { name: "Sign in again" });
        else await screen.findByRole("option", { name: /Offline model/ });
        fireEvent.keyDown(document.activeElement!, { key: "Escape" });
        await waitFor(() => expect(trigger).toHaveAttribute("aria-expanded", "false"));
        await waitFor(() => expect(trigger).toHaveFocus());
        if (errorKind) fireEvent.keyDown(trigger, { key: "ArrowDown" });
        else fireEvent.change(trigger, { target: { value: "offline" } });
        await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
        if (errorKind) {
          expect(trigger).toHaveAttribute("readonly");
          expect(screen.queryByRole("option")).not.toBeInTheDocument();
          expect(screen.getByRole("button", { name: "Sign in again" })).toBeVisible();
        } else {
          expect(trigger).toHaveValue("offline");
          expect(trigger).not.toHaveAttribute("readonly");
          expect(screen.getByRole("option", { name: /Offline model/ })).toBeVisible();
          expect(screen.queryByRole("status", { name: "Loading models" })).not.toBeInTheDocument();
        }
        await act(async () => { finish(jsonResponse(catalog("remote", null))); });
        expect(screen.getByRole("combobox")).toBeVisible();
        expect(screen.getByRole("option", { name: /Offline model/ })).toBeVisible();
        expect(screen.queryByRole("status")).not.toBeInTheDocument();
        expect(onChange).not.toHaveBeenCalled();
        resetScenario();
      }

      const switchFetch = vi.fn()
        .mockResolvedValueOnce(jsonResponse(catalog("fallback", "auth_required")))
        .mockImplementationOnce(() => new Promise<Response>(() => {}));
      vi.stubGlobal("fetch", switchFetch);
      const payload = settings();
      payload.providers.push({ ...payload.providers[0], name: "xai_grok", label: "xAI Grok" });
      const switchProps = { token: "tok", settings: payload, value: "", showProviderLogos: true, onChange: vi.fn() };
      const switchView = render(<ModelIdPicker {...switchProps} provider="openai_codex" />);
      await openModelPicker();
      expect(await screen.findByRole("status")).toHaveTextContent("Authorization expired");
      switchView.rerender(<ModelIdPicker {...switchProps} provider="xai_grok" />);
      await waitFor(() => expect(switchFetch).toHaveBeenCalledTimes(2));
      expect(screen.getByRole("status", { name: "Loading models" })).toHaveAttribute("aria-busy", "true");
      expect(screen.getByRole("combobox")).toBeVisible();
      resetScenario();

      const reloadFetch = vi.fn()
        .mockResolvedValueOnce(jsonResponse(catalog("stale", "auth_required")))
        .mockResolvedValueOnce(jsonResponse({
          ...catalog("remote", null), message: null,
          models: [{ id: "openai-codex/new-model", label: "New model" }],
        }));
      vi.stubGlobal("fetch", reloadFetch);
      const reloadProps = { token: "tok", provider: "openai_codex", value: "", showProviderLogos: true, onChange: vi.fn() };
      const reloadView = render(<ModelIdPicker {...reloadProps} settings={settings()} />);
      await openModelPicker();
      expect(await screen.findByRole("status")).toHaveTextContent("Authorization expired");
      expect(screen.getByRole("combobox")).toHaveAttribute("readonly");
      expect(screen.queryByRole("option")).not.toBeInTheDocument();
      reloadView.rerender(<ModelIdPicker {...reloadProps} settings={settings()} />);
      expect(await screen.findByRole("option", { name: /New model/ })).toBeVisible();
      expect(screen.getByRole("combobox")).toBeVisible();
      expect(screen.queryByRole("status")).not.toBeInTheDocument();
      expect(reloadFetch).toHaveBeenCalledTimes(2);
      resetScenario();

      let finishOld!: (response: Response) => void;
      const raceFetch = vi.fn()
        .mockImplementationOnce(() => new Promise<Response>((resolve) => { finishOld = resolve; }))
        .mockResolvedValueOnce(jsonResponse(catalog("remote", null)));
      vi.stubGlobal("fetch", raceFetch);
      const raceProps = { token: "tok", provider: "openai_codex", value: "", showProviderLogos: true, onChange: vi.fn() };
      const raceView = render(<ModelIdPicker {...raceProps} settings={settings()} />);
      await openModelPicker();
      await waitFor(() => expect(raceFetch).toHaveBeenCalledTimes(1));
      raceView.rerender(<ModelIdPicker {...raceProps} settings={settings()} />);
      await screen.findByRole("option", { name: /Offline model/ });
      await act(async () => { finishOld(jsonResponse(catalog("fallback", "auth_required"))); });
      expect(screen.getByRole("option", { name: /Offline model/ })).toBeVisible();
      expect(screen.getByRole("combobox")).not.toHaveAttribute("readonly");
    });

    it("includes localized catalog notices", () => {
      for (const locale of [en, zhCN]) {
        for (const key of ["catalogAuthRequired", "catalogAuthError", "catalogUnavailable", "catalogStale", "catalogFallback", "presetCreated"] as const) {
          expect(locale.settings.models[key].length, key).toBeGreaterThan(0);
        }
      }
    });
  });

  describe("API-key and local model catalog feedback", () => {
    installSettingsViewTestHooks();

    it("surfaces backend auth and server errors without showing the not-configured fallback", async () => {
      const authPayload: ProviderModelsPayload = {
        provider: "deepseek", label: "DeepSeek", status: "auth_error", catalog_kind: "official",
        models: [], model_count: 0, message: "The provider rejected the configured credential (HTTP 401).",
      };
      vi.stubGlobal("fetch", vi.fn(async () => jsonResponse(authPayload)));
      render(<ModelIdPicker token="tok" provider="deepseek" value="" showProviderLogos onChange={vi.fn()} settings={{
        ...settingsPayload(),
        providers: [{ name: "deepseek", label: "DeepSeek", configured: true, auth_type: "api_key", model_catalog: "official" }],
      }} />);
      await openModelPicker();
      const authNotice = await screen.findByRole("status");
      expect(authNotice).toHaveTextContent("The provider rejected the configured credential (HTTP 401).");
      expect(screen.queryByText("Configure this provider before loading models.")).not.toBeInTheDocument();
      resetScenario();

      const errorPayload: ProviderModelsPayload = {
        provider: "custom_proxy", label: "My Proxy", status: "error", catalog_kind: "custom",
        models: [], model_count: 0, message: "Model list request failed with HTTP 502.",
      };
      vi.stubGlobal("fetch", vi.fn(async () => jsonResponse(errorPayload)));
      render(<ModelIdPicker token="tok" provider="custom_proxy" value="" showProviderLogos onChange={vi.fn()} settings={{
        ...settingsPayload(),
        providers: [{ name: "custom_proxy", label: "My Proxy", configured: true, auth_type: "api_key", model_catalog: "custom" }],
      }} />);
      await openModelPicker();
      const proxyNotice = await screen.findByRole("status");
      expect(proxyNotice).toHaveTextContent("Refresh failed. Click to retry");
      expect(proxyNotice).toHaveTextContent("Model list request failed with HTTP 502.");
    });

    it("immediately fetches local /models on open and commits or discards typed custom model IDs", async () => {
      for (const { name, label } of [
        { name: "ollama", label: "Ollama" },
        { name: "lm_studio", label: "LM Studio" },
        { name: "vllm", label: "vLLM" },
      ]) {
        const fetchMock = vi.fn(async () => jsonResponse({
          provider: name, label, status: "available", catalog_kind: "local",
          models: [{ id: "qwen2.5:7b" }], model_count: 1,
        }));
        vi.stubGlobal("fetch", fetchMock);
        render(<ModelIdPicker token="tok" provider={name} value="" showProviderLogos onChange={vi.fn()} settings={{
          ...settingsPayload(),
          providers: [{
            name, label, configured: true, auth_type: "api_key",
            api_key_required: false, model_catalog: "local",
          }],
        }} />);
        await openModelPicker();
        await waitFor(() => expect(fetchMock, name).toHaveBeenCalledTimes(1));
        expect(await screen.findByRole("option", { name: /qwen2\.5:7b/ }), name).toBeVisible();
        resetScenario();
      }

      vi.stubGlobal("fetch", vi.fn(async () => jsonResponse({
        provider: "deepseek", label: "DeepSeek", status: "available", catalog_kind: "official",
        models: [{ id: "deepseek-reasoner" }], model_count: 1,
      })));
      const onChange = vi.fn();
      render(<ModelIdPicker token="tok" provider="deepseek" value="" showProviderLogos onChange={onChange} settings={{
        ...settingsPayload(),
        providers: [{ name: "deepseek", label: "DeepSeek", configured: true, auth_type: "api_key", model_catalog: "official" }],
      }} />);
      const input = screen.getByRole("combobox", { name: "Select model" });
      await openModelPicker(input);
      fireEvent.change(input, { target: { value: "deepseek-chat" } });
      fireEvent.blur(input);
      expect(onChange).toHaveBeenCalledWith("deepseek-chat");

      onChange.mockClear();
      await openModelPicker(input);
      fireEvent.change(input, { target: { value: "should-discard" } });
      fireEvent.keyDown(input, { key: "Escape" });
      fireEvent.blur(input);
      expect(onChange).not.toHaveBeenCalled();
    });
  });
});
