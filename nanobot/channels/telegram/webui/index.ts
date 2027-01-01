import type { ChannelUiContribution } from "@/channel-plugins/types";
import { chatAppGuideUrl } from "@/channel-plugins/catalog";
import { supportedLocales } from "@/i18n/config";

export default {
  presentation: {
    logoUrl: "/brand/channels/telegram.svg",
    displayName: "Telegram",
    initials: "TG",
    color: "#229ED9",
    setup: {
      mode: "credentials",
      docsUrl: chatAppGuideUrl("telegram"),
      fields: [
        { key: "channels.telegram.token", section: "credentials" },
        { key: "channels.telegram.useProxy", section: "connection", control: "switch" },
        { key: "channels.telegram.mode", section: "connection" },
        {
          key: "channels.telegram.webhookUrl",
          section: "connection",
          visibleWhen: (values) => values["channels.telegram.mode"] === "webhook",
        },
        {
          key: "channels.telegram.webhookListenHost",
          section: "connection",
          visibleWhen: (values) => values["channels.telegram.mode"] === "webhook",
        },
        {
          key: "channels.telegram.webhookListenPort",
          section: "connection",
          visibleWhen: (values) => values["channels.telegram.mode"] === "webhook",
        },
        {
          key: "channels.telegram.webhookPath",
          section: "connection",
          visibleWhen: (values) => values["channels.telegram.mode"] === "webhook",
        },
        {
          key: "channels.telegram.webhookSecretToken",
          section: "connection",
          visibleWhen: (values) => values["channels.telegram.mode"] === "webhook",
        },
        {
          key: "channels.telegram.webhookMaxConnections",
          section: "connection",
          visibleWhen: (values) => values["channels.telegram.mode"] === "webhook",
        },
        { key: "channels.telegram.allowFrom", section: "access" },
        {
          key: "channels.telegram.language",
          section: "behavior",
          control: "select",
          choiceLabels: Object.fromEntries(supportedLocales.map(({ code, nativeLabel }) => [code, nativeLabel])),
        },
        { key: "channels.telegram.groupPolicy", section: "behavior" },
        { key: "channels.telegram.replyToMessage", section: "behavior" },
        { key: "channels.telegram.reactEmoji", section: "behavior" },
        { key: "channels.telegram.streaming", section: "behavior" },
        {
          key: "channels.telegram.streamEditInterval",
          section: "behavior",
          visibleWhen: (values) => values["channels.telegram.streaming"] !== "false",
        },
        { key: "channels.telegram.inlineKeyboards", section: "behavior" },
        { key: "channels.telegram.richMessages", section: "behavior" },
        { key: "channels.telegram.coalesceToolHints", section: "behavior" },
        { key: "channels.telegram.autoTopicTitle", section: "behavior" },
        {
          key: "channels.telegram.autoTopicTitleMaxChars",
          section: "behavior",
          visibleWhen: (values) => values["channels.telegram.autoTopicTitle"] === "true",
        },
        { key: "channels.telegram.connectionPoolSize", section: "advanced" },
        { key: "channels.telegram.poolTimeout", section: "advanced" },
      ],
    },
  },
} satisfies ChannelUiContribution;
