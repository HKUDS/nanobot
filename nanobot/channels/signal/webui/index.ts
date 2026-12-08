import type { ChannelUiContribution } from "@/channel-plugins/types";
import { SIGNAL_BRAND_MARK, chatAppGuideUrl } from "@/channel-plugins/catalog";

export default {
  presentation: {
    logoUrl: SIGNAL_BRAND_MARK.url,
    displayName: "Signal",
    initials: "SG",
    color: "#3A76F0",
    setup: {
      mode: "credentials",
      docsUrl: chatAppGuideUrl("signal"),
      fields: [
        { key: "channels.signal.phoneNumber", section: "account" },
        { key: "channels.signal.daemonHost", section: "connection" },
        { key: "channels.signal.daemonPort", section: "connection" },
        { key: "channels.signal.dm.allowFrom", section: "access" },
        { key: "channels.signal.group.allowFrom", section: "access" },
      ],
    },
  },
} satisfies ChannelUiContribution;
