import type { ComponentSource } from "./inventory";

export type GalleryDomainKey =
  | "agent"
  | "conversation"
  | "contentMedia"
  | "foundations"
  | "shellHosts"
  | "settings"
  | "channels";

export type GallerySubcategoryKey =
  | "reasoningTools"
  | "diffsTrajectory"
  | "subagentsContext"
  | "composerPrompts"
  | "threadMessages"
  | "markdownCode"
  | "filesMedia"
  | "inputsControls"
  | "overlaysFeedback"
  | "layoutMotion"
  | "workspaceSessions"
  | "startupAuth"
  | "remotePairing"
  | "icons"
  | "modelsProviders"
  | "tokenUsage"
  | "appearanceOverview"
  | "appsAutomations"
  | "runtimeCapabilities"
  | "channelFramework"
  | "settingsShared"
  | "channelLinear"
  | "channelFeishu"
  | "channelWeixin"
  | "channelQq"
  | "channelWhatsapp"
  | "channelConnectors";

interface ComponentTaxonomy {
  domain: GalleryDomainKey;
  subcategory: GallerySubcategoryKey;
}

export const DOMAIN_ORDER: readonly GalleryDomainKey[] = [
  "agent",
  "conversation",
  "contentMedia",
  "foundations",
  "shellHosts",
  "settings",
  "channels",
];

export const DOMAIN_SUBCATEGORIES: Record<GalleryDomainKey, readonly GallerySubcategoryKey[]> = {
  agent: ["reasoningTools", "diffsTrajectory", "subagentsContext"],
  conversation: ["composerPrompts", "threadMessages"],
  contentMedia: ["markdownCode", "filesMedia"],
  foundations: ["inputsControls", "overlaysFeedback", "layoutMotion"],
  shellHosts: ["workspaceSessions", "startupAuth", "remotePairing", "icons"],
  settings: [
    "modelsProviders",
    "tokenUsage",
    "appearanceOverview",
    "appsAutomations",
    "runtimeCapabilities",
    "channelFramework",
    "settingsShared",
  ],
  channels: [
    "channelLinear",
    "channelFeishu",
    "channelWeixin",
    "channelQq",
    "channelWhatsapp",
    "channelConnectors",
  ],
};

// English keywords included in search matching regardless of active UI locale.
export const TAXONOMY_SEARCH_KEYWORDS: Record<GalleryDomainKey | GallerySubcategoryKey, string> = {
  agent: "agent activity execution tool run",
  conversation: "chat conversation thread composer message",
  contentMedia: "content markdown code media file image preview",
  foundations: "foundations ui primitive control",
  shellHosts: "shell host remote pairing workbench session startup icons",
  settings: "settings config system",
  channels: "channels chat platform connector plugin",
  reasoningTools: "reasoning thinking tool run web search mcp activity",
  diffsTrajectory: "diff file edit trajectory timeline graph",
  subagentsContext: "subagent goal context inspector compaction",
  composerPrompts: "composer prompt input slash command mention preset workspace",
  threadMessages: "thread message bubble viewport history recovery notice",
  markdownCode: "markdown code block highlight syntax mermaid diagram math",
  filesMedia: "file preview attachment image gallery lightbox link",
  inputsControls: "button input textarea search select combobox switch toggle segmented",
  overlaysFeedback: "dialog alert modal sheet popover dropdown menu tooltip toast loading",
  layoutMotion: "sidebar panel disclosure expandable scrollbar image viewport motion sheen",
  workspaceSessions: "workspace pane workbench topbar session dialogue rename sidebar language",
  startupAuth: "startup skeleton auth login update star prompt",
  remotePairing: "remote host ssh pairing qr gateway connection",
  icons: "icon svg mark",
  modelsProviders: "model provider api key endpoint reasoning effort",
  tokenUsage: "token usage analytics chart heatmap stats",
  appearanceOverview: "appearance theme background reading overview about notification",
  appsAutomations: "apps skills marketplace mcp plugin automation calendar schedule",
  runtimeCapabilities: "runtime sandbox shell compaction profile image generation security web transcription",
  channelFramework: "channel setup credential qr instances validation",
  settingsShared: "settings sidebar layout toolbar proxy timezone skeleton",
  channelLinear: "linear issue workspace",
  channelFeishu: "feishu lark assistant",
  channelWeixin: "weixin wechat",
  channelQq: "qq bot",
  channelWhatsapp: "whatsapp",
  channelConnectors: "telegram discord slack matrix mattermost msteams signal simplex email dingtalk wecom napcat websocket",
};

