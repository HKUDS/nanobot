import type { TFunction } from "i18next";

import type { SettingsSectionKey } from "@/components/settings/contracts";
import {
  RUNTIME_CONFIG_FIELDS,
  RUNTIME_CONFIG_GROUPS,
} from "@/components/settings/system/runtime-config-fields";
import type { SettingsPayload } from "@/lib/types";
import { isManagedDesktopWindow } from "@/lib/runtime";

export interface SettingsSearchDestination {
  section: SettingsSectionKey;
  targetId?: string;
  fallbackTargetId?: string;
  featureDialog?: "image" | "voice" | "browser";
  openAdvanced?: boolean;
}

export interface SettingsSearchItem extends SettingsSearchDestination {
  id: string;
  title: string;
  sectionLabel: string;
  searchText: string;
  titleLower: string;
  pathLower: string;
  pathLeafLower: string;
}

interface BuildSettingsSearchOptions {
  t: TFunction;
  englishT?: TFunction | null;
  settings: SettingsPayload | null;
  runtimeValue?: (path: string) => string | boolean;
  sandboxSupported?: boolean;
}

interface StaticSettingEntry {
  id: string;
  section: SettingsSectionKey;
  labelKey: string;
  helpKeys?: readonly string[];
  sectionLabelKey?: string;
  targetId?: string;
  fallbackTargetId?: string;
  featureDialog?: "image" | "voice" | "browser";
  openAdvanced?: boolean;
  requiresSettings?: boolean;
}

