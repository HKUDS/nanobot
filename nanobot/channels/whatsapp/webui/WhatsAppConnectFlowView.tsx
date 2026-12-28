import { useTranslation } from "react-i18next";

import { channelTranslator } from "@/channel-plugins/i18n";
import { ChannelQrConnectFlowView, type ChannelQrConnectFlowViewProps, type ChannelQrConnectLabels } from "@/components/settings/channels/ChannelQrConnectFlowView";
import { channelValidationMessage } from "@/components/settings/channels/validationMessages";

type WhatsAppConnectFlowViewProps = Omit<ChannelQrConnectFlowViewProps, "labels" | "autoStart" | "minimalPending">;

export function useWhatsAppConnectLabels(): ChannelQrConnectLabels {
  const { t } = useTranslation();
  const tx = channelTranslator(t, "whatsapp");
  return {
    qrAlt: tx("custom.qrAlt", "WhatsApp linking QR code"),
    scanTitle: tx("custom.scanTitle", "Link WhatsApp"),
    scanDescription: tx(
      "custom.scanDescription",
      "In WhatsApp, open Linked devices, choose Link a device, then scan this code.",
    ),
    waiting: tx("custom.waiting", "Waiting for WhatsApp…"),
    connected: tx("custom.connected", "WhatsApp is connected."),
    stopped: tx(
      "custom.stopped",
      "The WhatsApp connection attempt stopped. Start again to get a new code.",
    ),
    expired: tx("custom.expired", "This WhatsApp login has expired. Start again."),
    failed: tx("custom.failed", "Unable to connect WhatsApp. Try again."),
    connecting: tx("custom.connecting", "Connecting…"),
    scanAgain: tx("custom.scanAgain", "Link another account"),
    connect: tx("custom.connect", "Link WhatsApp"),
  };
}

export function WhatsAppConnectFlowView(props: WhatsAppConnectFlowViewProps) {
  const { t } = useTranslation();
  const labels = useWhatsAppConnectLabels();
  return (
    <ChannelQrConnectFlowView
      {...props}
      labels={labels}
      autoStart
      resolveMessage={(payload) => {
        if (payload.status === "succeeded") return labels.connected;
        if (payload.status === "cancelled") return labels.stopped;
        if (payload.message) return channelValidationMessage(payload.message, t);
        if (payload.status === "expired") return labels.expired;
        if (payload.status === "failed") return labels.failed;
        return labels.waiting;
      }}
    />
  );
}
