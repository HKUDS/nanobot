import type { Dispatch, SetStateAction } from "react";
import { useTranslation } from "react-i18next";
import { SettingsGroup, SettingsRow, SettingsSectionTitle } from "@/components/settings/shared/SettingsControls";
import { ToggleButton } from "@/components/ui/toggle-button";
import type { LocalPreferences } from "@/lib/local-preferences";
import { isManagedDesktopWindow } from "@/lib/runtime";
import { TaskNotificationSettings } from "./TaskNotificationSettings";

export function NotificationSettings({ localPrefs, onChangeLocalPrefs }: {
  localPrefs: LocalPreferences;
  onChangeLocalPrefs: Dispatch<SetStateAction<LocalPreferences>>;
}) {
  const { t } = useTranslation();
  return (
    <div className="settings-stack">
      <section>
        <SettingsSectionTitle>{t(isManagedDesktopWindow() ? "settings.notifications.appScope" : "settings.notifications.scope")}</SettingsSectionTitle>
        <SettingsGroup>
          <TaskNotificationSettings localPrefs={localPrefs} onChangeLocalPrefs={onChangeLocalPrefs} />
          <div className="settings-list-inset" aria-hidden="true">
            <div className="border-t border-border/40" />
          </div>
          <SettingsRow targetId="notifications:sound" title={t("settings.rows.notificationSound")} description={t("settings.help.notificationSound")}>
            <ToggleButton checked={localPrefs.notificationSound}
              onChange={(notificationSound) => onChangeLocalPrefs((previous) => ({ ...previous, notificationSound }))}
              ariaLabel={t("settings.rows.notificationSound")}
              label={t(localPrefs.notificationSound ? "settings.values.on" : "settings.values.off")} />
          </SettingsRow>
        </SettingsGroup>
      </section>
    </div>
  );
}
