import type { TFunction } from "i18next";
import { channelTranslator } from "@/channel-plugins/i18n";

type ChannelMetadata = {
  owner: string;
  displayName: string;
};

/**
 * Lightweight channel display metadata kept separate from eager channel plugin
 * contributions so shell views (App, SessionSearchDialog) do not pull setup
 * forms, QR flows, and manifests into the initial entry chunk.
 * Parity with `registry.ts` is enforced by `channel-ui-registry.test.ts`.
 */
export const CHANNEL_METADATA: Readonly<Record<string, ChannelMetadata>> = {
  dingtalk: { owner: "dingtalk", displayName: "DingTalk" },
  discord: { owner: "discord", displayName: "Discord" },
  email: { owner: "email", displayName: "Email" },
  feishu: { owner: "feishu", displayName: "Feishu" },
  lark: { owner: "feishu", displayName: "Lark" },
  linear: { owner: "linear", displayName: "Linear" },
  matrix: { owner: "matrix", displayName: "Matrix" },
  mattermost: { owner: "mattermost", displayName: "Mattermost" },
  msteams: { owner: "msteams", displayName: "Microsoft Teams" },
  napcat: { owner: "napcat", displayName: "NapCat" },
  qq: { owner: "qq", displayName: "QQ" },
  signal: { owner: "signal", displayName: "Signal" },
  slack: { owner: "slack", displayName: "Slack" },
  telegram: { owner: "telegram", displayName: "Telegram" },
  websocket: { owner: "websocket", displayName: "nanobot WebUI" },
  wecom: { owner: "wecom", displayName: "WeCom" },
  weixin: { owner: "weixin", displayName: "WeChat" },
  wechat: { owner: "weixin", displayName: "WeChat" },
  whatsapp: { owner: "whatsapp", displayName: "WhatsApp" },
  whatsapp_agent: { owner: "whatsapp_agent", displayName: "WhatsApp Agent Platform" },
};

export function channelMetadataOwner(channel: string): string {
  return CHANNEL_METADATA[channel]?.owner ?? channel;
}

export function channelPlatformLabel(t: TFunction, platform: string): string {
  const entry = CHANNEL_METADATA[platform];
  const owner = entry?.owner ?? platform;
  const fallback = entry?.displayName ?? platform;
  const ownerDisplayName = CHANNEL_METADATA[owner]?.displayName;
  // Aliases with their own branding (e.g. Lark) must not take their owner's name.
  if (owner !== platform && fallback !== ownerDisplayName) return fallback;
  return channelTranslator(t, owner)("displayName", fallback);
}
