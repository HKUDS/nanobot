import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { AgentPluginDialog } from "@/components/settings/system/AgentPluginDialog";
import i18n from "@/i18n";
import type { McpPresetInfo } from "@/lib/types";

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

  it("shows read-only live background service status without legacy Enable for runtime-only plugins", () => {
    const runningRuntimeOnly: McpPresetInfo = {
      ...serverOnlyPlugin,
      name: "plugin-hindsight",
      display_name: "Hindsight Memory",
      plugin_skills: [],
      plugin_servers: [],
      connection_summary: "",
      permissions: [],
      requires: "",
      enabled: false,
      available: false,
      status: "disabled",
      plugin_fingerprint: "b".repeat(64),
      runtime_service: {
        declared: true,
        authorized: true,
        running: true,
        fingerprint_changed: false,
        status: "running",
      },
    };
    const onAction = vi.fn();
    render(
      <AgentPluginDialog
        plugin={runningRuntimeOnly}
        open
        actionKey={null}
        onOpenChange={vi.fn()}
        onAction={onAction}
      />,
    );

    const dialog = screen.getByRole("dialog", { name: "Hindsight Memory" });
    expect(within(dialog).getByTestId("plugin-runtime-service-section")).toBeVisible();
    expect(within(dialog).getAllByText("Running").length).toBeGreaterThanOrEqual(1);
    expect(within(dialog).queryByText("Disabled")).not.toBeInTheDocument();
    expect(within(dialog).queryByRole("button", { name: "Enable" })).not.toBeInTheDocument();
    expect(within(dialog).queryByRole("button", { name: "Disable" })).not.toBeInTheDocument();
    cleanup();

    const authorizedNotRunning: McpPresetInfo = {
      ...runningRuntimeOnly,
      name: "plugin-pending-svc",
      display_name: "Pending Service",
      runtime_service: {
        declared: true,
        authorized: true,
        running: false,
        fingerprint_changed: false,
        status: "authorized",
      },
    };
    render(
      <AgentPluginDialog
        plugin={authorizedNotRunning}
        open
        actionKey={null}
        onOpenChange={vi.fn()}
        onAction={onAction}
      />,
    );
    const pendingDialog = screen.getByRole("dialog", { name: "Pending Service" });
    expect(within(pendingDialog).getByTestId("plugin-runtime-service-section")).toBeVisible();
    expect(within(pendingDialog).queryByText("Running")).not.toBeInTheDocument();
    expect(within(pendingDialog).queryByRole("button", { name: "Enable" })).not.toBeInTheDocument();
    cleanup();

    const mixedPlugin: McpPresetInfo = {
      ...workflowsPlugin,
      name: "plugin-mixed-suite",
      display_name: "Mixed Suite",
      enabled: false,
      plugin_fingerprint: "c".repeat(64),
      webui_views: [{ id: "board", title: "Task Board", authorized: true }],
      webui_authorized: true,
      runtime_service: {
        declared: true,
        authorized: true,
        running: true,
        fingerprint_changed: false,
        status: "running",
      },
    };
    render(
      <AgentPluginDialog
        plugin={mixedPlugin}
        open
        actionKey={null}
        onOpenChange={vi.fn()}
        onAction={onAction}
        onAuthorizePages={vi.fn()}
        onOpenPage={vi.fn()}
      />,
    );
    const mixedDialog = screen.getByRole("dialog", { name: "Mixed Suite" });
    expect(within(mixedDialog).getByTestId("plugin-pages-section")).toBeVisible();
    expect(within(mixedDialog).getByTestId("plugin-runtime-service-section")).toBeVisible();
    // Mixed plugin keeps its independent Skills/MCP Enable button alongside Pages and Background service.
    expect(within(mixedDialog).getByRole("button", { name: "Enable" })).toBeVisible();
    cleanup();

    // R33-3: Pure runtime-only plugin with stale legacy enabled=true marker must NOT
    // show Enabled status or resurrect the legacy Disable/Enable toggle.
    const staleLegacyEnabledRuntime: McpPresetInfo = {
      ...runningRuntimeOnly,
      name: "plugin-hindsight-stale",
      display_name: "Hindsight Stale",
      enabled: true,
      available: true,
      status: "enabled",
      runtime_service: {
        declared: true,
        authorized: false,
        running: false,
        fingerprint_changed: false,
        status: "disabled",
      },
    };
    render(
      <AgentPluginDialog
        plugin={staleLegacyEnabledRuntime}
        open
        actionKey={null}
        onOpenChange={vi.fn()}
        onAction={onAction}
      />,
    );
    const staleDialog = screen.getByRole("dialog", { name: "Hindsight Stale" });
    expect(within(staleDialog).queryByText("Enabled")).not.toBeInTheDocument();
    expect(within(staleDialog).getAllByText("Not enabled").length).toBeGreaterThanOrEqual(1);
    expect(within(staleDialog).queryByRole("button", { name: "Disable" })).not.toBeInTheDocument();
    expect(within(staleDialog).queryByRole("button", { name: "Enable" })).not.toBeInTheDocument();
    cleanup();

    // R33-4: Running process whose files changed on disk must show Files changed, NOT Running.
    const modifiedWhileRunning: McpPresetInfo = {
      ...runningRuntimeOnly,
      name: "plugin-kanban-changed",
      display_name: "Kanban Changed",
      runtime_service: {
        declared: true,
        authorized: false,
        running: true,
        fingerprint_changed: true,
        status: "fingerprint_changed",
      },
    };
    render(
      <AgentPluginDialog
        plugin={modifiedWhileRunning}
        open
        actionKey={null}
        onOpenChange={vi.fn()}
        onAction={onAction}
      />,
    );
    const changedDialog = screen.getByRole("dialog", { name: "Kanban Changed" });
    expect(within(changedDialog).getAllByText("Files changed").length).toBeGreaterThanOrEqual(1);
    expect(within(changedDialog).queryByText("Running")).not.toBeInTheDocument();
  });
});
