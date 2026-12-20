import { PlugZapLargeIcon } from "@/icons";

import type { ChannelUiContribution } from "@/channel-plugins/types";
import { chatAppGuideUrl } from "@/channel-plugins/catalog";

export default {
  presentation: {
    displayName: "NapCat",
    icon: PlugZapLargeIcon,
    initials: "NC",
    color: "#F97316",
    setup: {
      mode: "credentials",
      docsUrl: chatAppGuideUrl("napcat"),
      fields: [
        { key: "channels.napcat.wsUrl", section: "connection" },
        { key: "channels.napcat.accessToken", section: "credentials" },
        { key: "channels.napcat.groupPolicy", section: "behavior" },
        { key: "channels.napcat.allowFrom", section: "access" },
      ],
    },
  },
} satisfies ChannelUiContribution;
