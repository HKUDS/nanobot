import type { ComponentProps } from "react";
import { SettingsPage } from "@/components/settings/SettingsPage";
import { useSettingsController } from "@/components/settings/useSettingsController";

type SettingsViewProps = Omit<ComponentProps<typeof SettingsPage>, "controller"> &
  Parameters<typeof useSettingsController>[0];

export function SettingsView(props: SettingsViewProps) {
  const controller = useSettingsController(props);
  return <SettingsPage {...props} controller={controller} />;
}
