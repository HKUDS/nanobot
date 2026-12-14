import { act, cleanup, screen } from "@testing-library/react";
import { describe, expect, it, onTestFinished, vi } from "vitest";

import i18n from "@/i18n";
import type { NanobotClient } from "@/lib/nanobot-client";
import { cliCard, mcpCard, pluginCard } from "@/tests/apps-fixtures";
import {
  installSettingsViewTestHooks,
  jsonResponse,
  renderSettingsView,
  selectToolType,
  showOnlyReadyTools,
  settingsPayload,
} from "@/tests/settings-test-utils";

const app = {
  name: "example", display_name: "Example App", category: "productivity", description: "Example app",
  requires: "", source: "local", entry_point: "example", install_supported: false,
  installed: true, available: false, status: "missing", skill_installed: false,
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
      if (String(input) === "/api/settings/apps") return jsonResponse({
        items: [
          cliCard(app, false),
          mcpCard({ ...mcp, installed: false, configured: false, available: false, runtime_status: "disconnected" }),
        ],
      });
      return jsonResponse(settingsPayload());
    }));
    renderSettingsView({ initialSettings: settingsPayload() });
    const remove = await screen.findByRole("button", { name: i18n.t("settings.cliApps.removeFromNanobot") });
    const connect = screen.getByRole("button", { name: i18n.t("settings.mcp.connectTitle", { name: mcp.display_name }) });
    connect.focus();
    await act(() => i18n.changeLanguage("zh-CN"));
    expect(remove).toHaveAccessibleName("从 nanobot 移除");
    expect(connect).toHaveAccessibleName("连接 Docs MCP");
    expect(connect).toHaveFocus();
  });

  it("opens Apps when nothing is ready, including disconnected MCP and disabled plugins", async () => {
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      if (String(input) === "/api/settings/apps") return jsonResponse({
        items: [
          cliCard(app, false),
          mcpCard({ ...mcp, runtime_status: "disconnected" }),
          pluginCard({ ...plugin, enabled: false }),
        ],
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
  });

  it("filters by gateway readiness even when both MCP servers report connected", async () => {
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      if (String(input) === "/api/settings/apps") return jsonResponse({
        items: [mcpCard(mcp, false), mcpCard({ ...mcp, name: "calendar", display_name: "Calendar MCP" }, true)],
      });
      return jsonResponse(settingsPayload());
    }));
    renderSettingsView({ initialSettings: settingsPayload() });
    expect(await screen.findByRole("heading", { name: "Calendar MCP" })).toBeVisible();
    expect(screen.getByRole("switch", { name: "Ready only" })).toBeChecked();
    expect(screen.queryByRole("heading", { name: "Docs MCP" })).not.toBeInTheDocument();
    await showOnlyReadyTools(false);
    expect(screen.getByRole("heading", { name: "Docs MCP" })).toBeVisible();
  });

  it("preserves a manual choice while Apps loads, then defaults to the cached Ready items on re-entry", async () => {
    const client = { status: "open", onStatus: () => () => {} } as unknown as NanobotClient;
    const pending = deferred<Response>();
    const fetchApps = vi.fn(() => pending.promise);
    vi.stubGlobal("fetch", vi.fn((input: RequestInfo | URL) => (
      String(input) === "/api/settings/apps" ? fetchApps() : Promise.resolve(jsonResponse(settingsPayload()))
    )));
    renderSettingsView({ client, initialSettings: settingsPayload() });
    await act(async () => {});
    expect(screen.queryByRole("heading", { name: "Example App" })).not.toBeInTheDocument();
    await selectToolType("CLI Apps");
    await showOnlyReadyTools(false);
    await act(async () => { pending.resolve(jsonResponse({ items: [cliCard(app, false), mcpCard(mcp, true)] })); });
    expect(screen.getByRole("radio", { name: "CLI Apps" })).toBeChecked();
    expect(screen.getByRole("switch", { name: "Ready only" })).not.toBeChecked();
    expect(screen.getByRole("heading", { name: "Example App" })).toBeInTheDocument();

    cleanup();
    renderSettingsView({ client, initialSettings: settingsPayload() });
    expect(screen.getByRole("switch", { name: "Ready only" })).toBeChecked();
    expect(screen.getByRole("heading", { name: "Docs MCP" })).toBeInTheDocument();
    expect(fetchApps).toHaveBeenCalledTimes(1);
  });
});
