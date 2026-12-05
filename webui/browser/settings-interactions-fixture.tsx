import { SettingsView } from "@/components/settings/SettingsView";
import { VersionCheckRowView } from "@/components/settings/overview/VersionCheckRowView";
import { SettingsHint } from "@/components/settings/shared/SettingsHint";
import { Button } from "@/components/ui/button";
import { settings } from "@/dev/gallery/settings";

const snapshot = { ...settings, model_call_order: ["Writing"], model_presets: [{
  ...settings.agent, name: "Writing", active: true, is_default: false,
}] };
export function installSettingsInteractionApi() {
  const fetch = window.fetch.bind(window);
  window.fetch = (input, init) => String(input) === "/api/settings" ? Promise.resolve(Response.json(snapshot))
    : String(input) === "/api/settings/nanobot-features" ? Promise.resolve(Response.json({ features: [], enabled_count: 0 })) : fetch(input, init);
}
export function SettingsInteractionsFixture() {
  return <main className="p-4">
    <VersionCheckRowView currentVersion="1.0" result={{ type: "up-to-date" }} checking={false} onCheck={() => {}} />
    <SettingsHint description="Reading help">Reading size</SettingsHint>
    <Button disabled>Busy</Button>
    <SettingsView initialSection="models" initialSettings={snapshot} showSidebar={false} themePreference="light"
      onBackToChat={() => {}} onChangeTheme={() => {}} onModelNameChange={() => {}} />
  </main>;
}
