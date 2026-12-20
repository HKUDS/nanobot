import type { ChannelPluginPanelProps } from "@/channel-plugins/types";
import { ChannelInstancesPanel } from "@/components/settings/channels/ChannelInstancesPanel";
import {
  disableNanobotFeature,
  fetchNanobotFeatures,
  startChannelConnect,
} from "@/lib/api";
import type { NanobotChannelInstanceInfo } from "@/lib/types";
import { useClient } from "@/providers/ClientProvider";
import { FeishuAssistantsPanelView } from "./FeishuAssistantsPanelView";
import { FeishuConnectFlow } from "./FeishuConnectFlow";

export function FeishuAssistantsPanel({
  token,
  feature,
  showBrandLogos,
  connectRequestId = 0,
  onFeaturesUpdate,
  onBeforeCloseChange,
}: ChannelPluginPanelProps) {
  const { client } = useClient();

  const removeInstance = async (instance: NanobotChannelInstanceInfo) => {
    if (instance.enabled) {
      await disableNanobotFeature(client, "feishu", { instanceId: instance.id });
    }
    await startChannelConnect(client, "feishu", {
      operation: "remove",
      instance_id: instance.id,
    });
    onFeaturesUpdate(await fetchNanobotFeatures(token));
  };

  return <ChannelInstancesPanel
    feature={feature}
    showBrandLogos={showBrandLogos}
    onFeaturesUpdate={onFeaturesUpdate}
    onBeforeCloseChange={onBeforeCloseChange}
    renderView={(props) => <FeishuAssistantsPanelView
      {...props}
      connectRequestId={connectRequestId}
      onRemoveInstance={removeInstance}
      renderConnectFlow={(options) => <FeishuConnectFlow
        {...options}
        token={token}
        onFeaturesUpdate={onFeaturesUpdate}
      />}
    />}
  />;
}
