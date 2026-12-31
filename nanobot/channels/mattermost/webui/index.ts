import type { ChannelUiContribution } from "@/channel-plugins/types";
import { chatAppGuideUrl } from "@/channel-plugins/catalog";

export default {
  presentation: {
    logoUrl: "/brand/channels/mattermost.svg",
    displayName: "Mattermost",
    initials: "MM",
    color: "#1C58D9",
    setup: {
      mode: "credentials",
      docsUrl: chatAppGuideUrl("mattermost"),
      fields: [
        { key: "channels.mattermost.serverUrl", section: "connection" },
        { key: "channels.mattermost.teamId", section: "account" },
        { key: "channels.mattermost.token", section: "credentials" },
        { key: "channels.mattermost.allowFrom", section: "access" },
        { key: "channels.mattermost.allowFromMatchMode", section: "access" },
        {
          key: "channels.mattermost.groupAllowFrom",
          section: "access",
          visibleWhen: (values) =>
            values["channels.mattermost.groupPolicy"] === "allowlist"
            || values["channels.mattermost.groupPolicyInThread"] === "allowlist",
        },
        { key: "channels.mattermost.dm.enabled", section: "access" },
        {
          key: "channels.mattermost.dm.policy",
          section: "access",
          visibleWhen: (values) => values["channels.mattermost.dm.enabled"] !== "false",
        },
        {
          key: "channels.mattermost.dm.allowFrom",
          section: "access",
          visibleWhen: (values) =>
            values["channels.mattermost.dm.enabled"] !== "false"
            && values["channels.mattermost.dm.policy"] === "allowlist",
        },
        { key: "channels.mattermost.groupPolicy", section: "behavior" },
        { key: "channels.mattermost.groupPolicyInThread", section: "behavior" },
        { key: "channels.mattermost.replyInThread", section: "behavior" },
        { key: "channels.mattermost.includeThreadContext", section: "behavior" },
        {
          key: "channels.mattermost.threadContextLimit",
          section: "behavior",
          visibleWhen: (values) => values["channels.mattermost.includeThreadContext"] !== "false",
        },
        { key: "channels.mattermost.streaming", section: "behavior" },
        { key: "channels.mattermost.reactEmoji", section: "behavior" },
        { key: "channels.mattermost.doneEmoji", section: "behavior" },
        { key: "channels.mattermost.sendProgress", section: "behavior" },
        { key: "channels.mattermost.sendToolHints", section: "behavior" },
      ],
    },
  },
} satisfies ChannelUiContribution;
