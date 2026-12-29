import type { ComponentType } from "react";
export type ChannelPresentation = {
  displayName: string; initials: string; color: string;
  icon?: ComponentType<{ className?: string; strokeWidth?: string | number }>;
  logoUrl?: `/brand/${string}`; setup?: ChannelCatalogSetupPresentation;
};
export type ChannelSetupPresentation = {
  mode?: "webui" | "credentials" | "connect"; privacyNotice?: string; primaryActionLabel?: string;
  command?: string; docsUrl?: string; docsLabel?: string; officialUrl?: string; officialLabel?: string;
  presetLabel?: string; sectionLabels?: Record<string, string>; fields?: ChannelConfigField[];
  manualFields?: ChannelConfigField[]; requirements?: ChannelSetupRequirement[]; actions?: ChannelSetupAction[];
  presets?: ChannelProviderPreset[];
};
type ChannelCatalogSetupPresentation = Pick<ChannelSetupPresentation, "mode" | "command" | "docsUrl"> & {
  fields?: ChannelFieldPresentation[]; manualFields?: ChannelFieldPresentation[];
  actions?: ChannelSetupActionDefinition[]; presets?: ChannelProviderPresetDefinition[];
};
export type ChannelFieldPresentation = {
  key: string; section?: string; control?: "switch" | "select"; choiceLabels?: Record<string, string>;
  primaryWhen?: (values: Record<string, string>) => boolean;
  visibleWhen?: (values: Record<string, string>) => boolean;
};
export type ChannelFieldSection = "account" | "credentials" | "connection" | "access" | "behavior" | "security" | "advanced";
export type ChannelSetupRequirement = { alternatives: string[][] };
type ChannelSetupAction = { id: string; label: string; copyText?: string };
type ChannelSetupActionDefinition = Omit<ChannelSetupAction, "label">;
export type ChannelProviderPreset = { id: string; label: string; values: Record<string, string> };
export type ChannelProviderPresetDefinition = Omit<ChannelProviderPreset, "label">;
type ChannelConfigOption = { value: string; label: string };
export type ChannelConfigField = ChannelFieldPresentation & {
  label: string; placeholder?: string; description?: string; secret?: boolean; optional?: boolean;
  inputType?: "text" | "number" | "url" | "email" | "tel";
  kind?: "string" | "secret" | "int" | "float" | "bool" | "list" | "enum" | "json" | string; defaultValue?: string;
  options?: ChannelConfigOption[];
};
export function channelFieldInputType(field: string, kind: string): ChannelConfigField["inputType"] {
  if (kind === "int" || kind === "float") return "number";
  if (kind !== "string") return undefined;
  const name = field.toLowerCase();
  if (name === "url" || name.endsWith("url")) return "url";
  if ((name.includes("email") && !name.includes("mailbox")) || name.endsWith("address")) return "email";
  if (name.includes("phone")) return "tel";
  return undefined;
}
const CHAT_APPS_DOCS_URL = "https://nanobot.wiki/docs/latest/getting-started/chat-apps";
export const chatAppGuideUrl = (sectionId: string): string => `${CHAT_APPS_DOCS_URL}#${sectionId}`;
export function docsUrlWithBase(url: string | undefined, chatAppsDocsUrl?: string): string | undefined {
  if (!url || !chatAppsDocsUrl || !url.startsWith(CHAT_APPS_DOCS_URL)) return url;
  const anchor = url.includes("#") ? `#${url.split("#").pop()}` : "";
  return `${chatAppsDocsUrl.replace(/\/$/, "")}${anchor}`;
}
