import type { ChannelUiContribution } from "@/channel-plugins/types";
import { chatAppGuideUrl } from "@/channel-plugins/catalog";

export default {
  presentation: {
    logoUrl: "/brand/channels/matrix.svg",
    displayName: "Matrix",
    initials: "MX",
    color: "#0DBD8B",
    setup: {
      mode: "credentials",
      docsUrl: chatAppGuideUrl("matrix"),
      fields: [
        { key: "channels.matrix.homeserver", section: "connection" },
        { key: "channels.matrix.useProxy", section: "connection", control: "switch" },
        { key: "channels.matrix.userId", section: "account" },
        { key: "channels.matrix.password", section: "credentials" },
        { key: "channels.matrix.accessToken", section: "credentials" },
        { key: "channels.matrix.deviceId", section: "credentials" },
        { key: "channels.matrix.allowFrom", section: "access" },
        {
          key: "channels.matrix.groupAllowFrom",
          section: "access",
          visibleWhen: (values) => values["channels.matrix.groupPolicy"] === "allowlist",
        },
        { key: "channels.matrix.groupPolicy", section: "behavior" },
        { key: "channels.matrix.groupPolicyOverrides", section: "behavior" },
        { key: "channels.matrix.allowRoomMentions", section: "behavior" },
        { key: "channels.matrix.replyToMessage", section: "behavior" },
        { key: "channels.matrix.streaming", section: "behavior" },
        { key: "channels.matrix.e2eeEnabled", section: "security" },
        {
          key: "channels.matrix.sasVerification",
          section: "security",
          visibleWhen: (values) => values["channels.matrix.e2eeEnabled"] === "true",
        },
        { key: "channels.matrix.syncStopGraceSeconds", section: "advanced" },
        { key: "channels.matrix.maxMediaBytes", section: "advanced" },
        { key: "channels.matrix.maxConcurrentMediaDownloads", section: "advanced" },
      ],
    },
  },
} satisfies ChannelUiContribution;
