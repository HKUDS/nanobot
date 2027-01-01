import { ConversationLargeIcon } from "@/icons";

import type { ChannelUiContribution } from "@/channel-plugins/types";
import { chatAppGuideUrl } from "@/channel-plugins/catalog";

export default {
  presentation: {
    displayName: "SimpleX Chat",
    icon: ConversationLargeIcon,
    initials: "SX",
    color: "#0053D0",
    setup: {
      mode: "credentials",
      docsUrl: chatAppGuideUrl("simplex"),
      fields: [
        { key: "channels.simplex.wsUrl", section: "connection" },
        { key: "channels.simplex.linkType", section: "connection" },
        { key: "channels.simplex.groupPolicy", section: "behavior" },
        { key: "channels.simplex.allowFrom", section: "access" },
      ],
    },
  },
} satisfies ChannelUiContribution;
