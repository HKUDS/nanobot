import { act, cleanup, fireEvent, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import type { CliAppInfo, McpPresetInfo, NanobotFeatureInfo } from "@/lib/types";
import type { NanobotClient } from "@/lib/nanobot-client";
import { invalidateToolsCatalog, TOOLS_CATALOG_TTL_MS } from "@/lib/tools-catalog-cache";
import { CLI_APPS_REFRESH_RETRY_MS } from "@/components/settings/system/AppsSettings";
import {
  installSettingsViewTestHooks,
  jsonResponse,
  renderSettingsView,
  selectToolType,
  showOnlyReadyTools,
  settingsPayload,
} from "@/tests/settings-test-utils";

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
    expect(screen.queryByText("No channels match this filter.")).not.toBeInTheDocument();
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
    expect(screen.getByText("No channels match this filter.")).toBeInTheDocument();
  });
});
