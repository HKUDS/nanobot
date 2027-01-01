import type { ChannelPluginConnectFlowProps } from "@/channel-plugins/types";
import { ChannelQrConnectFlow } from "@/components/settings/channels/ChannelQrConnectFlow";

import { WhatsAppConnectFlowView, useWhatsAppConnectLabels } from "./WhatsAppConnectFlowView";

export function WhatsAppConnectFlow({
  idleLabel,
  connectRequestId,
  manualOpen = false,
  onFeaturesUpdate,
}: ChannelPluginConnectFlowProps) {
  const labels = useWhatsAppConnectLabels();

  return (
    <ChannelQrConnectFlow
      channelName="whatsapp"
      idleLabel={idleLabel}
      connectRequestId={connectRequestId}
      autoStart
      forceOnRepeat
      cancelWhenHidden={manualOpen}
      labels={labels}
      renderView={(props) => <WhatsAppConnectFlowView {...props} />}
      onFeaturesUpdate={onFeaturesUpdate}
    />
  );
}
