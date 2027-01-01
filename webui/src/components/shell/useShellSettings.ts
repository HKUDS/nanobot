import { useEffect, useState } from "react";
import { createShellSettings, initialShellSettings } from "@/application/settings/shell-settings";
import type { ShellView } from "@/shell-route";
import { fetchSettings } from "@/lib/endpoints/settings";
import type { NanobotClient } from "@/lib/nanobot-client";

interface ShellSettingsOptions {
  client: NanobotClient;
  getToken: () => string;
  view: ShellView;
}

export function useShellSettings({ client, getToken, view }: ShellSettingsOptions) {
  // Keep a save's shell snapshot in the same React batch as the editor's draft reset.
  const [snapshot, publish] = useState(initialShellSettings);
  const [model] = useState(() => createShellSettings(publish));
  const settingsOwnsSnapshot = view === "settings" || view === "apps" || view === "automations";

  useEffect(() => {
    void model.bootstrap(settingsOwnsSnapshot ? undefined : () => fetchSettings(getToken(), "", client));
    return model.cancel;
  }, [model, client, getToken, settingsOwnsSnapshot]);

  const { setSettingsSnapshot, settingsRefreshGenerationRef } = model;
  return { ...snapshot, setSettingsSnapshot, settingsRefreshGenerationRef };
}
