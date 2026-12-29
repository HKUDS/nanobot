import { act, cleanup, fireEvent, render, renderHook, screen, waitFor, within } from "@testing-library/react";
import { useState } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import {
  McpManagementDialog,
  type McpManagementTab,
} from "@/components/settings/system/McpManagementDialog";
import { createSystemSettingsActions } from "@/components/settings/system/createSystemSettingsActions";
import { useSystemSettingsState } from "@/components/settings/system/useSystemSettingsState";
import i18n from "@/i18n";
import { NanobotClient } from "@/lib/nanobot-client";
import { getToolsCatalog } from "@/lib/tools-catalog-cache";
import type { McpPresetInfo, McpPresetsPayload } from "@/lib/types";
import {
  installSettingsViewTestHooks,
  jsonResponse,
  renderSettingsView,
  selectToolType,
  showOnlyReadyTools,
  requestMutationMock,
  settingsPayload,
} from "@/tests/settings-test-utils";

const connectedPreset: McpPresetInfo = {
  name: "docs",
  display_name: "Docs MCP",
  category: "productivity",
  description: "Search and maintain the team knowledge base.",
  docs_url: "https://example.com/docs-mcp",
  transport: "streamableHttp",
  auth: null,
  requires: "",
  note: "",
  install_supported: true,
  installed: true,
  configured: true,
  available: true,
  status: "configured",
  runtime_status: "connected",
  required_fields: [],
  connection_summary: "https://mcp.example.com/mcp",
  tool_count: 3,
  tool_names: ["search_docs", "write_note", "list_sources"],
  enabled_tools: ["*"],
  checked_at: "2026-08-12T08:00:00Z",
  source: "custom",
};

