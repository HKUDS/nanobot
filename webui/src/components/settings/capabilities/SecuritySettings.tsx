import { useState } from "react";
import { useTranslation } from "react-i18next";
import { RestartSettingsFooter, SettingsGroup, SettingsRow, SettingsSectionTitle } from "@/components/settings/shared/SettingsControls";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  compactAlert,
} from "@/components/ui/alert-dialog";
import { SegmentedControl } from "@/components/ui/segmented-control";
import type { NetworkSafetySettingsUpdate } from "@/lib/types";
import { CapabilityToggle, useCapabilityForm, type CapabilityForm } from "./CapabilityForm";

export { networkSafetyFormFromPayload } from "@/application/settings/editors/capabilities";

type PendingSecurityConfirm = "localServiceAccess" | "fullAccess";

export function AdvancedSettings(props: CapabilityForm<NetworkSafetySettingsUpdate> & { isNativeHostSurface: boolean }) {
  const { t } = useTranslation();
  const { form, isNativeHostSurface: native } = props;
  const { events, change, select, footer } = useCapabilityForm(props);
  const [pendingConfirm, setPendingConfirm] = useState<PendingSecurityConfirm | null>(null);
  const accessLabel = t("settings.rows.localServiceAccess", "Local Service Access");
  const confirmCopy = pendingConfirm === "localServiceAccess"
    ? {
        title: t("settings.securityConfirm.localServiceAccess.title"),
        description: native
          ? t("settings.securityConfirm.localServiceAccess.descriptionNative")
          : t("settings.securityConfirm.localServiceAccess.description"),
        cancel: t("settings.securityConfirm.localServiceAccess.cancel"),
        confirm: t("settings.securityConfirm.localServiceAccess.confirm"),
      }
    : pendingConfirm === "fullAccess"
      ? {
          title: t("settings.securityConfirm.fullAccess.title"),
          description: native
            ? t("settings.securityConfirm.fullAccess.descriptionNative")
            : t("settings.securityConfirm.fullAccess.description"),
          cancel: t("settings.securityConfirm.fullAccess.cancel"),
          confirm: t("settings.securityConfirm.fullAccess.confirm"),
        }
      : null;

  const confirmSecurityChange = () => {
    const action = pendingConfirm;
    setPendingConfirm(null);
    if (action === "localServiceAccess") select({ webuiAllowLocalServiceAccess: true });
    else if (action === "fullAccess") select({ webuiDefaultAccessMode: "full" });
  };

  return <div className="settings-stack" {...events}>
    <section>
      <SettingsSectionTitle>
        {native ? t("settings.sections.hostSafety", "App safety") : t("settings.sections.webuiSafety", "Web safety")}
      </SettingsSectionTitle>
      <SettingsGroup>
        <SettingsRow targetId="advanced:local-service-access" title={accessLabel}
          description={native
            ? t("settings.help.localServiceAccessNative", "Allow Full Access shell commands to reach services on this Mac.")
            : t("settings.help.localServiceAccess", "Allow Full Access shell commands to reach localhost services.")}>
          <CapabilityToggle title={accessLabel} checked={form.webuiAllowLocalServiceAccess}
            onChange={(webuiAllowLocalServiceAccess) => {
              if (webuiAllowLocalServiceAccess && !form.webuiAllowLocalServiceAccess) {
                setPendingConfirm("localServiceAccess");
                return;
              }
              change({ webuiAllowLocalServiceAccess });
            }} />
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
            onChange={(mode) => {
              if (mode === "full" && form.webuiDefaultAccessMode !== "full") {
                setPendingConfirm("fullAccess");
                return;
              }
              change({ webuiDefaultAccessMode: mode === "full" ? "full" : "default" });
            }}
          />
        </SettingsRow>
        <RestartSettingsFooter {...footer} />
      </SettingsGroup>
    </section>
    <AlertDialog open={pendingConfirm !== null} onOpenChange={(open) => { if (!open) setPendingConfirm(null); }}>
      <AlertDialogContent className={compactAlert.content}>
        <AlertDialogHeader className={compactAlert.header}>
          <AlertDialogTitle className={compactAlert.title}>{confirmCopy?.title}</AlertDialogTitle>
          <AlertDialogDescription className="text-ui">{confirmCopy?.description}</AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter className={compactAlert.footer}>
          <AlertDialogCancel className={compactAlert.cancel}>{confirmCopy?.cancel}</AlertDialogCancel>
          <AlertDialogAction className={compactAlert.destructive} onClick={confirmSecurityChange}>
            {confirmCopy?.confirm}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  </div>;
}
