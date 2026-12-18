import { act, cleanup, screen } from "@testing-library/react";
import { describe, expect, it, onTestFinished, vi } from "vitest";

import i18n from "@/i18n";
import type { NanobotClient } from "@/lib/nanobot-client";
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
    // NAN-799: Agent Plugin title stacks above its type badge on narrow screens so long plugin names stay readable.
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
