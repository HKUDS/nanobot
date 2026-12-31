import { useTranslation } from "react-i18next";
import { SettingsGroup, SettingsSectionTitle } from "@/components/settings/shared/SettingsControls";
import { BrowserNotificationSettings, NotificationPreference, type NotificationPreferences } from "./BrowserNotificationSettings";

export function NotificationSettings(props: NotificationPreferences) {
  const { t } = useTranslation();
  return (
    <div className="settings-stack">
      <section>
        <SettingsSectionTitle>{t("settings.notifications.scope")}</SettingsSectionTitle>
        <SettingsGroup>
          <BrowserNotificationSettings {...props} />
          <NotificationPreference {...props} field="notificationSound" />
        </SettingsGroup>
      </section>
    </div>
  );
}
