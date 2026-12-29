import { useTranslation } from "react-i18next";
import { channelTranslator } from "@/channel-plugins/i18n";
import type { ChannelConfigField } from "@/channel-plugins/catalog";
import { defaultChannelFieldValues } from "@/components/settings/channels/CredentialForm";
import { configureChannel, disableNanobotFeature } from "@/lib/api";
import type { NanobotFeaturesPayload } from "@/lib/types";
import { useClient } from "@/providers/ClientProvider";
import { manageLinearWorkspace } from "./api";
import type { LinearInstallationSummary } from "./types";
import { LinearResetConnectionView } from "./LinearResetConnectionView";
export function LinearResetConnection({
  fields, disabled, onBusyChange, onWorkspacesChange, onWorkspaceRemoved, onFeaturesUpdate, onComplete,
}: {
  fields: ChannelConfigField[]; disabled: boolean; onBusyChange: (busy: boolean) => void;
  onWorkspacesChange: (workspaces: LinearInstallationSummary[]) => void;
  onWorkspaceRemoved: (organizationId: string) => void;
  onFeaturesUpdate: (payload: NanobotFeaturesPayload) => void; onComplete?: () => void;
}) {
  const { client } = useClient();
  const { t } = useTranslation();
  const tx = channelTranslator(t, "linear");
  const reset = async () => {
    onBusyChange(true);
    const inspectError = () => new Error(tx("custom.resetInspectFailed", "Could not verify connected workspaces. App settings were kept."));
    const inspect = async () => {
      const { installations } = await manageLinearWorkspace(client, { operation: "inspect" });
      if (!installations) throw inspectError();
      onWorkspacesChange(installations);
      return installations;
    };
    try {
      for (const { organization_id } of await inspect()) {
        const { installations } = await manageLinearWorkspace(client, { operation: "disconnect", organization_id });
        if (!installations || installations.some(item => item.organization_id === organization_id)) throw inspectError();
        onWorkspaceRemoved(organization_id);
        onWorkspacesChange(installations);
      }
      if ((await inspect()).length) throw new Error(tx("custom.resetChanged", "Another workspace was connected. Review the connections and try again."));
      const stopped = await disableNanobotFeature(client, "linear");
      onFeaturesUpdate(stopped);
      const linear = stopped.features.find(item => item.name === "linear");
      if (!linear || linear.enabled || linear.runtime_status === "running" || stopped.requires_restart || stopped.last_action?.ok === false) {
        throw new Error(tx("custom.resetStopFailed", "The Linear channel could not be stopped. App settings were kept."));
      }
      const defaults = defaultChannelFieldValues(fields);
      const result = await configureChannel(client, "linear", Object.fromEntries(fields.map(f => [f.key, f.secret ? null : defaults[f.key]])));
      if (!result.saved) throw new Error(tx("custom.resetSaveFailed", "Could not clear the app settings. Please retry."));
      if (result.nanobot_features) onFeaturesUpdate(result.nanobot_features);
      onComplete?.();
    } finally { onBusyChange(false); }
  };
  return <LinearResetConnectionView disabled={disabled} onReset={reset} />;
}
