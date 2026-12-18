declare module "virtual:nanobot-channel-locale-manifest" {
  import type { ChannelMessages } from "@/channel-plugins/i18n";
  export const channels: readonly string[];
  export const localeLoaders: Readonly<Record<string, () => Promise<{ default: Record<string, ChannelMessages> }>>>;
}

declare module "virtual:nanobot-command-palette-manifest" {
  export const paletteLocaleLoaders: Readonly<Record<string, () => Promise<{ default: Record<string, string> }>>>;
}
