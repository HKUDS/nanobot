import { act, cleanup, fireEvent, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import type { LocalCliAppInfo, McpPresetInfo, NanobotFeatureInfo } from "@/lib/types";
import type { NanobotClient } from "@/lib/nanobot-client";
import { invalidateToolsCatalog, TOOLS_CATALOG_TTL_MS } from "@/lib/tools-catalog-cache";
import { cliCard, mcpCard, pluginCard } from "@/tests/apps-fixtures";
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

function mockAppsRead() {
  const read = vi.fn<() => Promise<Response>>();
  vi.stubGlobal("fetch", vi.fn((input: RequestInfo | URL) => (
    String(input) === "/api/settings/apps" ? read() : Promise.resolve(jsonResponse(settingsPayload()))
  )));
  return read;
}

const app: LocalCliAppInfo = {
  name: "anygen", display_name: "AnyGen", category: "generation",
  description: "Generate documents.", requires: "ANYGEN_API_KEY", source: "local",
  entry_point: "cli-anything-anygen", install_supported: false, installed: true,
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

  it("reuses the Apps snapshot after leaving settings and keeps expired rows visible during one refresh", async () => {
    const client = { status: "open", onStatus: () => () => {} } as unknown as NanobotClient;
    const refresh = deferred<Response>();
    const read = mockAppsRead()
      .mockResolvedValueOnce(jsonResponse({ items: [cliCard(app), pluginCard(plugin)] }))
      .mockReturnValue(refresh.promise);
    renderSettingsView({ client, initialSettings: settingsPayload() });
    expect(await screen.findByRole("heading", { name: "AnyGen" })).toBeInTheDocument();
    expect(read).toHaveBeenCalledTimes(1);
    cleanup();
    renderSettingsView({ client, initialSettings: settingsPayload() });
    await selectToolType("CLI Apps");
    expect(screen.getByRole("heading", { name: "AnyGen" })).toBeInTheDocument();
    await selectToolType("Agent Plugins");
    await showOnlyReadyTools(false);
    expect(screen.getByRole("heading", { name: "Computer Use" })).toBeInTheDocument();
    expect(screen.queryByRole("status", { name: "Loading apps" })).not.toBeInTheDocument();
    expect(read).toHaveBeenCalledTimes(1);
    cleanup();
    const now = vi.spyOn(Date, "now").mockReturnValue(Date.now() + TOOLS_CATALOG_TTL_MS + 1);
    try {
      renderSettingsView({ client, initialSettings: settingsPayload() });
      await selectToolType("CLI Apps");
      expect(screen.getByRole("heading", { name: "AnyGen" })).toBeInTheDocument();
      await selectToolType("Agent Plugins");
      await showOnlyReadyTools(false);
      expect(screen.getByRole("heading", { name: "Computer Use" })).toBeInTheDocument();
      expect(screen.queryByRole("status", { name: "Loading apps" })).not.toBeInTheDocument();
      expect(read).toHaveBeenCalledTimes(2);
      await act(async () => {
        refresh.resolve(jsonResponse({ items: [
          cliCard({ ...app, display_name: "Updated app" }),
          pluginCard({ ...plugin, display_name: "Updated plugin" }),
        ] }));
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
    const read = mockAppsRead().mockReturnValueOnce(old.promise).mockResolvedValue(jsonResponse({ items: [cliCard(app)] }));
    renderSettingsView({ client, initialSettings: settingsPayload() });
    expect(read).toHaveBeenCalledTimes(1);
    await act(async () => { invalidateToolsCatalog(client); });
    expect(read).toHaveBeenCalledTimes(2);
    expect(screen.getByRole("heading", { name: "AnyGen" })).toBeInTheDocument();
    await act(async () => { old.resolve(jsonResponse({ items: [] })); });
    expect(screen.getByRole("heading", { name: "AnyGen" })).toBeInTheDocument();
  });

  it("reuses installed CLI entries without polling after remount or cache expiry", async () => {
    vi.useFakeTimers();
    const client = { status: "open", onStatus: () => () => {} } as unknown as NanobotClient;
    const read = mockAppsRead().mockResolvedValue(jsonResponse({ items: [cliCard(app)] }));
    renderSettingsView({ client, initialSettings: settingsPayload() });
    await act(async () => {});
    cleanup();
    renderSettingsView({ client, initialSettings: settingsPayload() });
    expect(screen.getByRole("heading", { name: "AnyGen" })).toBeInTheDocument();
    expect(read).toHaveBeenCalledTimes(1);
    await act(async () => { await vi.advanceTimersByTimeAsync(TOOLS_CATALOG_TTL_MS + 1); });
    expect(read).toHaveBeenCalledTimes(1);
    expect(screen.getByRole("heading", { name: "AnyGen" })).toBeInTheDocument();
  });

  it("replaces the initial placeholders with CLI and MCP tools from one GET", async () => {
    const apps = deferred<Response>();
    mockAppsRead().mockReturnValue(apps.promise);
    renderSettingsView({ initialSettings: settingsPayload() });
    expect(screen.getByRole("status", { name: "Loading apps" })).toHaveAttribute("aria-busy", "true");

    const linear: McpPresetInfo = {
      name: "linear", display_name: "Linear", category: "Workflow", description: "Track issues.",
      transport: "streamableHttp", install_supported: true, installed: true, configured: true,
      available: true, status: "configured", runtime_status: "connected", required_fields: [],
      docs_url: "", note: "", requires: "", connection_summary: "",
    };
    await act(async () => { apps.resolve(jsonResponse({ items: [cliCard(app), mcpCard(linear, true)] })); });
    expect(screen.queryByRole("status", { name: "Loading apps" })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Manage Linear" })).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "AnyGen" })).toBeInTheDocument();
    const requests = vi.mocked(fetch).mock.calls.filter(([url]) => String(url) !== "/api/settings");
    expect(requests.map(([url, init]) => `${init?.method ?? "GET"} ${url}`)).toEqual(["GET /api/settings/apps"]);
  });

  it("waits for the same snapshot across filters and searches it without another read", async () => {
    const apps = deferred<Response>();
    const read = mockAppsRead().mockReturnValue(apps.promise);
    renderSettingsView({ initialSettings: settingsPayload() });
    await act(async () => {});
    expect(screen.getByRole("status", { name: "Loading apps" })).toBeInTheDocument();
    expect(screen.queryByText("No tools available")).not.toBeInTheDocument();

    await selectToolType("MCP");
    await showOnlyReadyTools(false);
    expect(screen.getByRole("status", { name: "Loading apps" })).toBeInTheDocument();
    expect(screen.queryByText("No MCP tools available")).not.toBeInTheDocument();
    await act(async () => { apps.resolve(jsonResponse({ items: [cliCard(app)] })); });
    expect(screen.getByText("No MCP tools available")).toBeInTheDocument();
    expect(screen.queryByRole("status", { name: "Loading apps" })).not.toBeInTheDocument();
    fireEvent.change(screen.getByPlaceholderText("Search tools"), { target: { value: "AnyGen" } });
    expect(await screen.findByText("No tools match your search")).toBeInTheDocument();
    expect(screen.queryByRole("status", { name: "Loading apps" })).not.toBeInTheDocument();
    await selectToolType("CLI Apps");
    expect(screen.queryByText("No tools match your search")).not.toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "AnyGen" })).toBeInTheDocument();
    expect(screen.getByText("AnyGen", { selector: "mark" })).toBeVisible();
    expect(screen.queryByRole("status", { name: "Loading apps" })).not.toBeInTheDocument();
    expect(read).toHaveBeenCalledTimes(1);
  });

  it.each(["apps", "channels"] as const)("reports a failed %s read without claiming an empty catalog", async (section) => {
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === "/api/settings") return jsonResponse(settingsPayload());
      throw new Error("Catalog offline");
    }));
    renderSettingsView({ initialSection: section, initialSettings: settingsPayload() });
    expect(await screen.findByText("Catalog offline")).toBeInTheDocument();
    expect(screen.queryByRole("status", { name: /Loading (apps|channels)/ })).not.toBeInTheDocument();
    expect(screen.queryByText("No tools available")).not.toBeInTheDocument();
    expect(screen.queryByText("No channels match this filter")).not.toBeInTheDocument();
  });

  it("retries a failed Apps read when returning to settings with the same client", async () => {
    const client = { status: "open", onStatus: () => () => {} } as unknown as NanobotClient;
    const read = mockAppsRead().mockRejectedValueOnce(new Error("Catalog offline"))
      .mockResolvedValue(jsonResponse({ items: [cliCard(app)] }));
    renderSettingsView({ client, initialSettings: settingsPayload() });
    expect(await screen.findByText("Catalog offline")).toBeVisible();
    expect(read).toHaveBeenCalledTimes(1);
    cleanup();
    renderSettingsView({ client, initialSettings: settingsPayload() });
    expect(await screen.findByRole("heading", { name: "AnyGen" })).toBeVisible();
    expect(read).toHaveBeenCalledTimes(2);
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
