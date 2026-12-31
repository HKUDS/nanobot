import { BellRing } from "@/icons";

import type { ChannelUiContribution } from "@/channel-plugins/types";
import { chatAppGuideUrl } from "@/channel-plugins/catalog";

export default {
  presentation: {
    displayName: "DingTalk",
    icon: BellRing,
    initials: "DT",
    color: "#1677FF",
    setup: {
      mode: "credentials",
      docsUrl: chatAppGuideUrl("dingtalk"),
      fields: [
        { key: "channels.dingtalk.clientId", section: "credentials" },
        { key: "channels.dingtalk.clientSecret", section: "credentials" },
        { key: "channels.dingtalk.allowFrom", section: "access" },
      ],
    },
  },
} satisfies ChannelUiContribution;
