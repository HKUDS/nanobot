import { useState } from "react";
import { SettingsView } from "@/components/settings/SettingsView";
import { VersionCheckRowView } from "@/components/settings/overview/VersionCheckRowView";
import { SettingsHint } from "@/components/settings/shared/SettingsHint";
import { Button } from "@/components/ui/button";
import { settings } from "@/dev/gallery/settings";

const baseSnapshot = {
  ...settings,
  model_call_order: ["Writing"],
  model_presets: [{
    ...settings.agent, name: "Writing", active: true, is_default: false,
  }],
  runtime_config: {
    "gateway.host": "127.0.0.1",
    "gateway.port": 8765,
    "network.proxy": "",
    "agents.defaults.max_tool_iterations": 200,
    "agents.defaults.session_ttl_minutes": 15,
  },
};

function snapshotFor(parameters?: URLSearchParams) {
  const requiresRestart = parameters?.get("restart") === "1";
  return {
    ...baseSnapshot,
    requires_restart: requiresRestart,
    restart_required_sections: requiresRestart ? ["advanced"] : [],
    restart_required_reasons: requiresRestart ? ["gateway.port"] : [],
  };
}

export function installSettingsInteractionApi(parameters?: URLSearchParams) {
  const snapshot = snapshotFor(parameters);
  const fetch = window.fetch.bind(window);
  window.fetch = (input, init) => String(input) === "/api/settings" ? Promise.resolve(Response.json(snapshot))
    : String(input) === "/api/settings/nanobot-features" ? Promise.resolve(Response.json({ features: [], enabled_count: 0 })) : fetch(input, init);
}

export function SettingsInteractionsFixture({ parameters }: { parameters?: URLSearchParams }) {
  const [events, setEvents] = useState<string[]>([]);
  const snapshot = snapshotFor(parameters);
  if (parameters?.get("mode") === "shell") {
    return (
      <div className="flex h-dvh flex-col">
        <output data-testid="settings-fixture-events" className="sr-only">{events.join(",")}</output>
        <SettingsView
          initialSection={parameters.get("section") === "overview" ? "overview" : "advanced"}
          initialSettings={snapshot}
          showSidebar
          themePreference="light"
          onBackToChat={() => setEvents((prev) => [...prev, "back"])}
          onLogout={() => setEvents((prev) => [...prev, "logout"])}
          onRestart={() => setEvents((prev) => [...prev, "restart"])}
          onChangeTheme={() => {}}
          onModelNameChange={() => {}}
        />
      </div>
    );
  }
  return <main className="p-4">
    <VersionCheckRowView currentVersion="1.0" result={{ type: "up-to-date" }} checking={false} onCheck={() => {}} />
    <SettingsHint description="Reading help">Reading size</SettingsHint>
    <Button disabled>Busy</Button>
    <SettingsView initialSection="models" initialSettings={snapshot} showSidebar={false} themePreference="light"
      onBackToChat={() => {}} onChangeTheme={() => {}} onModelNameChange={() => {}} />
  </main>;
}
