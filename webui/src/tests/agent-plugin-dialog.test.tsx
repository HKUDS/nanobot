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
});