const STATIC_SETTING_ENTRIES: readonly StaticSettingEntry[] = [
  {
    id: "appearance:theme",
    section: "appearance",
    labelKey: "settings.rows.theme",
    helpKeys: ["settings.appearance.system", "settings.values.light", "settings.values.dark"],
  },
  {
    id: "appearance:style",
    section: "appearance",
    labelKey: "settings.appearance.style",
    helpKeys: ["settings.appearance.paper", "settings.appearance.sunset", "settings.appearance.customStyle",
      "settings.appearance.texture", "settings.appearance.wallpaper", "settings.appearance.background",
      "settings.appearance.backgroundBlur", "settings.appearance.backgroundFade"],
  },
  {
    id: "appearance:reading-size",
    section: "appearance",
    labelKey: "settings.rows.readingTextSize",
    helpKeys: ["settings.appearance.reading", "settings.appearance.readingHelp"],
  },
  {
    id: "appearance:code-wrap",
    section: "appearance",
    labelKey: "settings.rows.codeWrap",
    helpKeys: ["settings.help.codeWrap"],
  },
  {
    id: "appearance:streaming-text",
    section: "appearance",
    labelKey: "settings.rows.streamingText",
    helpKeys: [
      "settings.appearance.streamLetterHelp",
      "settings.appearance.streamWordHelp",
      "settings.appearance.streamPhraseHelp",
    ],
  },
  {
    id: "appearance:language",
    section: "appearance",
    labelKey: "settings.rows.language",
    helpKeys: ["sidebar.language.ariaLabel"],
  },
  {
    id: "appearance:brand-logos",
    section: "appearance",
    labelKey: "settings.rows.brandLogos",
    helpKeys: ["settings.legal.thirdPartyBrands"],
  },
  {
    id: "appearance:activity-mode",
    section: "appearance",
    labelKey: "settings.rows.activityMode",
    helpKeys: [
      "settings.appearance.process",
      "settings.appearance.processHelp",
      "settings.appearance.autoHelp",
      "settings.appearance.expandedHelp",
    ],
  },
  {
    id: "appearance:file-edit-display",
    section: "appearance",
    labelKey: "settings.rows.fileEditDisplay",
    helpKeys: [
      "settings.appearance.summaryHelp",
      "settings.appearance.diffHelp",
      "settings.appearance.collapsedHelp",
    ],
  },

  {
    id: "notifications:delivery",
    section: "notifications",
    get labelKey() { return isManagedDesktopWindow() ? "settings.rows.systemNotifications" : "settings.rows.browserNotifications"; },
    get helpKeys() { return [isManagedDesktopWindow() ? "settings.help.systemNotifications" : "settings.help.browserNotifications"]; },
  },
  {
    id: "notifications:reply-preview",
    section: "notifications",
    labelKey: "settings.rows.notificationReplyPreview",
    get helpKeys() { return [isManagedDesktopWindow() ? "settings.help.systemReplyPreview" : "settings.help.notificationReplyPreview"]; },
    fallbackTargetId: "notifications:delivery",
  },
  {
    id: "notifications:sound",
    section: "notifications",
    labelKey: "settings.rows.notificationSound",
    helpKeys: ["settings.help.notificationSound"],
  },

  {
    id: "section:usage",
    section: "usage",
    labelKey: "settings.nav.usage",
    sectionLabelKey: "settings.sidebar.title",
    targetId: "",
  },

  {
    id: "models:presets",
    section: "models",
    labelKey: "settings.models.presets",
    helpKeys: [
      "settings.models.newPresetHelp",
      "settings.models.reasoningEffort",
      "settings.rows.contextWindow",
      "settings.models.temperature",
      "settings.models.maxTokens",
      "settings.models.imageInput",
    ],
    requiresSettings: true,
  },
  {
    id: "models:new-preset",
    section: "models",
    labelKey: "settings.models.newPreset",
    helpKeys: ["settings.models.newPresetHelp"],
    fallbackTargetId: "models:presets",
    requiresSettings: true,
  },
  {
    id: "models:providers",
    section: "models",
    labelKey: "settings.providers.manageProviders",
    helpKeys: ["settings.nav.providers", "settings.byok.apiKey"],
    fallbackTargetId: "models:presets",
    requiresSettings: true,
  },

  {
    id: "capabilities:image",
    section: "capabilities",
    labelKey: "settings.rows.imageGeneration",
    requiresSettings: true,
  },
  {
    id: "image:model",
    section: "capabilities",
    featureDialog: "image",
    labelKey: "settings.rows.imageModel",
    sectionLabelKey: "settings.rows.imageGeneration",
    requiresSettings: true,
  },
  {
    id: "image:aspect-ratio",
    section: "capabilities",
    featureDialog: "image",
    labelKey: "settings.rows.defaultAspectRatio",
    sectionLabelKey: "settings.rows.imageGeneration",
    requiresSettings: true,
  },
  {
    id: "image:size",
    section: "capabilities",
    featureDialog: "image",
    labelKey: "settings.rows.defaultImageSize",
    sectionLabelKey: "settings.rows.imageGeneration",
    requiresSettings: true,
  },
  {
    id: "image:max-images",
    section: "capabilities",
    featureDialog: "image",
    openAdvanced: true,
    labelKey: "settings.rows.maxImagesPerTurn",
    sectionLabelKey: "settings.rows.imageGeneration",
    requiresSettings: true,
  },
  {
    id: "capabilities:voice",
    section: "capabilities",
    labelKey: "settings.rows.transcription",
    helpKeys: ["settings.help.transcription"],
    requiresSettings: true,
  },
  {
    id: "voice:language",
    section: "capabilities",
    featureDialog: "voice",
    labelKey: "settings.rows.transcriptionLanguage",
    helpKeys: ["settings.help.transcriptionLanguage"],
    sectionLabelKey: "settings.rows.transcription",
    requiresSettings: true,
  },
  {
    id: "voice:duration",
    section: "capabilities",
    featureDialog: "voice",
    openAdvanced: true,
    labelKey: "settings.rows.voiceDuration",
    sectionLabelKey: "settings.rows.transcription",
    requiresSettings: true,
  },
  {
    id: "voice:upload",
    section: "capabilities",
    featureDialog: "voice",
    openAdvanced: true,
    labelKey: "settings.rows.voiceUpload",
    sectionLabelKey: "settings.rows.transcription",
    requiresSettings: true,
  },
  {
    id: "web:provider",
    section: "capabilities",
    featureDialog: "browser",
    labelKey: "settings.byok.webSearch.provider",
    helpKeys: ["settings.sections.webSearch", "settings.byok.apiKey", "settings.byok.webSearch.baseUrl"],
    sectionLabelKey: "settings.runtimeConfig.groups.web.title",
    requiresSettings: true,
  },
  {
    id: "web:max-results",
    section: "capabilities",
    featureDialog: "browser",
    openAdvanced: true,
    labelKey: "settings.rows.maxResults",
    sectionLabelKey: "settings.runtimeConfig.groups.web.title",
    requiresSettings: true,
  },
  {
    id: "web:timeout",
    section: "capabilities",
    featureDialog: "browser",
    openAdvanced: true,
    labelKey: "settings.rows.timeout",
    sectionLabelKey: "settings.runtimeConfig.groups.web.title",
    requiresSettings: true,
  },
  {
    id: "web:jina-reader",
    section: "capabilities",
    featureDialog: "browser",
    openAdvanced: true,
    labelKey: "settings.rows.jinaReader",
    helpKeys: ["settings.help.jinaReader"],
    sectionLabelKey: "settings.runtimeConfig.groups.web.title",
    requiresSettings: true,
  },

  {
    id: "advanced:local-service-access",
    section: "advanced",
    labelKey: "settings.rows.localServiceAccess",
    helpKeys: ["settings.help.localServiceAccess"],
    requiresSettings: true,
  },
  {
    id: "advanced:default-access",
    section: "advanced",
    labelKey: "settings.rows.webuiDefaultAccess",
    helpKeys: [
      "settings.help.webuiDefaultAccess",
      "settings.values.defaultPermission",
      "settings.values.fullAccess",
    ],
    requiresSettings: true,
  },
  {
    id: "runtime:config-path",
    section: "runtime",
    labelKey: "settings.rows.configPath",
    requiresSettings: true,
  },
  {
    id: "about:version",
    section: "about",
    labelKey: "settings.about.version",
    helpKeys: ["settings.about.checkForUpdates", "updates.channel.receivePreview"],
    requiresSettings: true,
  },
];

