import type { ChannelUiContribution } from "@/channel-plugins/types";
import { chatAppGuideUrl } from "@/channel-plugins/catalog";
import { supportedLocales } from "@/i18n/config";
const K = (name: string) => `channels.telegram.${name}`;
const group = (section: string, ...names: string[]) => names.map(name => ({ key: K(name), section }));
const isWebhook = (v: Record<string, string>) => v[K("mode")] === "webhook";
export default {
  presentation: {
    logoUrl: "/brand/channels/telegram.svg", displayName: "Telegram", initials: "TG", color: "#229ED9",
    setup: {
      mode: "credentials",
      docsUrl: chatAppGuideUrl("telegram"),
      fields: [
        { key: K("token"), section: "credentials" },
        { key: K("useProxy"), section: "connection", control: "switch" as const },
        { key: K("mode"), section: "connection" },
        ...["webhookUrl", "webhookListenHost", "webhookListenPort", "webhookPath", "webhookSecretToken", "webhookMaxConnections"]
          .map(name => ({ key: K(name), section: "connection", visibleWhen: isWebhook })),
        { key: K("allowFrom"), section: "access" },
        { key: K("language"), section: "behavior", control: "select" as const,
          choiceLabels: Object.fromEntries(supportedLocales.map(({ code, nativeLabel }) => [code, nativeLabel])) },
        ...group("behavior", "groupPolicy", "replyToMessage", "reactEmoji", "streaming"),
        { key: K("streamEditInterval"), section: "behavior", visibleWhen: v => v[K("streaming")] !== "false" },
        ...group("behavior", "inlineKeyboards", "richMessages", "coalesceToolHints", "autoTopicTitle"),
        { key: K("autoTopicTitleMaxChars"), section: "behavior", visibleWhen: v => v[K("autoTopicTitle")] === "true" },
        ...group("advanced", "connectionPoolSize", "poolTimeout"),
      ],
    },
  },
} satisfies ChannelUiContribution;
