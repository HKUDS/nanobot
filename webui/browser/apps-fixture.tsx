import { useState } from "react";

import { AppsCatalogSettings, DEFAULT_CUSTOM_MCP_FORM } from "@/components/settings/system/AppsSettings";
import type { AppCard, McpPresetInfo } from "@/lib/types";

const parameters = new URLSearchParams(location.search);
const unbrandedPlugin: McpPresetInfo = {
  name: "plugin-nanobot-workflows", display_name: "Nanobot Workflows", category: "Workflow",
  description: "Engineering workflows", docs_url: "", requires: "Project files", note: "", connection_summary: "",
  transport: "stdio", install_supported: false, installed: true, configured: true,
  enabled: true, available: true, status: "enabled", required_fields: [], source: "agent-plugin",
};

function presetCard(kind: "plugin" | "mcp", ready: boolean, preset: McpPresetInfo): AppCard {
  return { id: `${kind}:${preset.name}`, kind, ready, preset };
}

export function AppsFixture() {
  const noop = () => {};
  const managing = parameters.has("manage");
  const pluginDialog = parameters.has("plugin-dialog");
  const connectionLayout = parameters.has("connection-layout");
  const [connecting, setConnecting] = useState(false);
  const [actions, setActions] = useState<unknown[]>([]);
  const items = pluginDialog ? [
    presetCard("plugin", true, {
      ...unbrandedPlugin,
      version: "1.4.0",
      description: "Engineering workflows for maintaining software projects, delivered as a nanobot Agent Plugin with on-demand project adapters.",
      docs_url: "https://github.com/nanobot-ai/nanobot-workflows",
      requires: "Project files and task-scoped history, User-authorized shell and browser verification, Private subagents when permitted",
      permissions: [
        "Project files and task-scoped history",
        "User-authorized shell and browser verification",
        "Private subagents when permitted",
      ],
      plugin_skills: [
        { name: "review-pr", description: "Inspect pull requests against architecture, security, and test rules." },
        { name: "fix-issue", description: "Reproduce, isolate, and verify a bug fix end to end." },
        { name: "release-prep", description: "Check changelog, version pins, and release gates before tagging." },
        { name: "sync-docs", description: "Align reference documentation with current gateway and UI contracts." },
        { name: "perf-profile", description: "Capture trace hotspots and summarize startup or render regressions." },
        { name: "migrate-config", description: "Upgrade project adapters and verify schema invariants safely." },
      ],
      plugin_servers: [],
    }),
    presetCard("plugin", false, {
      ...unbrandedPlugin,
      name: "plugin-desktop-control",
      display_name: "Desktop Control",
      category: "Plugin",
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
    }),
    presetCard("mcp", true, {
      name: "linear", display_name: "Linear", category: "productivity",
      description: "Find and manage issues, projects, and comments.",
      docs_url: "https://linear.app/docs/mcp", transport: "streamableHttp", auth: "oauth",
      requires: "Linear account", note: "", install_supported: true,
      installed: true, configured: true, available: true, status: "configured",
      required_fields: [], connection_summary: "https://mcp.linear.app/mcp",
      source: "preset", brand_color: "#5E6AD2", runtime_status: "connected",
      tool_count: 6,
      tool_names: ["list_issues", "get_issue", "save_issue", "list_projects", "list_comments", "save_comment"],
      tool_descriptions: {
        list_issues: "List issues in the user's Linear workspace.",
        get_issue: "Retrieve detailed information about a specific Linear issue.",
        save_issue: "Create a new issue or update an existing one.",
        list_projects: "List projects in the user's Linear workspace.",
        list_comments: "List comments for a specific Linear issue.",
        save_comment: "Create or update a comment on a Linear issue.",
      },
      enabled_tools: ["*"],
    }),
  ] : connectionLayout ? [
    presetCard("mcp", false, {
      name: "linear", display_name: "Linear", category: "productivity", description: "Manage issues and projects",
      docs_url: "", transport: "streamableHttp", auth: "oauth", requires: "Linear account", note: "",
      install_supported: true, installed: parameters.has("runtime"), configured: parameters.has("runtime"),
      available: true, status: parameters.has("runtime") ? "configured" : "not_installed",
      required_fields: [], connection_summary: "", source: "preset",
      brand_color: "#5E6AD2", runtime_status: parameters.has("runtime") ? "connecting" : undefined,
    }),
    ...["Notion", "GitHub", "Xmind"].map((name) => presetCard("mcp", false, {
      name: name.toLowerCase(), display_name: name, category: "productivity", description: `Connect your ${name} workspace`,
      docs_url: "", transport: "streamableHttp", auth: "oauth", requires: "", note: "",
      install_supported: true, installed: false, configured: false, available: true,
      status: "not_installed", required_fields: [], connection_summary: "", source: "preset",
    })),
  ] : managing ? [presetCard("mcp", false, {
    name: "design", display_name: "Design MCP", category: "design", description: "Read design context",
    docs_url: "", transport: "streamableHttp", auth: "oauth", requires: "", note: "",
    install_supported: true, installed: false, configured: false, available: true,
    status: "not_installed", required_fields: [], connection_summary: "https://design.example/mcp", source: "preset",
  })] : [
    presetCard("plugin", true, unbrandedPlugin),
    presetCard("mcp", true, { ...unbrandedPlugin, name: "test-mcp", display_name: "Test MCP", source: "builtin", logo_url: "/missing-app-icon.svg" }),
    presetCard("mcp", true, { ...unbrandedPlugin, name: "brand-example", display_name: "Brand Example", source: "builtin", brand_color: "#5E6AD2" }),
  ];
  return <main className="mx-auto max-w-4xl p-6" style={connectionLayout ? { maxWidth: 800 } : undefined}><AppsCatalogSettings
    catalog={{ items }} catalogLoading={false} query=""
    filter={{ kind: pluginDialog ? "all" : managing || connectionLayout ? "mcp" : "all", status: pluginDialog || managing || connectionLayout ? "all" : "ready" }}
    cliActionKey={null} mcpActionKey={null}
    mcpOAuthFlow={connecting ? { flow_id: "fixture", name: "linear", status: "authorization_required", expires_in: 300 } : null}
    mcpOAuthPopupBlocked={false}
    mcpOAuthCallbackUrl="" mcpOAuthCompleting={false} mcpOAuthCallbackError={null}
    cliMessage={null} cliError={null} cliFocusName={null} mcpMessage={null} mcpError={null}
    mcpFieldValues={{}} customMcpForm={DEFAULT_CUSTOM_MCP_FORM} mcpConfigImport=""
    showBrandLogos={parameters.get("logos") !== "hidden"} requiresRestartPending={false}
    onQueryChange={noop} onFilterChange={noop} onCliAction={noop}
    onMcpAction={(action, name, values) => setActions((prev) => [...prev, { action, name, values }])}
    onMcpOAuthConnect={(name, reset, values) => {
      setActions((prev) => [...prev, { action: "oauth", name, reset, values }]);
      if (connectionLayout) setConnecting(true);
    }}
    onMcpOAuthCancel={() => setConnecting(false)} onMcpOAuthOpen={noop}
    onMcpOAuthCallbackUrlChange={noop} onMcpOAuthComplete={noop} onDismissStatus={noop}
    onBackToChat={noop} onMcpFieldChange={noop} onCustomMcpFormChange={noop}
    onMcpConfigImportChange={noop} onSaveCustomMcp={noop} onImportMcpConfig={noop}
    onMcpToolsChange={noop}
  />{managing && <output data-testid="mcp-actions">{JSON.stringify(actions)}</output>}</main>;
}