const INPUT_CONTROLS = new Set([
  "button",
  "toggle-button",
  "input",
  "textarea",
  "search",
  "select",
  "combobox",
  "segmented-control",
  "codex-speed-control",
  "control-chevron",
]);

const OVERLAY_FEEDBACK = new Set([
  "dialog",
  "alert-dialog",
  "sheet",
  "popover",
  "dropdown-menu",
  "tooltip",
  "tooltip-primitives",
  "hover-hint",
  "truncated-text-tooltip",
  "toast",
  "loading-ring",
]);

const DEDICATED_CHANNELS: Record<string, GallerySubcategoryKey> = {
  linear: "channelLinear",
  feishu: "channelFeishu",
  weixin: "channelWeixin",
  qq: "channelQq",
  whatsapp: "channelWhatsapp",
};

export function classifyComponent(item: Pick<ComponentSource, "path" | "name">): ComponentTaxonomy {
  const { path, name } = item;

  if (path.startsWith("webui/src/components/ui/")) {
    if (INPUT_CONTROLS.has(name)) return { domain: "foundations", subcategory: "inputsControls" };
    if (OVERLAY_FEEDBACK.has(name)) return { domain: "foundations", subcategory: "overlaysFeedback" };
    return { domain: "foundations", subcategory: "layoutMotion" };
  }

  if (path.startsWith("nanobot/channels/")) {
    const channel = path.split("/")[2] ?? "";
    const dedicated = DEDICATED_CHANNELS[channel];
    return { domain: "channels", subcategory: dedicated ?? "channelConnectors" };
  }

  if (path.startsWith("webui/src/components/thread/activity/")) {
    if (/Diff|FileEdit|Trajectory/.test(name)) {
      return { domain: "agent", subcategory: "diffsTrajectory" };
    }
    return { domain: "agent", subcategory: "reasoningTools" };
  }

  if (path.startsWith("webui/src/components/thread/")) {
    if (/^(Subagent|Goal|Context|AgentActivity)/.test(name)) {
      return { domain: "agent", subcategory: "subagentsContext" };
    }
    if (/^(ThreadComposer|Composer|ModelPreset|ModelOptions|WorkspaceControls|Prompt)/.test(name)) {
      return { domain: "conversation", subcategory: "composerPrompts" };
    }
    return { domain: "conversation", subcategory: "threadMessages" };
  }

  if (path.startsWith("webui/src/components/settings/") || /^AutomationDelet/.test(name)) {
    if (path.includes("/settings/models/") || ["ModelControls", "ApiKeyField", "ProviderIcon"].includes(name)) {
      return { domain: "settings", subcategory: "modelsProviders" };
    }
    if (/^(TokenUsage|usage-chart)/.test(name)) {
      return { domain: "settings", subcategory: "tokenUsage" };
    }
    if (path.includes("/settings/overview/") || path.includes("/settings/notifications/")) {
      return { domain: "settings", subcategory: "appearanceOverview" };
    }
    if (path.includes("/settings/channels/") || name === "ChannelsSettings") {
      return { domain: "settings", subcategory: "channelFramework" };
    }
    if (/^(Skills|Apps|apps-dialog|Mcp|AgentPlugin|Automation|CatalogLogo)/.test(name)) {
      return { domain: "settings", subcategory: "appsAutomations" };
    }
    if (path.includes("/settings/capabilities/") || /^(Runtime|Sandbox|ShellRuntime|IdleCompaction|ProfileImport)/.test(name)) {
      return { domain: "settings", subcategory: "runtimeCapabilities" };
    }
    return { domain: "settings", subcategory: "settingsShared" };
  }

  if (path.startsWith("webui/src/icons/") || path.startsWith("webui/src/components/icons/")) {
    return { domain: "shellHosts", subcategory: "icons" };
  }

  if (
    path.startsWith("webui/src/components/remote/") ||
    path.startsWith("webui/src/components/pairing/") ||
    name === "ConnectionBadge" ||
    name === "GatewayOfflineBanner"
  ) {
    return { domain: "shellHosts", subcategory: "remotePairing" };
  }

  if (
    path.startsWith("webui/src/components/markdown-diagrams/") ||
    /^(Markdown|Code|HighlightedCode|ViewportCodeRows|DisplayMath|StreamingBlurText|InlineToken|SlashCommand|SkillReference|CliAppMention)/.test(name)
  ) {
    return { domain: "contentMedia", subcategory: "markdownCode" };
  }

  if (/^(PreviewPane|File|Attachment|Image|InlineImage|ZoomableImage|LinkPreview|link-preview|WebLink)/.test(name)) {
    return { domain: "contentMedia", subcategory: "filesMedia" };
  }

  if (name === "MessageBubble" || name === "UserMessageText" || name === "ResponseSourceBadge") {
    return { domain: "conversation", subcategory: "threadMessages" };
  }

  if (/^(Startup|AuthForm|Update|StarPrompt)/.test(name)) {
    return { domain: "shellHosts", subcategory: "startupAuth" };
  }

  return { domain: "shellHosts", subcategory: "workspaceSessions" };
}