describe("McpManagementDialog", () => {
  beforeEach(async () => {
    await i18n.changeLanguage("en");
  });

  it("drafts tool scope changes, filters inventory, and exposes connection controls in one dialog", async () => {
    const onToolsChange = vi.fn();
    renderDialog({ initialTab: "tools", onToolsChange });

    const dialog = screen.getByRole("dialog", { name: "Docs MCP" });
    expect(dialog).toHaveClass("h-[min(34rem,calc(100dvh-2rem))]");
    expect(within(dialog).getByRole("tab", { name: /Tools/ })).toHaveAttribute("aria-selected", "true");
    expect(within(dialog).getByText("3 enabled")).toBeInTheDocument();
    expect(within(dialog).queryByText("Close")).not.toBeInTheDocument();

    const searchDocs = within(dialog).getByRole("switch", { name: /search_docs/ });
    expect(searchDocs).toBeChecked();
    fireEvent.click(searchDocs);

    expect(searchDocs).not.toBeChecked();
    expect(within(dialog).getByText("2 enabled")).toBeInTheDocument();
    expect(onToolsChange).not.toHaveBeenCalled();

    fireEvent.click(within(dialog).getByRole("button", { name: "Save changes" }));
    expect(onToolsChange).toHaveBeenCalledWith("docs", ["write_note", "list_sources"]);
    cleanup();

    const onAction = vi.fn();
    renderDialog({ initialTab: "overview", onAction });

    const secondDialog = screen.getByRole("dialog", { name: "Docs MCP" });
    expect(within(secondDialog).getAllByText("Connected")).toHaveLength(1);
    const overview = within(secondDialog).getByRole("tabpanel", { name: "Overview" });
    expect(overview).not.toHaveTextContent("3 / 3");
    expect(within(overview).getByText("list_sources")).toBeVisible();
    fireEvent.click(within(overview).getByRole("button", { name: "View all" }));
    fireEvent.change(within(secondDialog).getByRole("textbox", { name: "Search tools" }), {
      target: { value: "write" },
    });
    expect(within(secondDialog).getByRole("switch", { name: /write_note/ })).toBeInTheDocument();
    await waitFor(() => expect(within(secondDialog).queryByRole("switch", { name: /search_docs/ })).not.toBeInTheDocument());
    expect(within(secondDialog).getByText("write", { selector: "mark" })).toBeVisible();

    fireEvent.click(within(secondDialog).getByRole("tab", { name: "Connection" }));
    expect(within(secondDialog).getByText("https://mcp.example.com/mcp")).toBeInTheDocument();
    expect(within(secondDialog).getByText("Streamable HTTP")).toBeInTheDocument();
    expect(within(secondDialog).getByRole("link", { name: "Open docs" })).toBeInTheDocument();
    expect(within(secondDialog).getByRole("button", { name: "Remove connection" })).toBeInTheDocument();
    fireEvent.click(within(secondDialog).getByRole("switch", { name: "Use proxy" }));
    expect(within(secondDialog).queryByRole("button", { name: "Sign out" })).not.toBeInTheDocument();
    fireEvent.click(within(secondDialog).getByRole("button", { name: "Reconnect" }));
    expect(onAction).toHaveBeenCalledWith("reconnect", "docs", {});
  });

  it("signs out of OAuth without removing the server and offers Connect again", () => {
    const onAction = vi.fn();
    const preset = { ...connectedPreset, auth: "oauth" as const };
    const { updateDialog } = renderDialog({ initialTab: "connection", onAction, preset });
    expect(screen.getByText("Authentication").nextElementSibling).toHaveTextContent("OAuth");
    fireEvent.click(screen.getByRole("button", { name: "Sign out" }));
    const confirmDialog = screen.getByRole("alertdialog", { name: "Sign out of Docs MCP?" });
    expect(confirmDialog).toHaveAccessibleDescription(
      "Stored OAuth credentials for Docs MCP will be cleared. You will need to sign in again to use tools from this server.",
    );
    expect(onAction).not.toHaveBeenCalled();
    fireEvent.click(within(confirmDialog).getByRole("button", { name: "Cancel" }));
    expect(onAction).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Sign out" }));
    fireEvent.click(within(screen.getByRole("alertdialog", { name: "Sign out of Docs MCP?" })).getByRole("button", { name: "Sign out" }));
    expect(onAction).toHaveBeenCalledWith("sign_out", "docs");
    updateDialog({ ...preset, configured: false, status: "authorization_required" });
    expect(screen.queryByRole("button", { name: "Sign out" })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Connect" })).toBeEnabled();
  });

  it("disables redundant bulk toggles, resets dirty drafts, refreshes loaded tools, and recovers empty search", async () => {
    const onAction = vi.fn();
    renderDialog({ initialTab: "tools", onAction });

    const dialog = screen.getByRole("dialog", { name: "Docs MCP" });
    expect(within(dialog).getByRole("tab", { name: "Tools" })).toHaveAttribute("aria-selected", "true");

    const enableAll = within(dialog).getByRole("button", { name: "Enable all" });
    const disableAll = within(dialog).getByRole("button", { name: "Disable all" });
    expect(enableAll).toBeDisabled();
    expect(disableAll).toBeEnabled();

    fireEvent.click(disableAll);
    expect(within(dialog).getByText("0 enabled")).toBeInTheDocument();
    expect(enableAll).toBeEnabled();
    expect(disableAll).toBeDisabled();
    expect(within(dialog).getByRole("button", { name: "Save changes" })).toBeVisible();

    fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
    expect(within(dialog).getByText("3 enabled")).toBeInTheDocument();
    expect(within(dialog).queryByRole("button", { name: "Save changes" })).not.toBeInTheDocument();

    fireEvent.click(within(dialog).getByRole("button", { name: "Refresh tools" }));
    expect(onAction).toHaveBeenCalledWith("test", "docs");

    const search = within(dialog).getByRole("textbox", { name: "Search tools" });
    fireEvent.change(search, { target: { value: "missing_tool" } });
    await waitFor(() => expect(within(dialog).getByText("No tools match this search")).toBeVisible());
    expect(within(dialog).getByText("0 / 3")).toBeVisible();

    fireEvent.click(within(dialog).getByText("Clear search"));
    await waitFor(() => expect(within(dialog).getByRole("switch", { name: /search_docs/ })).toBeVisible());
    cleanup();

    renderDialog({
      initialTab: "tools",
      preset: {
        ...connectedPreset,
        tool_descriptions: {
          search_docs: "Full-text query across indexed knowledge articles.",
          write_note: "Create or update a markdown note in the workspace.",
        },
      },
    });
    const describedDialog = screen.getByRole("dialog", { name: "Docs MCP" });
    const details = within(describedDialog).getByRole("button", { name: "search_docs" });
    expect(details).toHaveAttribute("aria-expanded", "false");
    fireEvent.click(details);
    expect(details).toHaveAttribute("aria-expanded", "true");
    expect(within(describedDialog).getByText("Full-text query across indexed knowledge articles.")).toBeVisible();
    expect(within(describedDialog).getByRole("switch", { name: "search_docs" })).toBeChecked();
    expect(within(describedDialog).queryByRole("button", { name: "Save changes" })).not.toBeInTheDocument();
    expect(within(describedDialog).queryByRole("button", { name: "list_sources" })).not.toBeInTheDocument();
    fireEvent.change(within(describedDialog).getByRole("textbox", { name: "Search tools" }), {
      target: { value: "markdown" },
    });
    await waitFor(() => expect(within(describedDialog).queryByRole("switch", { name: /search_docs/ })).not.toBeInTheDocument());
    expect(within(describedDialog).getByRole("switch", { name: /write_note/ })).toBeInTheDocument();
    expect(within(describedDialog).getByRole("button", { name: "write_note" })).toHaveAttribute("aria-expanded", "true");
    expect(within(describedDialog).getByText("markdown", { selector: "mark" })).toBeVisible();
  });

  it("handles proxy edits, retries, guidance, OAuth reconnect flags, and stdio hiding", async () => {
    for (const transport of ["streamableHttp", "sse"] as const) {
      const onAction = vi.fn();
      const onOAuthConnect = vi.fn();
      const preset = { ...connectedPreset, transport, auth: "oauth" as const, use_proxy: true };
      const { updateDialog } = renderDialog({ initialTab: "connection", onAction, onOAuthConnect, preset });
      const panel = within(screen.getByRole("tabpanel", { name: "Connection" }));
      const useProxy = panel.getByRole("switch", { name: "Use proxy" });
      expect(useProxy, transport).toBeChecked();
      fireEvent.click(useProxy);
      expect(onAction, transport).toHaveBeenCalledTimes(1);
      expect(onAction, transport).toHaveBeenCalledWith("proxy", "docs", { use_proxy: "false" });

      updateDialog(preset, "proxy:docs");
      expect(useProxy, transport).toBeDisabled();
      expect(useProxy, transport).not.toBeChecked();
      updateDialog({ ...preset, use_proxy: false, proxy_apply_status: "applying" });
      expect(useProxy, transport).not.toBeChecked();
      expect(useProxy, transport).toBeEnabled();
      updateDialog({ ...preset, use_proxy: false, proxy_apply_status: "applied" });
      expect(onAction, transport).toHaveBeenCalledTimes(1);
      expect(useProxy, transport).toBeEnabled();
      expect(screen.getByRole("dialog", { name: "Docs MCP" }), transport).toBeVisible();
      expect(onOAuthConnect, transport).not.toHaveBeenCalled();
      cleanup();
    }

    const retryAction = vi.fn();
    const retryOAuth = vi.fn();
    const retryPreset = { ...connectedPreset, auth: "oauth" as const, use_proxy: false, proxy_apply_status: "applied" as const };
    const { updateDialog } = renderDialog({ initialTab: "connection", onAction: retryAction, onOAuthConnect: retryOAuth, preset: retryPreset });
    const panel = within(screen.getByRole("tabpanel", { name: "Connection" }));
    const toggle = panel.getByRole("switch", { name: "Use proxy" });
    fireEvent.click(toggle);
    updateDialog(retryPreset, "proxy:docs");
    expect(toggle).toBeChecked();
    updateDialog(retryPreset);
    expect(toggle).not.toBeChecked();
    fireEvent.click(toggle);
    updateDialog({ ...retryPreset, use_proxy: true, proxy_apply_status: "failed" });
    expect(toggle).toBeChecked();
    fireEvent.click(panel.getByRole("button", { name: "Retry" }));
    expect(retryAction).toHaveBeenCalledTimes(3);
    expect(retryAction).toHaveBeenLastCalledWith("proxy", "docs", { use_proxy: "true" });
    updateDialog({ ...retryPreset, use_proxy: true, proxy_apply_status: "applied" });
    expect(toggle).toBeChecked();
    expect(screen.getByRole("dialog", { name: "Docs MCP" })).toBeVisible();
    expect(retryOAuth).not.toHaveBeenCalled();
    cleanup();

    const guidanceAction = vi.fn();
    renderDialog({ initialTab: "connection", onAction: guidanceAction });
    expect(screen.queryByText("Uses the shared proxy in Advanced.")).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Use proxy" }));
    expect(await screen.findByRole("tooltip")).toHaveTextContent("Uses the shared proxy in Advanced.");
    expect(guidanceAction).not.toHaveBeenCalled();
    expect(screen.getByRole("switch", { name: "Use proxy" })).not.toBeChecked();
    cleanup();

    const reconnectOAuth = vi.fn();
    renderDialog({
      initialTab: "connection", onOAuthConnect: reconnectOAuth,
      preset: { ...connectedPreset, auth: "oauth", use_proxy: true },
    });
    expect(screen.getByRole("switch", { name: "Use proxy" })).toBeChecked();
    fireEvent.click(screen.getByRole("switch", { name: "Use proxy" }));
    fireEvent.click(screen.getByRole("button", { name: "Reconnect" }));
    expect(reconnectOAuth).toHaveBeenCalledWith("docs", true, { use_proxy: "true" });
    cleanup();

    renderDialog({ initialTab: "connection", preset: { ...connectedPreset, transport: "stdio", connection_summary: "docs mcp" } });
    expect(screen.queryByRole("switch", { name: "Use proxy" })).not.toBeInTheDocument();
    expect(screen.getByText("Command").nextElementSibling).toHaveTextContent("docs mcp");
    expect(screen.getByText("Transport").nextElementSibling).toHaveTextContent("STDIO");
    expect(screen.queryByText("None")).not.toBeInTheDocument();
  });

  it("loads tools on entry, preserves draft selections during reinspection, and offers recovery on empty or failed inspection", async () => {
    const onEntryAction = vi.fn();
    renderDialog({
      initialTab: "tools",
      onAction: onEntryAction,
      preset: { ...connectedPreset, tool_count: 0, tool_names: [], enabled_tools: ["*"] },
    });

    const dialog = screen.getByRole("dialog", { name: "Docs MCP" });
    await waitFor(() => expect(onEntryAction).toHaveBeenCalledWith("test", "docs"));
    expect(within(dialog).getByText("No tools available")).toBeInTheDocument();
    fireEvent.click(within(dialog).getByRole("button", { name: "Refresh tools" }));
    expect(onEntryAction).toHaveBeenCalledTimes(2);
    cleanup();

    const emptyPreset = { ...connectedPreset, tool_count: 0, tool_names: [] };
    const { updateDialog } = renderDialog({
      initialTab: "tools",
      preset: emptyPreset,
      actionKey: "test:docs",
    });

    const skeletonDialog = screen.getByRole("dialog", { name: "Docs MCP" });
    expect(within(skeletonDialog).getByRole("status", { name: "Loading tools" })).toHaveAttribute("aria-busy", "true");
    expect(within(skeletonDialog).queryByRole("textbox", { name: "Search tools" })).not.toBeInTheDocument();
    expect(within(skeletonDialog).queryByText("No tools available")).not.toBeInTheDocument();

    updateDialog(connectedPreset);
    expect(within(skeletonDialog).queryByRole("status", { name: "Loading tools" })).not.toBeInTheDocument();
    const searchDocs = within(skeletonDialog).getByRole("switch", { name: /search_docs/ });
    fireEvent.click(searchDocs);
    expect(searchDocs).not.toBeChecked();

    updateDialog({ ...connectedPreset, tool_names: [] }, "test:docs");
    expect(within(skeletonDialog).queryByRole("status", { name: "Loading tools" })).not.toBeInTheDocument();
    expect(within(skeletonDialog).getByRole("switch", { name: /search_docs/ })).not.toBeChecked();
    expect(within(skeletonDialog).getByRole("switch", { name: /write_note/ })).toBeChecked();
    expect(within(skeletonDialog).getByText("2 enabled")).toBeInTheDocument();
    expect(within(skeletonDialog).getByRole("button", { name: "Save changes" })).toBeEnabled();
    cleanup();

    for (const { error, message } of [
      { error: undefined, message: "No tools available" },
      { error: "Inspection failed", message: "Inspection failed" },
    ]) {
      const onAction = vi.fn();
      const recoveryPreset = { ...connectedPreset, tool_count: 0, tool_names: [], error };
      const recoveryView = renderDialog({
        initialTab: "tools",
        preset: recoveryPreset,
        actionKey: "test:docs",
        onAction,
      });

      const recoveryDialog = screen.getByRole("dialog", { name: "Docs MCP" });
      expect(within(recoveryDialog).getByRole("status", { name: "Loading tools" }), message).toBeInTheDocument();
      recoveryView.updateDialog(recoveryPreset);
      expect(within(recoveryDialog).queryByRole("status", { name: "Loading tools" }), message).not.toBeInTheDocument();
      expect(within(recoveryDialog).getByText(message), message).toBeInTheDocument();
      if (error) expect(within(recoveryDialog).getByRole("alert"), message).toHaveTextContent(error);
      fireEvent.click(within(recoveryDialog).getByRole("button", { name: "Refresh tools" }));
      expect(onAction, message).toHaveBeenLastCalledWith("test", "docs");
      cleanup();
    }
  });

  it("keeps unsaved tools bar across tabs, displays persisted counts on Overview, guards close/Reconnect/Remove, and supports Connection secret visibility and Save & reconnect", async () => {
    const onToolsChange = vi.fn().mockResolvedValue(true);
    const onAction = vi.fn();
    const secretPreset: McpPresetInfo = {
      ...connectedPreset,
      required_fields: [
        { name: "api_key", label: "API Key", secret: true, required: true, configured: true },
        { name: "webhook_secret", label: "Webhook Secret", secret: true, required: false, configured: false },
      ],
    };
    renderDialog({ initialTab: "tools", onToolsChange, onAction, preset: secretPreset });

    const dialog = screen.getByRole("dialog", { name: "Docs MCP" });
    fireEvent.click(within(dialog).getByRole("switch", { name: /search_docs/ }));
    expect(within(dialog).getByText("2 enabled")).toBeInTheDocument();

    fireEvent.click(within(dialog).getByRole("tab", { name: "Overview" }));
    expect(within(dialog).getByRole("button", { name: "Save changes" })).toBeVisible();
    const overview = within(dialog).getByRole("tabpanel", { name: "Overview" });
    expect(within(overview).getByText("3 enabled")).toBeVisible();

    fireEvent.click(within(dialog).getByRole("button", { name: "Close" }));
    const unsavedDialog = await screen.findByRole("alertdialog", { name: "Unsaved tool changes" });
    fireEvent.click(within(unsavedDialog).getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument());
    expect(screen.getByRole("dialog", { name: "Docs MCP" })).toBeVisible();

    fireEvent.click(within(dialog).getByRole("tab", { name: "Connection" }));
    expect(within(dialog).getByText("Not configured")).toBeVisible();
    const apiKeyInput = within(dialog).getByLabelText("API Key");
    expect(apiKeyInput).toHaveAttribute("type", "password");
    fireEvent.click(within(dialog).getAllByRole("button", { name: "Show secret" })[0]);
    expect(apiKeyInput).toHaveAttribute("type", "text");

    fireEvent.change(apiKeyInput, { target: { value: "sk-new-secret" } });
    expect(within(dialog).queryByRole("button", { name: "Reconnect" })).not.toBeInTheDocument();
    const saveAndReconnect = within(dialog).getByRole("button", { name: "Save & reconnect" });
    expect(saveAndReconnect).toBeVisible();
    fireEvent.click(saveAndReconnect);

    const reconnectConfirm = await screen.findByRole("alertdialog", { name: "Unsaved tool changes" });
    fireEvent.click(within(reconnectConfirm).getByRole("button", { name: "Save changes" }));
    await waitFor(() => expect(onToolsChange).toHaveBeenCalledWith("docs", ["write_note", "list_sources"]));
    await waitFor(() => expect(onAction).toHaveBeenCalledWith("reconnect", "docs", { api_key: "sk-new-secret" }));

    cleanup();
    renderDialog({ initialTab: "connection", onAction, preset: secretPreset });
    const removeTargetDialog = screen.getByRole("dialog", { name: "Docs MCP" });
    fireEvent.click(within(removeTargetDialog).getByRole("button", { name: "Remove connection" }));
    const removeDialog = await screen.findByRole("alertdialog", { name: "Remove Docs MCP?" });
    fireEvent.click(within(removeDialog).getByRole("button", { name: "Cancel" }));
    expect(onAction).not.toHaveBeenCalledWith("remove", "docs");
    fireEvent.click(within(removeTargetDialog).getByRole("button", { name: "Remove connection" }));
    fireEvent.click(within(await screen.findByRole("alertdialog", { name: "Remove Docs MCP?" })).getByRole("button", { name: "Remove" }));
    expect(onAction).toHaveBeenCalledWith("remove", "docs");
  });

  it("guards dirty MCP tool and connection drafts against accidental Escape and backdrop dismissal", async () => {
    const secretPreset: McpPresetInfo = {
      ...connectedPreset,
      required_fields: [
        { name: "api_key", label: "API Key", secret: true, required: true, configured: true },
      ],
    };
    renderDialog({ initialTab: "tools", preset: secretPreset });
    const dialog = screen.getByRole("dialog", { name: "Docs MCP" });
    fireEvent.click(within(dialog).getByRole("switch", { name: /search_docs/ }));
    fireEvent.keyDown(dialog, { key: "Escape" });
    const toolsConfirm = await screen.findByRole("alertdialog", { name: "Unsaved tool changes" });
    fireEvent.click(within(toolsConfirm).getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument());
    expect(screen.getByRole("dialog", { name: "Docs MCP" })).toBeVisible();
    cleanup();

    renderDialog({ initialTab: "connection", preset: secretPreset });
    const connDialog = screen.getByRole("dialog", { name: "Docs MCP" });
    const apiKeyInput = within(connDialog).getByLabelText("API Key");
    fireEvent.change(apiKeyInput, { target: { value: "sk-draft-secret" } });

    fireEvent.keyDown(connDialog, { key: "Escape" });
    let confirm = await screen.findByRole("alertdialog", { name: "Unsaved changes" });
    fireEvent.click(within(confirm).getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument());
    expect(screen.getByRole("dialog", { name: "Docs MCP" })).toBeVisible();
    expect(apiKeyInput).toHaveValue("sk-draft-secret");

    fireEvent.pointerDown(connDialog.closest("[data-dialog-backdrop]")!);
    confirm = await screen.findByRole("alertdialog", { name: "Unsaved changes" });
    fireEvent.click(within(confirm).getByRole("button", { name: "Discard changes" }));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Docs MCP" })).not.toBeInTheDocument());
  });
});

function renderDialog({
  initialTab,
  onAction = vi.fn(),
  onToolsChange = vi.fn(),
  onOAuthConnect = vi.fn(),
  preset = connectedPreset,
  actionKey = null,
}: {
  initialTab: McpManagementTab;
  onAction?: ReturnType<typeof vi.fn>;
  onToolsChange?: ReturnType<typeof vi.fn>;
  onOAuthConnect?: ReturnType<typeof vi.fn>;
  preset?: McpPresetInfo;
  actionKey?: string | null;
}) {
  function Harness({ preset, actionKey }: { preset: McpPresetInfo; actionKey: string | null }) {
    const [tab, setTab] = useState(initialTab);
    const [open, setOpen] = useState(true);
    const [values, setValues] = useState<Record<string, string>>({});
    if (!open) return null;
    return (
      <McpManagementDialog
        preset={preset}
        values={values}
        actionKey={actionKey}
        statusLabel="Connected"
        statusTone="success"
        tab={tab}
        icon={<span aria-hidden>DM</span>}
        onTabChange={setTab}
        onOpenChange={setOpen}
        onFieldChange={(_name, field, value) => setValues((prev) => ({ ...prev, [field]: value }))}
        onAction={onAction}
        onOAuthConnect={onOAuthConnect}
        onToolsChange={onToolsChange}
      />
    );
  }
  const view = render(<Harness preset={preset} actionKey={actionKey} />);
  return {
    ...view,
    updateDialog: (nextPreset: McpPresetInfo, nextActionKey: string | null = null) => {
      view.rerender(<Harness preset={nextPreset} actionKey={nextActionKey} />);
    },
  };
}

describe("MCP connection draft lifecycle", () => {
  installSettingsViewTestHooks();

  const metabasePreset: McpPresetInfo = {
    ...connectedPreset,
    name: "metabase",
    display_name: "Metabase",
    auth: "oauth",
    source: "preset",
    required_fields: [{
      name: "mcp_url", label: "MCP server URL", secret: false, required: true, configured: true,
    }],
  };

  it("opens management from an uninstalled MCP body without connecting or materializing it", async () => {
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === "/api/settings/mcp-presets") {
        return jsonResponse({ presets: [{ ...metabasePreset, installed: false, configured: false, available: false, status: "not_installed" }], installed_count: 0 });
      }
      if (url === "/api/settings") return jsonResponse(settingsPayload());
      return { ok: false, status: 404, text: async () => "Not found" } as Response;
    }));
    renderSettingsView({ initialSection: "apps" });
    await selectToolType("MCP");
    await showOnlyReadyTools(false);
    fireEvent.click(await screen.findByRole("button", { name: "Metabase" }));
    const dialog = await screen.findByRole("dialog", { name: "Metabase" });
    expect(within(dialog).getByRole("tab", { name: "Overview" })).toHaveAttribute("aria-selected", "true");
    expect(requestMutationMock).not.toHaveBeenCalled();
    fireEvent.click(within(dialog).getByRole("button", { name: "Close" }));
    fireEvent.click(screen.getByRole("button", { name: "Connect Metabase" }));
    const connection = await screen.findByRole("dialog", { name: "Metabase" });
    expect(within(connection).getByRole("tab", { name: "Connection" })).toHaveAttribute("aria-selected", "true");
    expect(requestMutationMock).not.toHaveBeenCalled();
  });

  it("reopens and reconnects without proxy after OAuth with proxy and a same-endpoint import", async () => {
    const endpoint = "https://app.xmind.com/api/mcp";
    let preset: McpPresetInfo = {
      ...connectedPreset,
      name: "xmind",
      display_name: "Xmind",
      auth: "oauth",
      source: "preset",
      installed: false,
      configured: false,
      available: false,
      status: "not_installed",
      runtime_status: undefined,
      connection_summary: "",
      use_proxy: false,
    };
    const importedConfig = JSON.stringify({
      mcpServers: { Xmind: { url: endpoint, auth: "oauth", useProxy: false } },
    });
    vi.stubGlobal("open", vi.fn(() => null));
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === "/api/settings") return jsonResponse(settingsPayload());
      if (url === "/api/settings/cli-apps") return jsonResponse({ apps: [], installed_count: 0 });
      if (url === "/api/settings/mcp-presets") {
        return jsonResponse({ presets: [preset], installed_count: Number(preset.installed) });
      }
      if (url === "/api/settings/mcp-oauth/status?flow_id=flow-proxy") {
        preset = {
          ...preset,
          installed: true,
          configured: true,
          available: true,
          status: "configured",
          runtime_status: "connected",
          connection_summary: endpoint,
          use_proxy: true,
        };
        return jsonResponse({
          flow_id: "flow-proxy", name: "xmind", status: "connected", expires_in: 299,
        });
      }
      return { ok: false, status: 404, text: async () => "Not found" } as Response;
    }));
    requestMutationMock.mockImplementation(async (action: string) => {
      if (action === "settings.mcp.oauth_start") {
        return {
          flow_id: "flow-proxy", name: "xmind", status: "authorization_required", expires_in: 300,
          authorization_url: "https://accounts.xmind.test/authorize?state=proxy",
        };
      }
      if (action === "settings.mcp.import") {
        preset = { ...preset, use_proxy: false };
        return {
          presets: [preset], installed_count: 1,
          last_action: { ok: true, message: "Imported 1 MCP server(s)." },
        };
      }
      if (action === "settings.mcp.oauth_cancel") {
        return { flow_id: "flow-proxy", name: "xmind", status: "cancelled", expires_in: 299 };
      }
      throw new Error(`Unexpected mutation: ${action}`);
    });

    renderSettingsView({ initialSection: "apps" });
    await selectToolType("MCP");
    await showOnlyReadyTools(false);
    fireEvent.click(await screen.findByRole("button", { name: "Connect Xmind" }));
    fireEvent.click(screen.getByRole("switch", { name: "Use proxy" }));
    fireEvent.click(screen.getByRole("button", { name: "Connect" }));
    await waitFor(() => expect(requestMutationMock).toHaveBeenCalledWith(
      "settings.mcp.oauth_start", { name: "xmind", use_proxy: "true" }, 30_000,
    ));
    await screen.findByRole("button", { name: "Manage Xmind" });

    fireEvent.click(screen.getByRole("button", { name: "Import" }));
    fireEvent.click(screen.getByRole("button", { name: "Import mcp.json" }));
    const editor = screen.getByRole("dialog", { name: "Import mcp.json" });
    fireEvent.change(within(editor).getByRole("textbox", { name: "Import mcp.json" }), {
      target: { value: importedConfig },
    });
    await act(async () => fireEvent.click(within(editor).getByRole("button", { name: "Save" })));
    await act(async () => fireEvent.click(screen.getAllByRole("button", { name: "Import" })[1]));
    const importConfirm = screen.getByRole("alertdialog", { name: "Import MCP configuration?" });
    expect(within(importConfirm).getByText("Will overwrite existing (1)")).toBeVisible();
    expect(within(importConfirm).getByText("Xmind")).toBeVisible();
    expect(requestMutationMock).not.toHaveBeenCalledWith("settings.mcp.import", expect.anything(), expect.anything());
    await act(async () => fireEvent.click(within(importConfirm).getByRole("button", { name: "Import and overwrite" })));
    expect(requestMutationMock).toHaveBeenCalledWith(
      "settings.mcp.import", { config: importedConfig }, 20_000,
    );

    fireEvent.click(screen.getByRole("button", { name: "Manage Xmind" }));
    fireEvent.click(screen.getByRole("tab", { name: "Connection" }));
    expect(screen.getByRole("switch", { name: "Use proxy" })).not.toBeChecked();
    expect(screen.getByText(endpoint)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Reconnect" }));
    await waitFor(() => expect(requestMutationMock).toHaveBeenLastCalledWith(
      "settings.mcp.oauth_start", { name: "xmind", reset: true, use_proxy: "false" }, 30_000,
    ));
    const cancel = await screen.findByRole("button", { name: "Cancel" });
    await act(async () => fireEvent.click(cancel));
  });

  it("previews added and overwritten servers before confirming mcp.json import", async () => {
    const existingPreset: McpPresetInfo = {
      ...connectedPreset,
      name: "docs",
      display_name: "Docs MCP",
      installed: true,
      configured: true,
    };
    const mixedConfig = JSON.stringify({
      mcpServers: {
        Docs: { command: "npx", args: ["-y", "docs-mcp"] },
        github: { command: "npx", args: ["-y", "github-mcp"] },
      },
    });
    const addOnlyConfig = JSON.stringify({
      mcpServers: {
        notion: { command: "npx", args: ["-y", "notion-mcp"] },
      },
    });
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === "/api/settings") return jsonResponse(settingsPayload());
      if (url === "/api/settings/cli-apps") return jsonResponse({ apps: [], installed_count: 0 });
      if (url === "/api/settings/mcp-presets") return jsonResponse({ presets: [existingPreset], installed_count: 1 });
      return { ok: false, status: 404, text: async () => "Not found" } as Response;
    }));
    requestMutationMock.mockResolvedValue({
      presets: [existingPreset],
      installed_count: 1,
      last_action: { ok: true, message: "Imported MCP servers." },
    });

    renderSettingsView({ initialSection: "apps" });
    await selectToolType("MCP");
    await showOnlyReadyTools(false);
    fireEvent.click(await screen.findByRole("button", { name: "Import" }));

    const setImportJson = async (value: string) => {
      fireEvent.click(screen.getByRole("button", { name: "Import mcp.json" }));
      const editor = screen.getByRole("dialog", { name: "Import mcp.json" });
      fireEvent.change(within(editor).getByRole("textbox", { name: "Import mcp.json" }), { target: { value } });
      await act(async () => fireEvent.click(within(editor).getByRole("button", { name: "Save" })));
    };

    await setImportJson(mixedConfig);
    await act(async () => fireEvent.click(screen.getAllByRole("button", { name: "Import" })[1]));
    const mixedDialog = screen.getByRole("alertdialog", { name: "Import MCP configuration?" });
    expect(mixedDialog).toHaveAccessibleDescription(
      "Review the servers below. Matching servers will overwrite their saved configuration.",
    );
    expect(within(mixedDialog).getByText("Will overwrite existing (1)")).toBeVisible();
    expect(within(mixedDialog).getByText("Docs")).toBeVisible();
    expect(within(mixedDialog).getByText("New servers (1)")).toBeVisible();
    expect(within(mixedDialog).getByText("github")).toBeVisible();
    expect(requestMutationMock).not.toHaveBeenCalled();

    fireEvent.click(within(mixedDialog).getByRole("button", { name: "Cancel" }));
    expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument();
    expect(requestMutationMock).not.toHaveBeenCalled();

    await setImportJson(addOnlyConfig);
    await act(async () => fireEvent.click(screen.getAllByRole("button", { name: "Import" })[1]));
    const addDialog = screen.getByRole("alertdialog", { name: "Import MCP configuration?" });
    expect(addDialog).toHaveAccessibleDescription("Review the MCP servers to add from this configuration.");
    expect(within(addDialog).getByText("New servers (1)")).toBeVisible();
    expect(within(addDialog).getByText("notion")).toBeVisible();
    expect(within(addDialog).queryByText(/Will overwrite existing/)).not.toBeInTheDocument();
    await act(async () => fireEvent.click(within(addDialog).getByRole("button", { name: "Import" })));
    expect(requestMutationMock).toHaveBeenCalledWith("settings.mcp.import", { config: addOnlyConfig }, 20_000);
  });

  it("retires OAuth, import, custom replacement, and proxy/remove drafts only on accepted outcomes", async () => {
    const oauthHook = renderMcpActions();
    const oauthDrafts = { docs: { use_proxy: "true" }, metabase: { mcp_url: "https://analytics.example.com/mcp", use_proxy: "true" } };
    await act(async () => oauthHook.result.current.state.setMcpFieldValues(oauthDrafts));
    vi.stubGlobal("open", vi.fn(() => null));
    requestMutationMock.mockResolvedValueOnce({
      flow_id: "flow-failed", name: "docs", status: "failed", error: "Proxy connection failed", expires_in: 300,
    });

    await act(async () => oauthHook.result.current.actions.handleMcpOAuthConnect("docs", false, oauthDrafts.docs));
    expect(oauthHook.result.current.state.mcpError).toBe("Proxy connection failed");
    expect(oauthHook.result.current.state.mcpFieldValues).toEqual(oauthDrafts);

    requestMutationMock.mockResolvedValueOnce({
      flow_id: "flow-connected", name: "docs", status: "connected", expires_in: 300,
    });
    vi.stubGlobal("fetch", vi.fn(async () => jsonResponse({
      presets: [{ ...connectedPreset, auth: "oauth", use_proxy: true }], installed_count: 1,
    })));
    await act(async () => oauthHook.result.current.actions.handleMcpOAuthConnect("docs", false, oauthDrafts.docs));
    expect(oauthHook.result.current.state.mcpPresets?.presets[0].use_proxy).toBe(true);
    expect(oauthHook.result.current.state.mcpFieldValues).toEqual({ docs: {}, metabase: oauthDrafts.metabase });
    cleanup();
    requestMutationMock.mockReset().mockResolvedValue(settingsPayload());

    for (const wrapped of [true, false]) {
      const importHook = renderMcpActions();
      const drafts = {
        metabase: { use_proxy: "true", mcp_url: "https://analytics.example.com/mcp" },
        docs: { use_proxy: "true" },
      };
      const servers = { Metabase: { url: metabasePreset.connection_summary, auth: "oauth", useProxy: false } };
      const config = JSON.stringify(wrapped ? { mcpServers: servers } : servers);
      await act(async () => {
        importHook.result.current.state.setMcpFieldValues(drafts);
        importHook.result.current.state.setMcpConfigImport(config);
      });
      requestMutationMock.mockRejectedValueOnce(new Error("Import could not be saved"));
      await act(async () => importHook.result.current.actions.handleImportMcpConfig());
      expect(importHook.result.current.state.mcpFieldValues, `wrapped=${wrapped}`).toEqual(drafts);
      expect(importHook.result.current.state.mcpConfigImport, `wrapped=${wrapped}`).toBe(config);

      requestMutationMock.mockResolvedValueOnce({
        presets: [{ ...metabasePreset, use_proxy: false }, connectedPreset],
        installed_count: 2,
        last_action: { ok: true, message: "Imported 1 MCP server(s)." },
      });
      await act(async () => importHook.result.current.actions.handleImportMcpConfig());
      expect(importHook.result.current.state.mcpFieldValues, `wrapped=${wrapped}`).toEqual({
        metabase: { mcp_url: drafts.metabase.mcp_url }, docs: drafts.docs,
      });
      expect(importHook.result.current.state.mcpConfigImport, `wrapped=${wrapped}`).toBe("");
      cleanup();
      requestMutationMock.mockReset().mockResolvedValue(settingsPayload());
    }

    const customHook = renderMcpActions();
    await act(async () => {
      customHook.result.current.state.setMcpFieldValues({
        metabase: { use_proxy: "true", mcp_url: "https://analytics.example.com/mcp" }, docs: { use_proxy: "true" },
      });
      customHook.result.current.state.setCustomMcpForm((prev) => ({
        ...prev, name: "Metabase", transport: "streamableHttp", auth: "oauth",
        url: metabasePreset.connection_summary, useProxy: false,
      }));
    });
    requestMutationMock.mockResolvedValueOnce({
      presets: [{ ...metabasePreset, configured: false, use_proxy: false, status: "authorization_required" }],
      installed_count: 1,
      last_action: { ok: true, message: "Saved MCP server metabase." },
      hot_reload: { ok: false, message: "Authorization required", failed: ["metabase"] },
    });
    await act(async () => customHook.result.current.actions.handleSaveCustomMcp());
    expect(customHook.result.current.state.mcpError).toBeNull();
    expect(customHook.result.current.state.mcpFieldValues).toEqual({
      metabase: { mcp_url: "https://analytics.example.com/mcp" }, docs: { use_proxy: "true" },
    });
    cleanup();
    requestMutationMock.mockReset().mockResolvedValue(settingsPayload());

    const actionHook = renderMcpActions();
    const actionDrafts = {
      metabase: { use_proxy: "true", mcp_url: "https://analytics.example.com/mcp" }, docs: { use_proxy: "true" },
    };
    await act(async () => actionHook.result.current.state.setMcpFieldValues(actionDrafts));
    const payload: McpPresetsPayload = { presets: [{ ...metabasePreset, use_proxy: true }], installed_count: 1 };
    requestMutationMock.mockRejectedValueOnce(new Error("Proxy could not be saved"));
    await act(async () => actionHook.result.current.actions.handleMcpPresetAction("proxy", "metabase", { use_proxy: "true" }));
    expect(actionHook.result.current.state.mcpFieldValues).toEqual({
      metabase: { mcp_url: actionDrafts.metabase.mcp_url }, docs: actionDrafts.docs,
    });

    requestMutationMock.mockResolvedValueOnce(payload);
    await act(async () => actionHook.result.current.actions.handleMcpPresetAction("proxy", "metabase", { use_proxy: "true" }));
    expect(actionHook.result.current.state.mcpFieldValues).toEqual({
      metabase: { mcp_url: actionDrafts.metabase.mcp_url }, docs: actionDrafts.docs,
    });

    await act(async () => actionHook.result.current.state.setMcpFieldValues(actionDrafts));
    requestMutationMock.mockResolvedValueOnce({
      presets: [], installed_count: 0, last_action: { ok: true, removed: true, message: "Removed MCP server metabase." },
    });
    await act(async () => actionHook.result.current.actions.handleMcpPresetAction("remove", "metabase"));
    expect(actionHook.result.current.state.mcpFieldValues).toEqual({
      metabase: { mcp_url: actionDrafts.metabase.mcp_url }, docs: actionDrafts.docs,
    });

    await act(async () => actionHook.result.current.state.setMcpFieldValues({
      metabase: { api_key: "sk-plaintext" }, docs: { use_proxy: "true" },
    }));
    requestMutationMock.mockResolvedValueOnce({
      presets: [{ ...metabasePreset, configured: true }], installed_count: 1,
    });
    await act(async () => actionHook.result.current.actions.handleMcpPresetAction("reconnect", "metabase", { api_key: "sk-plaintext" }));
    expect(actionHook.result.current.state.mcpFieldValues).toEqual({ docs: { use_proxy: "true" } });
  });
});

function renderMcpActions() {
  const client = new NanobotClient({ url: "ws://example.test" });
  client.requestMutation = requestMutationMock;
  return renderHook(() => {
    const state = useSystemSettingsState(getToolsCatalog(client, "tok"), client);
    const actions = createSystemSettingsActions({
      state,
      featureCatalog: [],
      client,
      getToken: () => "tok",
      t: i18n.t,
      applyRestartState: vi.fn(),
      refreshAutomations: vi.fn(),
    });
    return { state, actions };
  });
}
