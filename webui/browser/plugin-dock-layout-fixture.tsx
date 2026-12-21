import { useEffect, useState } from "react";

import { ChatPluginDock } from "@/components/plugins/ChatPluginDock";
import { ThreadComposer } from "@/components/thread/ThreadComposer";
import { ThreadViewport } from "@/components/thread/ThreadViewport";
import { getToolsCatalog } from "@/lib/tools-catalog-cache";
import type { McpPresetInfo, UIMessage, WorkspaceScopePayload } from "@/lib/types";
import { useClient } from "@/providers/ClientProvider";

const THREAD_MESSAGES: UIMessage[] = [
  { id: "dock-q1", role: "user", content: "Check the composer send button.", createdAt: 1_700_000_000_000 },
  { id: "dock-a1", role: "assistant", content: "Ready for your next message.", createdAt: 1_700_000_001_000 },
];

const INITIAL_SCOPE: WorkspaceScopePayload = {
  project_path: "/projects/nanobot",
  project_name: "nanobot",
  access_mode: "full",
};

function makePreset(overrides: Partial<McpPresetInfo> & { name: string; display_name: string }): McpPresetInfo {
  return {
    category: "Plugin",
    description: "Plugin fixture",
    docs_url: "",
    transport: "stdio",
    requires: "",
    permissions: [],
    plugin_skills: [],
    plugin_servers: [],
    note: "",
    install_supported: false,
    installed: true,
    configured: true,
    enabled: false,
    available: false,
    status: "disabled",
    required_fields: [],
    connection_summary: "",
    source: "agent-plugin",
    ...overrides,
  };
}

function buildPresets(includePages: boolean): McpPresetInfo[] {
  const services: McpPresetInfo[] = [
    makePreset({
      name: "plugin-svc-alpha",
      display_name: "Service Alpha",
      runtime_service: {
        declared: true,
        authorized: false,
        running: false,
        fingerprint_changed: false,
        status: "disabled",
      },
    }),
    makePreset({
      name: "plugin-svc-beta",
      display_name: "Service Beta",
      runtime_service: {
        declared: true,
        authorized: true,
        running: true,
        fingerprint_changed: false,
        status: "running",
      },
    }),
    makePreset({
      name: "plugin-svc-gamma",
      display_name: "Service Gamma",
      runtime_service: {
        declared: true,
        authorized: true,
        running: true,
        fingerprint_changed: false,
        status: "running",
      },
    }),
  ];
  if (!includePages) return services;
  return [
    ...services,
    makePreset({
      name: "plugin-board",
      display_name: "Sample Board",
      plugin_fingerprint: "a".repeat(64),
      webui_authorized: true,
      webui_views: [{ id: "board", title: "Task Board", authorized: true }],
    }),
    makePreset({
      name: "plugin-notes",
      display_name: "Peer Notes",
      plugin_fingerprint: "b".repeat(64),
      webui_authorized: true,
      webui_views: [{ id: "notes", title: "Scratch Pad", authorized: true }],
    }),
  ];
}

export function PluginDockLayoutFixture({ parameters }: { parameters: URLSearchParams }) {
  const { client, token } = useClient();
  const mode = parameters.get("mode") === "thread" ? "thread" : "hero";
  const includePages = parameters.has("pages");
  const [scope, setScope] = useState<WorkspaceScopePayload>(INITIAL_SCOPE);

  useEffect(() => {
    const catalog = getToolsCatalog(client, token);
    const presets = buildPresets(includePages);
    catalog.setMcpPresets({ presets, installed_count: includePages ? 4 : 2 });
  }, [client, includePages, token]);

  return (
    <div className="relative flex w-full flex-col overflow-hidden bg-background" style={{ height: "100dvh" }}>
      <main className="thread-workspace relative flex min-h-0 flex-1 flex-col overflow-hidden bg-background" style={{ height: "100%" }}>
        <ThreadViewport
          messages={mode === "thread" ? THREAD_MESSAGES : []}
          isStreaming={false}
          conversationReady
          conversationKey={mode === "thread" ? "websocket:dock-thread" : null}
          hasMoreBefore={false}
          composer={(
            <ThreadComposer
              variant={mode}
              onSend={() => {}}
              modelLabel="Default"
              workspaceScope={scope}
              workspaceDefaultScope={INITIAL_SCOPE}
              onWorkspaceScopeChange={setScope}
            />
          )}
        />
      </main>
      <ChatPluginDock theme="dark" visible layoutKey={`${mode}:${includePages ? "pages" : "services"}`} />
    </div>
  );
}
