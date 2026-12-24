import type { ReactNode } from "react";

import { ChannelQrConnectFlow } from "@/components/settings/channels/ChannelQrConnectFlow";
import type { NanobotFeaturesPayload } from "@/lib/types";

import { FeishuConnectFlowView, useFeishuConnectLabels } from "./FeishuConnectFlowView";

export function FeishuConnectFlow({
  instanceId = "default",
  domain = "feishu",
  mode = "replace",
  idleLabel,
  scanAgainLabel,
  connectRequestId,
  onFeaturesUpdate,
  renderActions,
}: {
  token: string;
  instanceId?: string;
  domain?: string;
  mode?: "replace" | "create";
  idleLabel?: string;
  scanAgainLabel?: string;
  connectRequestId?: number;
  onFeaturesUpdate: (payload: NanobotFeaturesPayload) => void;
  renderActions?: (connectButton: ReactNode) => ReactNode;
}) {
  const labels = useFeishuConnectLabels();
  const resolvedDomain = domain.trim().toLowerCase() === "lark" ? "lark" : "feishu";
  return (
    <ChannelQrConnectFlow
      channelName="feishu"
      startParams={{ domain: resolvedDomain, instance_id: instanceId, mode }}
      idleLabel={idleLabel}
      connectRequestId={connectRequestId}
      onFeaturesUpdate={onFeaturesUpdate}
      labels={scanAgainLabel ? { ...labels, scanAgain: scanAgainLabel } : labels}
      renderActions={renderActions}
      renderView={(props) => <FeishuConnectFlowView {...props} scanAgainLabel={scanAgainLabel} />}
    />
  );
}