export function domainFilterKey(domain: GalleryDomainKey): string {
  return `domain:${domain}`;
}

export function subcategoryFilterKey(subcategory: GallerySubcategoryKey): string {
  return `sub:${subcategory}`;
}

const LEGACY_GROUP_MAP: Record<string, string> = {
  Foundations: "domain:foundations",
  Conversation: "domain:conversation",
  Settings: "domain:settings",
  "Settings / shared": "sub:settingsShared",
  Hosts: "domain:shellHosts",
  Workbench: "sub:workspaceSessions",
  Icons: "sub:icons",
  "Shared views & shell": "domain:shellHosts",
  __channels__: "domain:channels",
};

export function normalizeFilterKey(filter: string): string {
  if (filter === "All") return "All";
  if (filter.startsWith("domain:") || filter.startsWith("sub:")) return filter;
  if (filter in LEGACY_GROUP_MAP) return LEGACY_GROUP_MAP[filter];
  if (filter.startsWith("Channels / ")) {
    const channel = filter.slice("Channels / ".length);
    const dedicated = DEDICATED_CHANNELS[channel];
    return dedicated ? `sub:${dedicated}` : "domain:channels";
  }
  return "All";
}

export function matchesTaxonomyFilter(item: Pick<ComponentSource, "path" | "name">, rawFilter: string): boolean {
  const filter = normalizeFilterKey(rawFilter);
  if (filter === "All") return true;
  const { domain, subcategory } = classifyComponent(item);
  if (filter.startsWith("domain:")) return domain === filter.slice("domain:".length);
  if (filter.startsWith("sub:")) return subcategory === filter.slice("sub:".length);
  return true;
}

export function formatModuleLeafName(item: Pick<ComponentSource, "path" | "name">): string {
  const channelMatch = /^nanobot\/channels\/([^/]+)\/webui\/index\.tsx?$/.exec(item.path);
  if (channelMatch) {
    const channel = channelMatch[1];
    return channel in DEDICATED_CHANNELS ? `${channel} / index` : channel;
  }
  if (item.name === "index" || item.name === "context") {
    const parts = item.path.split("/");
    const parent = parts[parts.length - 2];
    if (parent) return `${parent} / ${item.name}`;
  }
  return item.name;
}

export function cleanHumanTitle(rawTitle: string): string {
  const sep = " · ";
  const index = rawTitle.indexOf(sep);
  if (index === -1) return rawTitle;
  const prefix = rawTitle.slice(0, index).trim();
  const suffix = rawTitle.slice(index + sep.length).trim();
  if (suffix && /^[A-Z][A-Za-z0-9]+$/.test(prefix)) return suffix;
  return rawTitle;
}