function makeItem(raw: {
  id: string;
  section: SettingsSectionKey;
  title: string;
  sectionLabel: string;
  targetId?: string;
  fallbackTargetId?: string;
  featureDialog?: "image" | "voice" | "browser";
  openAdvanced?: boolean;
  configPath?: string;
  searchableCopy: readonly string[];
}): SettingsSearchItem {
  const configPath = raw.configPath ?? "";
  const pathLower = configPath.toLocaleLowerCase();
  const pathLeafLower = (configPath.split(".").at(-1) ?? "").toLocaleLowerCase();
  return {
    id: raw.id,
    section: raw.section,
    title: raw.title,
    sectionLabel: raw.sectionLabel,
    targetId: raw.targetId,
    fallbackTargetId: raw.fallbackTargetId,
    featureDialog: raw.featureDialog,
    openAdvanced: raw.openAdvanced,
    titleLower: raw.title.toLocaleLowerCase(),
    pathLower,
    pathLeafLower,
    searchText: [
      raw.title,
      raw.sectionLabel,
      configPath,
      configPath.replaceAll(".", " ").replaceAll("_", " "),
      ...raw.searchableCopy,
    ]
      .join(" ")
      .toLocaleLowerCase(),
  };
}

export function buildSettingsSearchItems({
  t,
  englishT,
  settings,
  runtimeValue,
  sandboxSupported = false,
}: BuildSettingsSearchOptions): SettingsSearchItem[] {
  const localizedCopy = (keys: readonly string[]): string[] => {
    const out: string[] = [];
    for (const key of keys) {
      const active = t(key, { defaultValue: "" });
      if (active) out.push(active);
      if (englishT) {
        const en = englishT(key, { defaultValue: "" });
        if (en && en !== active) out.push(en);
      }
    }
    return out;
  };

  const groupsById = new Map(RUNTIME_CONFIG_GROUPS.map((group) => [group.id, group]));
  const items: SettingsSearchItem[] = [];

  for (const entry of STATIC_SETTING_ENTRIES) {
    if (entry.requiresSettings && !settings) continue;
    const sectionKey = entry.sectionLabelKey ?? `settings.nav.${entry.section}`;
    const extraDynamicCopy: string[] = [];
    if (settings && entry.id === "models:providers") {
      for (const provider of settings.providers) {
        extraDynamicCopy.push(provider.name, provider.label);
      }
    } else if (settings && entry.id === "web:provider") {
      for (const provider of settings.web_search.providers) {
        extraDynamicCopy.push(provider.name, provider.label);
      }
    }
    items.push(
      makeItem({
        id: entry.id,
        section: entry.section,
        title: t(entry.labelKey),
        sectionLabel: t(sectionKey),
        targetId: entry.targetId === "" ? undefined : (entry.targetId ?? entry.id),
        fallbackTargetId: entry.fallbackTargetId,
        featureDialog: entry.featureDialog,
        openAdvanced: entry.openAdvanced,
        searchableCopy: [
          ...localizedCopy([entry.labelKey, sectionKey, ...(entry.helpKeys ?? [])]),
          ...extraDynamicCopy,
        ],
      }),
    );
  }

  if (!settings?.runtime_config) return items;

  const readRuntime = (path: string) =>
    runtimeValue ? runtimeValue(path) : settings.runtime_config?.[path];
  const sandboxActive = Boolean(sandboxSupported && settings.advanced.exec_sandbox_status);

  for (const field of RUNTIME_CONFIG_FIELDS) {
    const group = groupsById.get(field.group);
    if (group?.enabledBy && field.group !== "shell" && readRuntime(group.enabledBy) === false) {
      continue;
    }
    if (
      field.path === "tools.exec.sandbox_launcher" &&
      (!sandboxActive || !settings.advanced.exec_sandbox_status?.supported_backend)
    ) {
      continue;
    }

    const fieldKey = field.path.replaceAll(".", "_");
    let title: string;
    let copyKeys: string[];

    if (field.path === "agents.defaults.langfuse_enabled") {
      title = "Langfuse";
      copyKeys = [
        "settings.observability.title",
        "settings.observability.allow",
        "settings.observability.environment",
      ];
    } else if (field.kind === "idle-compaction") {
      title = t("settings.runtimeConfig.idleCompaction.label");
      copyKeys = [
        "settings.runtimeConfig.idleCompaction.label",
        "settings.runtimeConfig.idleCompaction.help",
        `settings.runtimeConfig.groups.${field.group}.title`,
      ];
    } else if (field.path === "tools.exec.sandbox_launcher") {
      title = t("settings.sandbox.path");
      copyKeys = [
        "settings.sandbox.title",
        "settings.sandbox.path",
        "settings.sandbox.pathHelp",
      ];
    } else {
      title = t(`settings.runtimeConfig.fields.${fieldKey}.label`);
      copyKeys = [
        `settings.runtimeConfig.fields.${fieldKey}.label`,
        `settings.runtimeConfig.fields.${fieldKey}.help`,
        `settings.runtimeConfig.groups.${field.group}.title`,
      ];
    }

    const page = group?.page;
    let section: SettingsSectionKey = "advanced";
    let sectionLabelKey = "settings.nav.advanced";
    let featureDialog: SettingsSearchDestination["featureDialog"];
    let openAdvanced = false;
    let targetId = `runtime-${field.path}`;
    let fallbackTargetId = field.when ? `runtime-${field.when.path}` : undefined;

    if (page === "runtime" || field.group === "observability") {
      section = "runtime";
      sectionLabelKey = "settings.nav.runtime";
      if (field.kind === "idle-compaction") {
        fallbackTargetId = "runtime-agents.defaults.session_ttl_minutes-enabled";
      }
    } else if (page === "memory" || page === "browser") {
      section = "capabilities";
      sectionLabelKey = "settings.nav.capabilities";
    } else if (page === "network") {
      section = "capabilities";
      featureDialog = "browser";
      openAdvanced = true;
      sectionLabelKey = "settings.runtimeConfig.groups.web.title";
    } else if (page === "image") {
      section = "capabilities";
      featureDialog = "image";
      openAdvanced = true;
      sectionLabelKey = "settings.rows.imageGeneration";
      fallbackTargetId = "image:max-images";
    } else if (field.group === "shell") {
      if (!sandboxActive && group?.enabledBy && readRuntime(group.enabledBy) === false) {
        section = "runtime";
        sectionLabelKey = "settings.nav.runtime";
        targetId = `runtime-${group.enabledBy}`;
        fallbackTargetId = undefined;
      } else if (sandboxActive && field.path !== "tools.exec.sandbox") {
        openAdvanced = true;
        fallbackTargetId = fallbackTargetId ?? "runtime-tools.exec.sandbox";
      }
    }

    items.push(
      makeItem({
        id: `runtime:${field.path}`,
        section,
        featureDialog,
        openAdvanced: openAdvanced || undefined,
        targetId,
        fallbackTargetId,
        title,
        sectionLabel: t(sectionLabelKey),
        configPath: field.path,
        searchableCopy: [
          ...localizedCopy([...copyKeys, sectionLabelKey]),
          ...(field.options ?? []).filter(Boolean),
        ],
      }),
    );
  }

  return items;
}

