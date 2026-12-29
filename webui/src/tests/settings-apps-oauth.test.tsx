import { act, cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import i18n from "@/i18n";
import {
  installSettingsViewTestHooks,
  jsonResponse,
  renderSettingsView,
  selectToolType,
  showOnlyReadyTools,
  requestMutationMock,
  settingsPayload,
} from "@/tests/settings-test-utils";

const xmindMcpPreset = {
  name: "xmind",
  display_name: "Xmind",
  category: "productivity",
  description: "Create, read, and edit cloud mind maps through Xmind.",
  docs_url: "https://xmind.com/user-guide/xmind-mcp",
  transport: "streamableHttp",
  auth: "oauth" as const,
  use_proxy: false,
  requires: "Xmind account",
  note: "Connects securely in your browser with Xmind OAuth.",
  install_supported: true,
  installed: false,
  configured: false,
  available: false,
  status: "not_installed",
  logo_url: null,
  brand_color: "#F4B41A",
  required_fields: [],
  connection_summary: "",
  enabled_tools: ["*"],
  source: "preset",
};

async function connectXmind() {
  fireEvent.click(await screen.findByRole("button", { name: "Connect Xmind" }));
  const dialog = await screen.findByRole("dialog", { name: "Xmind" });
  fireEvent.click(within(dialog).getByRole("button", { name: "Connect" }));
}

describe("SettingsView Apps catalog", () => {
  installSettingsViewTestHooks();

  function resetSubScenario() {
    cleanup();
    localStorage.removeItem("nanobot-webui.settings-preferences");
    requestMutationMock.mockReset().mockResolvedValue(settingsPayload());
  }

  it("filters tools by type/readiness/search, offers inline proxy setup, and validates required MCP URLs", async () => {
    {
      const figmaLocal = { ...xmindMcpPreset, name: "figma-local", display_name: "Figma local" };
      const figmaConnected = {
        ...xmindMcpPreset, name: "figma-connected", display_name: "Figma connected",
        enabled: true, installed: true, configured: true, status: "configured",
      };
      const cliApp = {
        name: "figma-cli", display_name: "Figma CLI", category: "design", description: "Figma tools",
        requires: "", source: "catalog", entry_point: "figma", install_supported: true,
        installed: true, available: true, status: "installed", skill_installed: false,
      };
      vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url === "/api/settings") return jsonResponse(settingsPayload());
        if (url === "/api/settings/cli-apps") return jsonResponse({
          apps: [
            cliApp,
            { ...cliApp, name: "figma-pending", display_name: "Figma pending", installed: false },
            { ...cliApp, name: "photoshop-cli", display_name: "Photoshop CLI", description: "Photo tools", entry_point: "photoshop" },
          ],
          installed_count: 2,
        });
        if (url === "/api/settings/mcp-presets") return jsonResponse({
          presets: [figmaLocal, figmaConnected], installed_count: 1,
        });
        return { ok: false, status: 404, text: async () => "Not found" } as Response;
      }));

      renderSettingsView({ initialSection: "apps" });
      await showOnlyReadyTools(true);
      fireEvent.change(screen.getByPlaceholderText("Search tools"), { target: { value: "figma" } });
      expect(await screen.findByRole("heading", { name: "Figma connected" })).toBeInTheDocument();
      expect(screen.getByRole("heading", { name: "Figma CLI" })).toBeInTheDocument();
      expect(screen.queryByRole("heading", { name: "Figma local" })).not.toBeInTheDocument();
      expect(screen.queryByRole("heading", { name: "Figma pending" })).not.toBeInTheDocument();
      await waitFor(() => expect(screen.queryByRole("heading", { name: "Photoshop CLI" })).not.toBeInTheDocument());

      await selectToolType("MCP");
      expect(screen.getByRole("switch", { name: "Ready only" })).toBeChecked();
      expect(screen.queryByRole("heading", { name: "Figma local" })).not.toBeInTheDocument();
      expect(screen.queryByRole("heading", { name: "Figma CLI" })).not.toBeInTheDocument();
      await showOnlyReadyTools(false);
      expect(screen.getByRole("heading", { name: "Figma local" })).toBeInTheDocument();
      expect(screen.getByRole("heading", { name: "Figma connected" })).toBeInTheDocument();
      expect(screen.queryByRole("heading", { name: "Figma CLI" })).not.toBeInTheDocument();
      await selectToolType("CLI Apps");
      expect(screen.getByRole("heading", { name: "Figma pending" })).toBeInTheDocument();
      expect(screen.queryByRole("heading", { name: "Figma local" })).not.toBeInTheDocument();
      expect(screen.queryByRole("heading", { name: "Photoshop CLI" })).not.toBeInTheDocument();
      fireEvent.change(screen.getByPlaceholderText("Search tools"), { target: { value: "" } });
      expect(screen.getByRole("heading", { name: "Photoshop CLI" })).toBeInTheDocument();
      expect(screen.queryByRole("heading", { name: "Figma local" })).not.toBeInTheDocument();
      resetSubScenario();
    }

    for (const proxy of [null, "", "  ", "http://127.0.0.1:8080"]) {
      const settings = { ...settingsPayload(), runtime_config: { "network.proxy": proxy } };
      vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url === "/api/settings") return jsonResponse(settings);
        if (url === "/api/settings/cli-apps") return jsonResponse({ apps: [], installed_count: 0 });
        if (url === "/api/settings/mcp-presets") return jsonResponse({ presets: [xmindMcpPreset], installed_count: 0 });
        return { ok: false, status: 404, text: async () => "Not found" } as Response;
      }));
      renderSettingsView({ initialSection: "apps" });
      await selectToolType("MCP");
      await showOnlyReadyTools(false);
      fireEvent.click(await screen.findByRole("button", { name: "Connect Xmind" }));
      const dialog = await screen.findByRole("dialog", { name: "Xmind" });
      const configure = within(dialog).queryByRole("button", { name: "Configure proxy" });
      if (proxy?.trim()) {
        expect(configure, `proxy=${JSON.stringify(proxy)}`).not.toBeInTheDocument();
        expect(within(dialog).getByRole("switch", { name: "Use proxy" })).toBeInTheDocument();
      } else {
        expect(configure, `proxy=${JSON.stringify(proxy)}`).toBeInTheDocument();
        expect(within(dialog).queryByRole("switch", { name: "Use proxy" })).not.toBeInTheDocument();
        fireEvent.click(configure!);
        const setup = await screen.findByRole("dialog", { name: "Shared proxy" });
        expect(dialog).toBeInTheDocument();
        const input = within(setup).getByRole("textbox", { name: "Shared proxy" });
        expect(within(setup).getByText("Shared proxy", { selector: "label" })).toHaveProperty("control", input);
        await waitFor(() => expect(input).toHaveFocus());
        fireEvent.click(within(setup).getByRole("button", { name: "Cancel" }));
        expect(await screen.findByRole("dialog", { name: "Xmind" })).toBe(dialog);
      }
      expect(requestMutationMock).not.toHaveBeenCalled();
      resetSubScenario();
    }

    {
      const metabasePreset = {
        ...xmindMcpPreset,
        name: "metabase",
        display_name: "Metabase",
        description: "Query analytics in your Metabase instance.",
        required_fields: [{
          name: "mcp_url",
          label: "MCP server URL",
          secret: false,
          required: true,
          configured: false,
          placeholder: "https://analytics.example.com/api/metabase-mcp",
          env_var: null,
        }],
      };
      vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url === "/api/settings") return jsonResponse(settingsPayload());
        if (url === "/api/settings/cli-apps") return jsonResponse({ apps: [], installed_count: 0 });
        if (url === "/api/settings/mcp-presets") {
          return jsonResponse({ presets: [metabasePreset], installed_count: 0 });
        }
        return { ok: false, status: 404, text: async () => "Not found" } as Response;
      }));
      vi.stubGlobal("open", vi.fn(() => null));
      requestMutationMock.mockResolvedValue({
        flow_id: "flow-metabase",
        name: "metabase",
        status: "failed",
        error: "Stopped after the authorization request.",
        expires_in: 300,
      });

      renderSettingsView({ initialSection: "apps" });
      await selectToolType("MCP");
      await showOnlyReadyTools(false);
      fireEvent.click(await screen.findByRole("button", { name: "Connect Metabase" }));

      const dialog = await screen.findByRole("dialog", { name: "Metabase" });
      const connect = within(dialog).getByRole("button", { name: "Connect" });
      fireEvent.click(connect);
      expect(within(dialog).getByRole("alert")).toHaveTextContent("Enter MCP server URL.");
      expect(requestMutationMock).not.toHaveBeenCalled();
      expect(window.open).not.toHaveBeenCalled();
      fireEvent.change(within(dialog).getByRole("textbox", { name: "MCP server URL" }), {
        target: { value: "https://analytics.example.com/api/metabase-mcp" },
      });
      expect(connect).toBeEnabled();
      await act(async () => fireEvent.click(connect));

      await waitFor(() => expect(requestMutationMock).toHaveBeenCalledWith(
        "settings.mcp.oauth_start",
        { name: "metabase", mcp_url: "https://analytics.example.com/api/metabase-mcp", use_proxy: "false" },
        expect.any(Number),
      ));
    }
  });

  it("supports OAuth proxy pre-selection, pasted callback completion, and custom remote OAuth config", async () => {
    {
      let connected = false;
      const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url === "/api/settings") return jsonResponse(settingsPayload());
        if (url === "/api/settings/cli-apps") return jsonResponse({ apps: [], installed_count: 0 });
        if (url === "/api/settings/mcp-presets") {
          return jsonResponse({
            presets: [connected
              ? {
                ...xmindMcpPreset,
                installed: true,
                configured: true,
                available: true,
                status: "configured",
                connection_summary: "https://app.xmind.com/api/mcp",
                use_proxy: true,
              }
              : xmindMcpPreset],
            installed_count: connected ? 1 : 0,
          });
        }
        if (url === "/api/settings/mcp-oauth/status?flow_id=flow-123") {
          connected = true;
          return jsonResponse({
            flow_id: "flow-123",
            name: "xmind",
            status: "connected",
            expires_in: 295,
            hot_reload: {
              ok: false,
              requires_restart: false,
              connected: ["xmind"],
              failed: ["notion"],
              message: "MCP config reloaded, but some servers did not connect: notion",
            },
          });
        }
        return { ok: false, status: 404, text: async () => "Not found" } as Response;
      });
      vi.stubGlobal("fetch", fetchMock);
      requestMutationMock.mockImplementation(async (action: string) => {
        if (action === "settings.mcp.oauth_start") {
          return {
            flow_id: "flow-123",
            name: "xmind",
            status: "authorization_required",
            expires_in: 300,
            authorization_url: "https://accounts.xmind.test/authorize?state=state-123",
          };
        }
        return settingsPayload();
      });
      const replace = vi.fn();
      const popup = {
        opener: window,
        closed: false,
        location: { replace },
        document: { title: "", body: { textContent: "" } },
        focus: vi.fn(),
        close: vi.fn(),
      };
      const open = vi.fn(() => popup);
      vi.stubGlobal("open", open);

      renderSettingsView({ initialSection: "apps" });
      await selectToolType("MCP");
      await showOnlyReadyTools(false);
      expect(screen.getByText("MCP tools")).toBeInTheDocument();
      const connectButton = await screen.findByRole("button", { name: "Connect Xmind" });
      expect(connectButton).toHaveTextContent("Connect");
      fireEvent.click(connectButton);
      const dialog = await screen.findByRole("dialog", { name: "Xmind" });
      expect(open).not.toHaveBeenCalled();
      expect(requestMutationMock).not.toHaveBeenCalled();
      const useProxy = within(dialog).getByRole("switch", { name: "Use proxy" });
      expect(useProxy).not.toBeChecked();
      expect(within(dialog).queryByRole("textbox", { name: /proxy/i })).not.toBeInTheDocument();
      fireEvent.click(useProxy);
      fireEvent.click(within(dialog).getByRole("button", { name: "Connect" }));
      await waitFor(() => expect(requestMutationMock).toHaveBeenCalledWith(
        "settings.mcp.oauth_start", { name: "xmind", use_proxy: "true" }, 30_000,
      ));

      expect(open).toHaveBeenCalledWith(
        "about:blank",
        "nanobot-mcp-oauth",
        "popup,width=560,height=720,resizable=yes,scrollbars=yes",
      );
      await waitFor(() => expect(replace).toHaveBeenCalledWith(
        "https://accounts.xmind.test/authorize?state=state-123",
      ));
      expect(popup.opener).toBeNull();
      expect(screen.getByRole("status", { name: "OAuth sign-in" })).toHaveTextContent(
        "Complete sign-in in the browser window.",
      );
      expect(screen.getByRole("button", { name: "Xmind" })).toHaveAccessibleDescription(
        "Connecting",
      );
      expect(screen.getByRole("button", { name: "Cancel" })).toBeInTheDocument();

      expect(await screen.findByRole("button", { name: "Manage Xmind" }, { timeout: 2500 }))
        .toHaveTextContent("Manage");
      expect(popup.close).toHaveBeenCalledTimes(1);
      fireEvent.click(screen.getByRole("button", { name: "Manage Xmind" }));
      fireEvent.click(screen.getByRole("tab", { name: "Connection" }));
      expect(screen.getByRole("switch", { name: "Use proxy" })).toBeChecked();
      expect(replace).toHaveBeenCalledTimes(1);
      expect(fetchMock).toHaveBeenCalledWith(
        "/api/settings/mcp-oauth/status?flow_id=flow-123",
        expect.objectContaining({ headers: { Authorization: "Bearer tok" } }),
      );
      resetSubScenario();
    }

    {
      const customPreset = {
        ...xmindMcpPreset,
        name: "team-mcp",
        display_name: "team-mcp",
        source: "custom",
        installed: true,
        use_proxy: true,
        status: "authorization_required",
        connection_summary: "https://mcp.example.com/mcp",
      };
      vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url === "/api/settings") return jsonResponse(settingsPayload());
        if (url === "/api/settings/cli-apps") return jsonResponse({ apps: [], installed_count: 0 });
        if (url === "/api/settings/mcp-presets") return jsonResponse({ presets: [], installed_count: 0 });
        return { ok: false, status: 404, text: async () => "Not found" } as Response;
      }));
      requestMutationMock.mockImplementation(async (action: string) => {
        if (action === "settings.mcp.custom") {
          return {
            presets: [customPreset],
            installed_count: 1,
            hot_reload: {
              ok: false,
              message: "MCP config reloaded, but some servers did not connect: team-mcp",
              failed: ["team-mcp"],
            },
            last_action: { ok: true, message: "Saved custom MCP server team-mcp." },
          };
        }
        return settingsPayload();
      });

      renderSettingsView({ initialSection: "apps" });
      await selectToolType("MCP");
      await showOnlyReadyTools(false);
      fireEvent.click(await screen.findByRole("button", { name: "Custom" }));

      fireEvent.change(screen.getByLabelText("Server name"), { target: { value: "team-mcp" } });
      fireEvent.click(screen.getByRole("button", { name: "HTTP" }));
      fireEvent.change(screen.getByLabelText("URL"), { target: { value: "https://mcp.example.com/mcp" } });

      const authentication = screen.getByRole("group", { name: "Authentication" });
      const oauth = within(authentication).getByRole("button", { name: "OAuth" });
      expect(oauth).toHaveAttribute("aria-pressed", "false");

      fireEvent.click(within(authentication).getByRole("button", { name: "Headers" }));
      fireEvent.change(screen.getByLabelText("Headers (JSON)"), {
        target: { value: '{"Authorization":"Bearer stale"}' },
      });
      expect(screen.getByText("Enter the headers required by the service.")).toBeInTheDocument();

      fireEvent.click(oauth);
      expect(oauth).toHaveAttribute("aria-pressed", "true");
      expect(screen.getByText("Save the server, then select Connect to sign in.")).toBeInTheDocument();

      fireEvent.click(screen.getByRole("switch", { name: "Use proxy" }));
      fireEvent.click(screen.getByRole("button", { name: "Save MCP server" }));

      await waitFor(() => {
        const saveCall = requestMutationMock.mock.calls.find(([action]) => action === "settings.mcp.custom");
        expect(saveCall).toBeDefined();
        const values = saveCall?.[1] as Record<string, string>;
        expect(values).toMatchObject({
          name: "team-mcp",
          transport: "streamableHttp",
          url: "https://mcp.example.com/mcp",
          auth: "oauth",
          use_proxy: "true",
        });
        expect(values).not.toHaveProperty("headers");
        expect(saveCall?.[2]).toBe(20_000);
      });
      fireEvent.click(await screen.findByRole("button", { name: "Connect team-mcp" }));
      const connection = await screen.findByRole("dialog", { name: "team-mcp" });
      expect(within(connection).getByRole("switch", { name: "Use proxy" })).toBeChecked();
      expect(requestMutationMock).not.toHaveBeenCalledWith("settings.mcp.oauth_start", expect.anything(), expect.anything());
      resetSubScenario();
    }

    {
      let completed = false;
      const callbackUrl = "http://127.0.0.1:8765/auth/mcp/callback?code=oauth-code&state=manual-state";
      vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url === "/api/settings") return jsonResponse(settingsPayload());
        if (url === "/api/settings/cli-apps") return jsonResponse({ apps: [], installed_count: 0 });
        if (url === "/api/settings/mcp-presets") {
          return jsonResponse({
            presets: [completed
              ? {
                ...xmindMcpPreset,
                installed: true,
                configured: true,
                available: true,
                status: "configured",
                connection_summary: "https://app.xmind.com/api/mcp",
              }
              : xmindMcpPreset],
            installed_count: completed ? 1 : 0,
          });
        }
        if (url === "/api/settings/mcp-oauth/status?flow_id=flow-manual") {
          return jsonResponse({
            flow_id: "flow-manual",
            name: "xmind",
            status: completed ? "connected" : "authorization_required",
            expires_in: 298,
            completion_input: "callback_url",
            authorization_url: completed
              ? undefined
              : "https://accounts.xmind.test/authorize?state=manual-state",
            hot_reload: completed ? { ok: true, requires_restart: false } : undefined,
          });
        }
        return { ok: false, status: 404, text: async () => "Not found" } as Response;
      }));
      requestMutationMock.mockImplementation(async (action: string) => {
        if (action === "settings.mcp.oauth_start") {
          return {
            flow_id: "flow-manual",
            name: "xmind",
            status: "authorization_required",
            expires_in: 300,
            completion_input: "callback_url",
            authorization_url: "https://accounts.xmind.test/authorize?state=manual-state",
          };
        }
        if (action === "settings.mcp.oauth_complete") {
          completed = true;
          return {
            flow_id: "flow-manual",
            name: "xmind",
            status: "connecting",
            expires_in: 299,
            completion_input: "callback_url",
          };
        }
        return settingsPayload();
      });
      const popup = {
        opener: window,
        closed: false,
        location: { replace: vi.fn() },
        document: { title: "", body: { textContent: "" } },
        focus: vi.fn(),
        close: vi.fn(),
      };
      vi.stubGlobal("open", vi.fn(() => popup));

      renderSettingsView({ initialSection: "apps" });
      await selectToolType("MCP");
      await showOnlyReadyTools(false);
      await connectXmind();

      const callbackInput = await screen.findByRole("textbox", { name: "Callback URL" });
      expect(screen.getByText(/localhost page will not load/i)).toBeInTheDocument();
      expect(screen.getByRole("status", { name: "OAuth sign-in" })).toHaveTextContent(
        "Finish signing in, then paste the callback URL into nanobot.",
      );

      fireEvent.change(callbackInput, { target: { value: callbackUrl } });
      fireEvent.click(screen.getByRole("button", { name: "Finish sign-in" }));

      await waitFor(() => expect(requestMutationMock).toHaveBeenCalledWith(
        "settings.mcp.oauth_complete",
        { flow_id: "flow-manual", callback_url: callbackUrl },
        20_000,
      ));
      expect(await screen.findByRole("button", { name: "Manage Xmind" }, { timeout: 2500 }))
        .toHaveTextContent("Manage");
      expect(popup.close).toHaveBeenCalledTimes(1);
    }
  });

  it("reports runtime failures, refreshes connecting snapshots, and reconnects unusable custom MCPs", async () => {
    {
      const failedPreset = {
        ...xmindMcpPreset,
        installed: true,
        configured: true,
        available: true,
        status: "configured",
        runtime_status: "failed",
        connection_summary: "https://app.xmind.com/api/mcp",
      };
      vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url === "/api/settings") return jsonResponse(settingsPayload());
        if (url === "/api/settings/cli-apps") return jsonResponse({ apps: [], installed_count: 0 });
        if (url === "/api/settings/mcp-presets") return jsonResponse({ presets: [failedPreset], installed_count: 1 });
        return { ok: false, status: 404, text: async () => "Not found" } as Response;
      }));
      vi.stubGlobal("open", vi.fn(() => null));
      requestMutationMock.mockRejectedValueOnce(new Error("Stopped after request assertion"));

      renderSettingsView({ initialSection: "apps" });
      await showOnlyReadyTools(true);
      expect(await screen.findByText("No tools are ready yet")).toBeInTheDocument();

      await selectToolType("MCP");
      await showOnlyReadyTools(false);

      const heading = await screen.findByRole("heading", { name: "Xmind" });
      const row = heading.closest("article");
      expect(row).not.toBeNull();
      expect(row?.parentElement).toHaveClass("xl:grid-cols-2");
      const failed = within(row as HTMLElement).getByText("Connection failed");
      expect(failed.closest("button")).toHaveAccessibleName("Xmind");
      expect(failed.closest("p")?.querySelector('[data-icon="alert-triangle"]')).not.toBeNull();
      expect(row?.querySelector('[data-icon="check"]')).toBeNull();
      expect(within(row as HTMLElement).getByRole("button", { name: "Manage Xmind" })).toHaveTextContent("Fix connection");

      await act(async () => { await i18n.changeLanguage("zh-CN"); });
      try {
        expect(within(row as HTMLElement).getByText("连接失败")).toBeInTheDocument();
        const manage = within(row as HTMLElement).getByRole("button", { name: "管理 Xmind" });
        expect(manage).toHaveTextContent("修复连接");
        fireEvent.click(manage);
        const dialog = screen.getByRole("dialog", { name: "Xmind" });
        expect(within(dialog).getByRole("tab", { name: "连接" })).toHaveAttribute("aria-selected", "true");
        expect(within(dialog).getByText("创建、读取和编辑云端思维导图")).toHaveClass("sr-only");
        expect(within(dialog).getByText("连接失败", { exact: true })).toBeInTheDocument();
        expect(within(dialog).getByRole("button", { name: "移除连接" })).toBeInTheDocument();
        const reconnect = within(dialog).getByRole("button", { name: "重新连接" });
        fireEvent.click(reconnect);

        await waitFor(() => expect(requestMutationMock).toHaveBeenCalledWith(
          "settings.mcp.oauth_start",
          { name: "xmind", reset: true, use_proxy: "false" },
          30_000,
        ));
      } finally {
        await act(async () => { await i18n.changeLanguage("en"); });
      }
      resetSubScenario();
    }

    {
      const failedPreset = {
        ...xmindMcpPreset,
        installed: true,
        configured: false,
        available: false,
        status: "authorization_required",
        runtime_status: "failed",
        connection_summary: "https://app.xmind.com/api/mcp",
      };
      vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url === "/api/settings") return jsonResponse(settingsPayload());
        if (url === "/api/settings/cli-apps") return jsonResponse({ apps: [], installed_count: 0 });
        if (url === "/api/settings/mcp-presets") return jsonResponse({ presets: [failedPreset], installed_count: 1 });
        return { ok: false, status: 404, text: async () => "Not found" } as Response;
      }));

      renderSettingsView({ initialSection: "apps" });
      await selectToolType("MCP");
      await showOnlyReadyTools(false);

      const heading = await screen.findByRole("heading", { name: "Xmind" });
      const row = heading.closest("article");
      expect(row).not.toBeNull();
      expect(within(row as HTMLElement).getByText("Connection failed")).toBeInTheDocument();
      expect(within(row as HTMLElement).getByRole("button", { name: "Manage Xmind" }))
        .toHaveTextContent("Fix connection");
      resetSubScenario();
    }

    {
      const connectingPreset = {
        ...xmindMcpPreset,
        installed: true,
        configured: true,
        available: true,
        status: "configured",
        runtime_status: "connecting",
        connection_summary: "https://app.xmind.com/api/mcp",
      };
      let mcpPresetRequests = 0;
      vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url === "/api/settings") return jsonResponse(settingsPayload());
        if (url === "/api/settings/cli-apps") return jsonResponse({ apps: [], installed_count: 0 });
        if (url === "/api/settings/mcp-presets") {
          mcpPresetRequests += 1;
          return jsonResponse({
            presets: [{
              ...connectingPreset,
              runtime_status: mcpPresetRequests === 1 ? "connecting" : "connected",
            }],
            installed_count: 1,
          });
        }
        return { ok: false, status: 404, text: async () => "Not found" } as Response;
      }));

      const client = { requestMutation: requestMutationMock, status: "open", onStatus: () => () => {} } as never;
      renderSettingsView({ client, initialSection: "apps" });
      await selectToolType("MCP");
      await showOnlyReadyTools(false);

      expect(await screen.findByRole("button", { name: "Xmind" }))
        .toHaveAccessibleDescription("Connecting");
      cleanup();
      renderSettingsView({ client, initialSection: "apps", initialSettings: settingsPayload() });
      await selectToolType("MCP");
      expect(screen.getByRole("button", { name: "Xmind" })).toHaveAccessibleDescription("Connecting");
      expect(mcpPresetRequests).toBe(1);
      expect(await screen.findByRole(
        "button",
        { name: "Manage Xmind" },
        { timeout: 2_500 },
      )).toHaveTextContent("Manage");
      expect(mcpPresetRequests).toBe(2);

      await showOnlyReadyTools(true);
      expect(await screen.findByRole("heading", { name: "Xmind" })).toBeInTheDocument();
      resetSubScenario();
    }

    for (const runtime of [
      { runtime_status: "failed" },
      { runtime_status: "connected", proxy_apply_status: "failed" },
    ]) {
      const failedCustom = {
        ...xmindMcpPreset,
        name: "team-docs",
        display_name: "team-docs",
        auth: null,
        source: "custom",
        installed: true,
        configured: true,
        available: true,
        status: "configured",
        ...runtime,
        connection_summary: "https://mcp.example.com/mcp",
      };
      const connectedCustom = { ...failedCustom, runtime_status: "connected", proxy_apply_status: "applied" };
      vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url === "/api/settings") return jsonResponse(settingsPayload());
        if (url === "/api/settings/cli-apps") return jsonResponse({ apps: [], installed_count: 0 });
        if (url === "/api/settings/mcp-presets") return jsonResponse({ presets: [failedCustom], installed_count: 1 });
        return { ok: false, status: 404, text: async () => "Not found" } as Response;
      }));
      requestMutationMock.mockResolvedValueOnce({
        presets: [connectedCustom],
        installed_count: 1,
        requires_restart: false,
        hot_reload: {
          ok: true,
          message: "MCP connections refreshed without restarting nanobot.",
          connected: ["team-docs"],
          failed: [],
        },
        last_action: { ok: true, message: "Retried connection for MCP server team-docs." },
      });

      renderSettingsView({ initialSection: "apps" });
      await selectToolType("MCP");
      await showOnlyReadyTools(true);
      expect(await screen.findByText("No tools are ready yet"), runtime.runtime_status).toBeInTheDocument();
      await showOnlyReadyTools(false);
      expect(await screen.findByText("Connection failed")).toBeInTheDocument();

      fireEvent.click(screen.getByRole("button", { name: "Manage team-docs" }));
      fireEvent.click(within(screen.getByRole("dialog", { name: "team-docs" }))
        .getByRole("button", { name: "Reconnect" }));

      await waitFor(() => expect(requestMutationMock).toHaveBeenCalledWith(
        "settings.mcp.reconnect",
        { name: "team-docs" },
        20_000,
      ));
      const connected = await screen.findByRole("button", { name: "Manage team-docs" });
      expect(connected).toHaveTextContent("Manage");
      await selectToolType("All");
      await showOnlyReadyTools(true);
      const readyHeading = await screen.findByRole("heading", { name: "team-docs" });
      expect(within(readyHeading.closest("article") as HTMLElement).getByText("MCP")).toBeInTheDocument();
      resetSubScenario();
    }
  });

  it("reads back proxy changes based on status code and silently removes MCP connections", async () => {
    for (const { status, message, timeout } of [
      { status: 504, message: "No reply", timeout: true },
      { status: 400, message: "WebUI request timed out after 20000ms", timeout: false },
    ]) {
      let submitted = false;
      let readsAfterSubmit = 0;
      const settings = { ...settingsPayload(), runtime_config: { "network.proxy": "http://proxy.test:8080" } };
      vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url === "/api/settings") return jsonResponse(settings);
        if (url === "/api/settings/cli-apps") return jsonResponse({ apps: [], installed_count: 0 });
        if (url === "/api/settings/mcp-presets") {
          const applying = submitted && ++readsAfterSubmit === 1;
          return jsonResponse({ presets: [{
            ...xmindMcpPreset, installed: true, configured: true, status: "configured", use_proxy: submitted,
            runtime_status: applying ? "connecting" : "connected", proxy_apply_status: applying ? "applying" : "applied",
          }], installed_count: 1 });
        }
        return jsonResponse({});
      }));
      requestMutationMock.mockImplementation(async () => {
        submitted = true;
        throw Object.assign(new Error(message), { status });
      });
      renderSettingsView({ initialSection: "apps" });
      await showOnlyReadyTools(true);
      fireEvent.click(await screen.findByRole("button", { name: "Manage Xmind" }));
      const dialog = await screen.findByRole("dialog", { name: "Xmind" });
      fireEvent.click(within(dialog).getByRole("tab", { name: "Connection" }));
      fireEvent.click(within(dialog).getByRole("switch", { name: "Use proxy" }));
      const notice = await screen.findByRole("alert");
      expect(notice).toHaveTextContent(timeout ? i18n.t("settings.mcp.requestTimeout") : message);
      expect(notice.closest('body > [data-toast-viewport="catalog"] [data-toast-tone="error"]'), `status=${status}`).not.toBeNull();
      if (timeout) {
        expect(await within(dialog).findByText(i18n.t("settings.mcp.connectingLabel"), { exact: true })).toBeInTheDocument();
        await waitFor(() => expect(readsAfterSubmit).toBe(2), { timeout: 2500 });
        expect(within(dialog).getByRole("switch", { name: "Use proxy" })).toBeChecked();
      } else {
        expect(readsAfterSubmit).toBe(0);
        expect(within(dialog).getByRole("switch", { name: "Use proxy" })).not.toBeChecked();
      }
      expect(requestMutationMock.mock.calls.map(([action]) => action)).toEqual(["settings.mcp.proxy"]);
      resetSubScenario();
    }

    {
      vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url === "/api/settings") return jsonResponse(settingsPayload());
        if (url === "/api/settings/cli-apps") return jsonResponse({ apps: [], installed_count: 0 });
        if (url === "/api/settings/mcp-presets") {
          return jsonResponse({
            presets: [{
              ...xmindMcpPreset,
              installed: true,
              configured: true,
              available: true,
              status: "configured",
              connection_summary: "https://app.xmind.com/api/mcp",
            }],
            installed_count: 1,
          });
        }
        return { ok: false, status: 404, text: async () => "Not found" } as Response;
      }));
      requestMutationMock.mockResolvedValueOnce({
        presets: [xmindMcpPreset],
        installed_count: 0,
        requires_restart: false,
        hot_reload: {
          ok: true,
          message: "MCP config reloaded without restarting nanobot.",
        },
        last_action: {
          ok: true,
          message: "Removed MCP preset for Xmind. MCP config reloaded without restarting nanobot.",
          removed: true,
        },
      });

      renderSettingsView({ initialSection: "apps" });
      await selectToolType("MCP");
      await showOnlyReadyTools(false);
      fireEvent.click(await screen.findByRole("button", { name: "Manage Xmind" }));
      const dialog = screen.getByRole("dialog", { name: "Xmind" });
      fireEvent.click(within(dialog).getByRole("tab", { name: "Connection" }));
      fireEvent.click(within(dialog).getByRole("button", { name: "Remove connection" }));
      const removeConfirm = await screen.findByRole("alertdialog", { name: "Remove Xmind?" });
      fireEvent.click(within(removeConfirm).getByRole("button", { name: "Remove" }));

      await waitFor(() => expect(requestMutationMock).toHaveBeenCalledWith(
        "settings.mcp.remove",
        { name: "xmind" },
        20_000,
      ));
      expect(await screen.findByRole("button", { name: "Connect Xmind" })).toBeInTheDocument();
    }
  });

  it("handles OAuth popup cancellation, blocked-popup recovery, and COOP-isolated tabs", async () => {
    {
      vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url === "/api/settings") return jsonResponse(settingsPayload());
        if (url === "/api/settings/cli-apps") return jsonResponse({ apps: [], installed_count: 0 });
        if (url === "/api/settings/mcp-presets") return jsonResponse({ presets: [xmindMcpPreset], installed_count: 0 });
        if (url === "/api/settings/mcp-oauth/status?flow_id=flow-cancel") return new Promise<Response>(() => {});
        return { ok: false, status: 404, text: async () => "Not found" } as Response;
      }));
      requestMutationMock.mockImplementation(async (action: string) => {
        if (action === "settings.mcp.oauth_start") {
          return {
            flow_id: "flow-cancel",
            name: "xmind",
            status: "authorization_required",
            expires_in: 300,
            authorization_url: "https://accounts.xmind.test/authorize?state=cancel",
          };
        }
        if (action === "settings.mcp.oauth_cancel") {
          return {
            flow_id: "flow-cancel",
            name: "xmind",
            status: "cancelled",
            expires_in: 299,
          };
        }
        return settingsPayload();
      });
      const popup = {
        opener: window,
        closed: false,
        location: { replace: vi.fn() },
        document: { title: "", body: { textContent: "" } },
        focus: vi.fn(),
        close: vi.fn(),
      };
      vi.stubGlobal("open", vi.fn(() => popup));

      renderSettingsView({ initialSection: "apps" });
      await selectToolType("MCP");
      await showOnlyReadyTools(false);
      await connectXmind();

      const cancelButton = await screen.findByRole("button", { name: "Cancel" });
      expect(screen.getByRole("button", { name: "Xmind" })).toHaveAccessibleDescription("Connecting");
      popup.closed = true;
      fireEvent.click(cancelButton);

      await waitFor(() => expect(requestMutationMock).toHaveBeenCalledWith(
        "settings.mcp.oauth_cancel",
        { flow_id: "flow-cancel" },
        20_000,
      ));
      expect(await screen.findByRole("button", { name: "Connect Xmind" })).toBeInTheDocument();
      expect(popup.close).not.toHaveBeenCalled();
      resetSubScenario();
    }

    {
      vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url === "/api/settings") return jsonResponse(settingsPayload());
        if (url === "/api/settings/cli-apps") return jsonResponse({ apps: [], installed_count: 0 });
        if (url === "/api/settings/mcp-presets") return jsonResponse({ presets: [xmindMcpPreset], installed_count: 0 });
        return new Promise<Response>(() => {});
      }));
      requestMutationMock.mockImplementation(async (action: string) => {
        if (action === "settings.mcp.oauth_start") {
          return {
            flow_id: "flow-blocked",
            name: "xmind",
            status: "authorization_required",
            expires_in: 300,
            authorization_url: "https://accounts.xmind.test/authorize?state=blocked",
          };
        }
        return settingsPayload();
      });
      const popup = {
        opener: window,
        closed: false,
        location: { replace: vi.fn() },
        focus: vi.fn(),
        close: vi.fn(),
      };
      const open = vi.fn().mockReturnValueOnce(null).mockReturnValueOnce(popup);
      vi.stubGlobal("open", open);

      renderSettingsView({ initialSection: "apps" });
      await selectToolType("MCP");
      await showOnlyReadyTools(false);
      await connectXmind();

      const continueButton = await screen.findByRole("button", { name: "Continue sign-in" });
      expect(screen.getByRole("status", { name: "OAuth sign-in" })).toHaveTextContent("Open the sign-in page to continue.");
      expect(screen.getByRole("button", { name: "Cancel" })).toBeInTheDocument();
      fireEvent.click(continueButton);
      expect(open).toHaveBeenLastCalledWith(
        "https://accounts.xmind.test/authorize?state=blocked",
        "nanobot-mcp-oauth",
        "popup,width=560,height=720,resizable=yes,scrollbars=yes",
      );
      expect(screen.getByRole("button", { name: "Cancel" })).toBeInTheDocument();
      resetSubScenario();
    }

    {
      let popupIsolated = false;
      let statusCalls = 0;
      vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url === "/api/settings") return jsonResponse(settingsPayload());
        if (url === "/api/settings/cli-apps") return jsonResponse({ apps: [], installed_count: 0 });
        if (url === "/api/settings/mcp-presets") return jsonResponse({ presets: [xmindMcpPreset], installed_count: 0 });
        if (url === "/api/settings/mcp-oauth/status?flow_id=flow-coop") {
          statusCalls += 1;
          return jsonResponse({
            flow_id: "flow-coop",
            name: "xmind",
            status: statusCalls === 1 ? "authorization_required" : "failed",
            expires_in: 299,
            error: statusCalls === 1 ? undefined : "Cancelled for test cleanup.",
            authorization_url: statusCalls === 1
              ? "https://accounts.xmind.test/authorize?state=coop"
              : undefined,
          });
        }
        return { ok: false, status: 404, text: async () => "Not found" } as Response;
      }));
      requestMutationMock.mockImplementation(async (action: string) => {
        if (action === "settings.mcp.oauth_start") {
          return {
            flow_id: "flow-coop",
            name: "xmind",
            status: "authorization_required",
            expires_in: 300,
            authorization_url: "https://accounts.xmind.test/authorize?state=coop",
          };
        }
        return settingsPayload();
      });
      const popup = {
        opener: window,
        get closed() {
          return popupIsolated;
        },
        location: {
          replace: vi.fn(() => {
            popupIsolated = true;
          }),
        },
        document: { title: "", body: { textContent: "" } },
        focus: vi.fn(),
        close: vi.fn(),
      };
      vi.stubGlobal("open", vi.fn(() => popup));

      renderSettingsView({ initialSection: "apps" });
      await selectToolType("MCP");
      await showOnlyReadyTools(false);
      await connectXmind();

      await waitFor(() => expect(statusCalls).toBe(1), { timeout: 2000 });
      expect(screen.getByRole("status", { name: "OAuth sign-in" })).toHaveTextContent(
        "Complete sign-in in the browser window.",
      );
      expect(screen.getByRole("button", { name: "Cancel" })).toBeInTheDocument();
    }
  });

  it("aborts MCP OAuth polling on unmount and isolates concurrent action busy states across items", async () => {
    let resolveStatus!: (response: Response) => void;
    let statusCalls = 0;
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === "/api/settings") return jsonResponse(settingsPayload());
      if (url === "/api/settings/cli-apps") return jsonResponse({ apps: [], installed_count: 0 });
      if (url === "/api/settings/mcp-presets") return jsonResponse({ presets: [xmindMcpPreset], installed_count: 0 });
      if (url === "/api/settings/mcp-oauth/status?flow_id=flow-unmount") {
        statusCalls += 1;
        return new Promise<Response>((resolve) => {
          resolveStatus = resolve;
        });
      }
      return { ok: false, status: 404, text: async () => "Not found" } as Response;
    }));
    requestMutationMock.mockImplementation(async (action: string) => {
      if (action === "settings.mcp.oauth_start") {
        return {
          flow_id: "flow-unmount", name: "xmind", status: "authorization_required", expires_in: 300,
          authorization_url: "https://accounts.xmind.test/authorize?state=unmount",
        };
      }
      return settingsPayload();
    });
    vi.stubGlobal("open", vi.fn(() => null));
    const view = renderSettingsView({ initialSection: "apps" });
    await selectToolType("MCP");
    await showOnlyReadyTools(false);
    await connectXmind();
    await waitFor(() => expect(statusCalls).toBe(1), { timeout: 2500 });
    view.unmount();
    resolveStatus(jsonResponse({
      flow_id: "flow-unmount", name: "xmind", status: "authorization_required", expires_in: 300,
      authorization_url: "https://accounts.xmind.test/authorize?state=unmount",
    }));
    await new Promise((resolve) => setTimeout(resolve, 950));
    expect(statusCalls).toBe(1);
    resetSubScenario();

    const firstPreset = { ...xmindMcpPreset, transport: "stdio" as const, auth: null, required_fields: [] };
    const secondPreset = { ...firstPreset, name: "linear", display_name: "Linear" };
    let resolveFirst!: (value: unknown) => void;
    let resolveSecond!: (value: unknown) => void;
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === "/api/settings") return jsonResponse(settingsPayload());
      if (url === "/api/settings/cli-apps") return jsonResponse({ apps: [], installed_count: 0 });
      if (url === "/api/settings/mcp-presets") return jsonResponse({ presets: [firstPreset, secondPreset], installed_count: 0 });
      return jsonResponse({});
    }));
    requestMutationMock.mockImplementation((_action: string, args: { name?: string }) => {
      if (args.name === "xmind") return new Promise((resolve) => { resolveFirst = resolve; });
      return new Promise((resolve) => { resolveSecond = resolve; });
    });
    renderSettingsView({ initialSection: "apps" });
    await selectToolType("MCP");
    await showOnlyReadyTools(false);
    fireEvent.click(await screen.findByRole("button", { name: "Connect Xmind" }));
    fireEvent.click(screen.getByRole("button", { name: "Connect Linear" }));
    await waitFor(() => expect(requestMutationMock).toHaveBeenCalledTimes(2));
    expect(screen.getByRole("button", { name: "Connect Xmind" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Connect Linear" })).toBeDisabled();

    await act(async () => {
      resolveFirst({ presets: [{ ...firstPreset, installed: true, configured: true, status: "configured" }, secondPreset], installed_count: 1 });
    });
    await waitFor(() => expect(screen.getByRole("button", { name: "Manage Xmind" })).toBeEnabled());
    expect(screen.getByRole("button", { name: "Connect Linear" })).toBeDisabled();

    await act(async () => {
      resolveSecond({
        presets: [
          { ...firstPreset, installed: true, configured: true, status: "configured" },
          { ...secondPreset, installed: true, configured: true, status: "configured" },
        ],
        installed_count: 2,
      });
    });
    await waitFor(() => expect(screen.getByRole("button", { name: "Manage Linear" })).toBeEnabled());
  });

  it("shows interactive JSON summary triggers and validates MCP JSON live before allowing confirmation", async () => {
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === "/api/settings") return jsonResponse(settingsPayload());
      if (url === "/api/settings/cli-apps") return jsonResponse({ apps: [], installed_count: 0 });
      if (url === "/api/settings/mcp-presets") return jsonResponse({ presets: [], installed_count: 0 });
      return { ok: false, status: 404, text: async () => "Not found" } as Response;
    }));

    renderSettingsView({ initialSection: "apps" });
    await selectToolType("MCP");
    fireEvent.click(await screen.findByRole("button", { name: "Custom" }));
    fireEvent.click(screen.getByRole("button", { name: "Advanced options" }));

    const argsTrigger = screen.getByLabelText("Arguments (JSON)");
    expect(argsTrigger).toHaveTextContent("Empty");
    fireEvent.click(argsTrigger);
    const argsDialog = await screen.findByRole("dialog", { name: "Arguments (JSON)" });
    const argsTextarea = within(argsDialog).getByRole("textbox", { name: "Arguments (JSON)" });
    const argsSave = within(argsDialog).getByRole("button", { name: "Save" });

    fireEvent.change(argsTextarea, { target: { value: "{bad" } });
    const argsAlert = within(argsDialog).getByRole("alert");
    expect(argsAlert).toHaveTextContent("Enter valid JSON syntax.");
    expect(argsAlert).toHaveClass("text-xs", "text-destructive");
    expect(argsSave).toBeDisabled();

    fireEvent.change(argsTextarea, { target: { value: '{"not":"array"}' } });
    expect(within(argsDialog).getByRole("alert")).toHaveTextContent(/JSON array/i);
    expect(argsSave).toBeDisabled();

    fireEvent.change(argsTextarea, { target: { value: '["-y","docs-mcp"]' } });
    expect(within(argsDialog).queryByRole("alert")).not.toBeInTheDocument();
    expect(argsSave).toBeEnabled();
    fireEvent.click(argsSave);
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Arguments (JSON)" })).not.toBeInTheDocument());
    expect(screen.getByLabelText("Arguments (JSON)")).toHaveTextContent("Entries: 2");

    fireEvent.click(screen.getByRole("button", { name: "HTTP" }));
    fireEvent.click(within(screen.getByRole("group", { name: "Authentication" })).getByRole("button", { name: "Headers" }));
    const headersTrigger = screen.getByLabelText("Headers (JSON)");
    expect(headersTrigger).toHaveTextContent("Empty");
    fireEvent.click(headersTrigger);
    const headersDialog = await screen.findByRole("dialog", { name: "Headers (JSON)" });
    const headersTextarea = within(headersDialog).getByRole("textbox", { name: "Headers (JSON)" });
    const headersSave = within(headersDialog).getByRole("button", { name: "Save" });

    fireEvent.change(headersTextarea, { target: { value: '["wrong"]' } });
    expect(within(headersDialog).getByRole("alert")).toHaveTextContent(/JSON object/i);
    expect(headersSave).toBeDisabled();

    fireEvent.change(headersTextarea, { target: { value: '{"Authorization":"Bearer tok","X-Team":"core"}' } });
    expect(within(headersDialog).queryByRole("alert")).not.toBeInTheDocument();
    expect(headersSave).toBeEnabled();
    fireEvent.click(headersSave);
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Headers (JSON)" })).not.toBeInTheDocument());
    expect(screen.getByLabelText("Headers (JSON)")).toHaveTextContent("Entries: 2");
  });
});
