import { useTranslation } from "react-i18next";
import { RestartSettingsFooter, RestartStateBadge, SettingsGroup, SettingsRow, SettingsSectionTitle } from "@/components/settings/shared/SettingsControls";
import { SegmentedControl } from "@/components/ui/segmented-control";
import type { NetworkSafetySettingsUpdate } from "@/lib/types";
import { CapabilityToggle, useCapabilityForm, type CapabilityForm } from "./CapabilityForm";

export { networkSafetyFormFromPayload } from "@/application/settings/editors/capabilities";

export function AdvancedSettings(props: CapabilityForm<NetworkSafetySettingsUpdate> & {
  isNativeHostSurface: boolean;
  pendingLocalServiceRestart?: boolean;
  sectionPendingRestart?: boolean;
}) {
  const { t } = useTranslation();
  const { form, isNativeHostSurface: native, pendingLocalServiceRestart = false, sectionPendingRestart = false } = props;
  const { events, change, footer } = useCapabilityForm(props);
  const accessLabel = t("settings.rows.localServiceAccess", "Local Service Access");
  const sectionTitle = native
    ? t("settings.sections.hostSafety", "App safety")
    : t("settings.sections.webuiSafety", "Web safety");
  return <div className="settings-stack" {...events}>
    <section>
      {sectionPendingRestart && !pendingLocalServiceRestart ? (
        <div className="settings-section-heading mb-5">
          <SettingsSectionTitle>{sectionTitle}</SettingsSectionTitle>
          <RestartStateBadge state="pending" />
        </div>
      ) : (
        <SettingsSectionTitle>{sectionTitle}</SettingsSectionTitle>
      )}
      <SettingsGroup>
        <SettingsRow targetId="advanced:local-service-access" title={accessLabel}
          requiresRestart
          pendingRestart={pendingLocalServiceRestart}
          description={native
            ? t("settings.help.localServiceAccessNative", "Allow Full Access shell commands to reach services on this Mac.")
            : t("settings.help.localServiceAccess", "Allow Full Access shell commands to reach localhost services.")}>
          <CapabilityToggle title={accessLabel} checked={form.webuiAllowLocalServiceAccess}
            onChange={(webuiAllowLocalServiceAccess) => change({ webuiAllowLocalServiceAccess })} />
        </SettingsRow>
        <SettingsRow targetId="advanced:default-access" title={t("settings.rows.webuiDefaultAccess", "Default access")}
          description={native
            ? t("settings.help.webuiDefaultAccessNative", "Used by native chats without a project-specific permission.")
            : t("settings.help.webuiDefaultAccess", "Used by web chats without a project-specific permission.")}>
          <SegmentedControl
            value={form.webuiDefaultAccessMode}
            options={[
              { value: "default", label: t("settings.values.defaultPermission", "Default Permission") },
              { value: "full", label: t("settings.values.fullAccess", "Full Access") },
            ]}
            onChange={(mode) => change({ webuiDefaultAccessMode: mode === "full" ? "full" : "default" })}
          />
        </SettingsRow>
        <RestartSettingsFooter {...footer} />
      </SettingsGroup>
    </section>
  </div>;
}