function scoreItem(item: SettingsSearchItem, queryLower: string, words: readonly string[]): number {
  if (!words.every((word) => item.searchText.includes(word))) return -1;
  if (item.titleLower === queryLower || item.pathLower === queryLower || item.pathLeafLower === queryLower) return 0;
  if (item.titleLower.startsWith(queryLower) || item.pathLower.startsWith(queryLower) || item.pathLeafLower.startsWith(queryLower)) return 1;
  if (item.titleLower.includes(queryLower) || (item.pathLower && item.pathLower.includes(queryLower))) return 2;
  return 3;
}

export function matchSettingsSearchItems(
  items: readonly SettingsSearchItem[],
  rawQuery: string,
  limit = 8,
): SettingsSearchItem[] {
  const queryLower = rawQuery.trim().toLocaleLowerCase();
  if (!queryLower) return [];

  const words = queryLower.split(/\s+/).filter(Boolean);
  const scored: Array<{ item: SettingsSearchItem; score: number; index: number }> = [];
  items.forEach((item, index) => {
    const score = scoreItem(item, queryLower, words);
    if (score >= 0) scored.push({ item, score, index });
  });
  scored.sort((a, b) => a.score - b.score || a.index - b.index);
  return scored.slice(0, limit).map(({ item }) => item);
}
