import { useState } from "react";

import { SettingsView } from "@/components/settings/SettingsView";
import { RUNTIME_CONFIG_FIELDS } from "@/components/settings/system/runtime-config-fields";
import { settings } from "@/dev/gallery/settings";
import { NanobotClient } from "@/lib/nanobot-client";
import type { RuntimeConfigValue, SettingsPayload } from "@/lib/types";
import { ClientProvider } from "@/providers/ClientProvider";

const path = "agents.defaults.session_ttl_minutes";
const storageKey = "fixture.idle-compaction-minutes";
const client = new NanobotClient({ url: "ws://127.0.0.1:1", reconnect: false });
let failNext = false;
const options = new URLSearchParams(location.search);
const native = options.has("native");
const initial: SettingsPayload = {
  ...settings,
  ...(native ? {
    surface: "native" as const,
    runtime_capabilities: { can_restart_engine: true, can_open_logs: false, can_export_diagnostics: false },
    requires_restart: true, restart_required_sections: ["runtime"], restart_required_reasons: ["gateway.port"],
  } : {}),
  runtime_config: Object.fromEntries(RUNTIME_CONFIG_FIELDS.map((field) => [field.path,
    field.kind === "boolean" ? false : field.kind === "toggle" ? field.options?.[0] ?? ""
      : field.kind === "list" ? [] : field.kind === "number" ? 20 : field.kind === "duration" ? 60 : "",
  ])),
};
initial.runtime_config![path] = Number(localStorage.getItem(storageKey) ?? 720);
let persisted = initial;

client.requestMutation = async <T,>(action: string, payload?: Record<string, unknown>): Promise<T> => {
  if (action === "profile_import.preview") {
    const base = { workspace: "", chats: 14, existing: 0, models: true, other: false };
    if (payload?.path) {
      return { profiles: [{ ...base, id: "custom", chats: 0, name: "archive", path: String(payload.path) }] } as T;
    }
    if (options.has("temporaryOnly")) {
      const profiles = Array.from({ length: 108 }, (_, i) => ({
        ...base, id: String(i), name: `tmp-${i}`, path: `/tmp/${i}`, other: true,
      }));
      return { profiles } as T;
    }
    const work = { ...base, id: "work", name: "work", path: "/profiles/work", chats: 138 };
    const personal = { ...base, id: "personal", name: "personal", path: "/profiles/personal" };
    const profiles = document.body.dataset.sourceRemoved ? [personal] : [
      work, personal, { ...work, id: "backup", path: "/backups/work" },
      { ...base, id: "lab", name: "research", path: "/Users/demo/Library/Application Support/nanobot (beta)/data",
        workspace: "/Users/demo/projects/research", other: true, existing: 6 },
    ];
    return { profiles } as T;
  }
  if (action === "profile_import.apply") {
    document.body.dataset.imported = JSON.stringify(payload);
    return { chats: 14, models: true } as T;
  }
  if (native && action === "settings.network_safety.update") {
    persisted = { ...persisted, advanced: { ...persisted.advanced,
      webui_allow_local_service_access: Boolean(payload?.webui_allow_local_service_access),
    } };
    return persisted as T;
  }
  if (action !== "settings.runtime_config.update") throw new Error(`Unexpected mutation: ${action}`);
  if (failNext) {
    failNext = false;
    throw new Error("Fixture save failed");
  }
  const values = payload?.values as Record<string, RuntimeConfigValue>;
  if (path in values) localStorage.setItem(storageKey, String(values[path]));
  persisted = { ...persisted, runtime_config: { ...persisted.runtime_config, ...values } };
  return persisted as T;
};

export function installIdleCompactionApi() {
  const fetch = window.fetch.bind(window);
  window.fetch = async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input), location.href);
    if (url.origin !== location.origin || !url.pathname.startsWith("/api/")) return fetch(input, init);
    if (url.pathname === "/api/settings" && document.body.dataset.imported) document.body.dataset.refreshed = "yes";
    const bodies: Record<string, unknown> = {
      "/api/workspaces": { controls: {}, recent_projects: [], locations: { home: "/profiles", desktop: "/profiles/Desktop" } },
      "/api/workspaces/directories": {
        path: url.searchParams.get("path"), parent: "/profiles",
        entries: [{ name: "archive", path: "/profiles/work/archive" }],
      },
      "/api/settings": persisted,
      "/api/settings/nanobot-features": { features: [], enabled_count: 0, requires_restart: false },
    };
    return Response.json(bodies[url.pathname] ?? {});
  };
}

export function IdleCompactionFixture() {
  const [snapshot, setSnapshot] = useState(initial);
  const capabilities = options.has("noImport") ? [] : ["webui.profile-import.v1"];
  return <ClientProvider client={client} token="fixture" webuiCapabilities={capabilities}>
    <div className="flex min-h-screen flex-col">
      <div className="flex gap-3 p-2 text-xs">
        <button onClick={() => { failNext = true; }}>Fail next save</button>
        {native && <output aria-label="Saved local access">{String(snapshot.advanced.webui_allow_local_service_access)}</output>}
        <output aria-label="Persisted minutes">{String(snapshot.runtime_config?.[path])}</output>
      </div>
      <SettingsView themePreference="light" initialSection={native ? "advanced" : "runtime"} initialSettings={initial}
        onSettingsChange={setSnapshot} onChangeTheme={() => {}} onBackToChat={() => {}}
        onModelNameChange={() => {}} onRestart={() => {}} onNativeEngineRestart={native ? async () => {
          persisted = { ...persisted, requires_restart: false, restart_required_sections: [], restart_required_reasons: [] };
          return "restarted";
        } : undefined} />
    </div>
  </ClientProvider>;
}
