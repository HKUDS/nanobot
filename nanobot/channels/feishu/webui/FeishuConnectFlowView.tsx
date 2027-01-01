import { useTranslation } from "react-i18next";

import { channelTranslator } from "@/channel-plugins/i18n";
import { ChannelQrConnectFlowView, type ChannelQrConnectFlowViewProps, type ChannelQrConnectLabels } from "@/components/settings/channels/ChannelQrConnectFlowView";
import { channelValidationMessage } from "@/components/settings/channels/validationMessages";

type FeishuConnectFlowViewProps = Omit<ChannelQrConnectFlowViewProps, "labels"> & {
  scanAgainLabel?: string;
};

export function useFeishuConnectLabels(): ChannelQrConnectLabels {
  const { t } = useTranslation();
  const tx = channelTranslator(t, "feishu");
  return {
    qrAlt: tx("custom.qrAlt", "Feishu connection QR code"),
    scanTitle: tx("custom.scanTitle", "Scan with Feishu"),
    scanDescription: tx(
      "custom.scanDescription",
      "Use Feishu or Lark on your phone to scan this code. nanobot will finish setup automatically after authorization.",
    ),
    waiting: tx("custom.waiting", "Waiting for authorization..."),
    connected: tx("custom.connected", "Feishu is connected."),
    stopped: tx("custom.stopped", "Connection stopped."),
    expired: tx("custom.expired", "This Feishu connection has expired. Start again."),
    failed: tx("custom.failed", "Unable to connect Feishu. Try again."),
    connecting: tx("custom.connecting", "Connecting..."),
    scanAgain: t("settings.channels.scanAgain", { defaultValue: "Scan again" }),
    connect: t("settings.channels.connect", { defaultValue: "Connect" }),
  };
}

export function FeishuConnectFlowView({ scanAgainLabel, ...props }: FeishuConnectFlowViewProps) {
  const { t } = useTranslation();
  const labels = useFeishuConnectLabels();
  const resolvedLabels = scanAgainLabel ? { ...labels, scanAgain: scanAgainLabel } : labels;
  return (
    <ChannelQrConnectFlowView
      {...props}
      labels={resolvedLabels}
      resolveMessage={(payload) => {
        if (payload.status === "succeeded") return resolvedLabels.connected;
        if (payload.status === "cancelled") return resolvedLabels.stopped;
        if (payload.message) return channelValidationMessage(payload.message, t);
        if (payload.status === "expired") return resolvedLabels.expired;
        if (payload.status === "failed") return resolvedLabels.failed;
        return resolvedLabels.waiting;
      }}
    />
  );
}
