import type { TFunction } from "i18next";

import type { SettingsSectionKey } from "@/components/settings/contracts";
import {
  LANGFUSE_TRACING_FIELD,
  RUNTIME_CONFIG_FIELDS,
  RUNTIME_CONFIG_GROUPS,
} from "@/components/settings/system/runtime-config-fields";
import type { SettingsPayload } from "@/lib/types";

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
  profileImportSupported?: boolean;
  devicesSupported?: boolean;
}

const DIALOG_LABELS = {
  image: "settings.rows.imageGeneration",
  voice: "settings.rows.transcription",
  browser: "settings.runtimeConfig.groups.web.title",
};
const groupsById = new Map(RUNTIME_CONFIG_GROUPS.map(group => [group.id, group]));

type RowOptions = Pick<SettingsSearchDestination, "fallbackTargetId" | "openAdvanced"> & {
  help?: string[];
  providers?: readonly { name: string; label: string }[];
};

export function buildSettingsSearchItems({
  t,
  englishT,
  settings,
  runtimeValue,
  sandboxSupported = false,
  profileImportSupported = false,
  devicesSupported = false,
}: BuildSettingsSearchOptions): SettingsSearchItem[] {
  const items: SettingsSearchItem[] = [];

  function add(
    destination: SettingsSearchDestination,
    title: string,
    labelKeys: string[],
    { path = "", help = [], extra = [] }: { path?: string; help?: string[]; extra?: string[] } = {},
  ) {
    const { section, targetId, fallbackTargetId, featureDialog, openAdvanced } = destination;
    const sectionKey = featureDialog ? DIALOG_LABELS[featureDialog]
      : targetId ? `settings.nav.${section}` : "settings.sidebar.title";
    const sectionLabel = t(sectionKey);
    const copy = [title, sectionLabel, path, path.replaceAll(".", " ").replaceAll("_", " ")];
    for (const key of [...labelKeys, sectionKey, ...help]) {
      const active = t(key, { defaultValue: "" });
      if (active) copy.push(active);
      const en = englishT?.(key, { defaultValue: "" });
      if (en && en !== active) copy.push(en);
    }
    items.push({
      id: path ? `runtime:${path}` : targetId ?? `section:${section}`,
      section, title, sectionLabel, targetId, fallbackTargetId, featureDialog, openAdvanced,
      titleLower: title.toLocaleLowerCase(),
      pathLower: path.toLocaleLowerCase(),
      pathLeafLower: path.slice(path.lastIndexOf(".") + 1).toLocaleLowerCase(),
      searchText: copy.concat(extra).join(" ").toLocaleLowerCase(),
    });
  }

  function row(page: SettingsSectionKey, name: string, label: string, options: RowOptions = {}) {
    const { help, providers, fallbackTargetId, openAdvanced } = options;
    const featureDialog = page === "image" || page === "voice" || page === "browser" ? page : undefined;
    const section = featureDialog ? "capabilities" : page;
    const targetId = `${page === "browser" ? "web" : page}:${name}`;
    const extra = providers?.flatMap(provider => [provider.name, provider.label]);
    add({ section, targetId, featureDialog, fallbackTargetId, openAdvanced }, t(label), [label], { help, extra });
  }

  const appearance = (...keys: string[]) => ({ help: keys.map(key => `settings.appearance.${key}`) });
  row("appearance", "theme", "settings.rows.theme", {
    help: ["settings.appearance.system", "settings.values.light", "settings.values.dark"],
  });
  row("appearance", "style", "settings.appearance.style", appearance(
    "paper", "sunset", "customStyle", "texture", "wallpaper", "background", "backgroundBlur", "backgroundFade",
  ));
  row("appearance", "reading-size", "settings.rows.readingTextSize", appearance("reading", "readingHelp"));
  row("appearance", "code-wrap", "settings.rows.codeWrap", { help: ["settings.help.codeWrap"] });
  row("appearance", "streaming-text", "settings.rows.streamingText", appearance("streamLetterHelp", "streamWordHelp", "streamPhraseHelp"));
  row("appearance", "language", "settings.rows.language", { help: ["sidebar.language.ariaLabel"] });
  row("appearance", "brand-logos", "settings.rows.brandLogos", { help: ["settings.legal.thirdPartyBrands"] });
  row("appearance", "activity-mode", "settings.rows.activityMode", appearance("process", "processHelp", "autoHelp", "expandedHelp"));
  row("appearance", "file-edit-display", "settings.rows.fileEditDisplay", appearance("summaryHelp", "diffHelp", "collapsedHelp"));

  row("notifications", "browser", "settings.rows.browserNotifications", { help: ["settings.help.browserNotifications"] });
  row("notifications", "reply-preview", "settings.rows.notificationReplyPreview", {
    help: ["settings.help.notificationReplyPreview"], fallbackTargetId: "notifications:browser",
  });
  row("notifications", "sound", "settings.rows.notificationSound", { help: ["settings.help.notificationSound"] });
  if (devicesSupported) {
    add({ section: "devices" }, t("settings.nav.devices"), [
      "settings.nav.devices", "mobileDevices.section", "mobileDevices.connect", "mobileDevices.add",
      "mobileDevices.scan", "mobileDevices.qrAlt", "mobileDevices.copyCode",
    ]);
  }
  add({ section: "usage" }, t("settings.nav.usage"), ["settings.nav.usage"]);
  add({ section: "channels" }, t("settings.nav.channels"), ["settings.nav.channels"], {
    help: ["settings.channels.search"],
  });
  add({ section: "apps" }, t("settings.nav.apps"), ["settings.nav.apps"], {
    help: ["settings.apps.featured", "settings.apps.filterCli", "settings.apps.filterPlugins"],
  });
  add({ section: "apps", targetId: "apps:mcp" }, t("settings.nav.mcp"), [
    "settings.nav.mcp", "settings.apps.mcpTools",
  ], {
    help: ["settings.apps.filterMcp", "settings.mcp.saveCustom", "settings.mcp.configImport"],
  });
  add({ section: "skills" }, t("settings.nav.skills"), ["settings.nav.skills"], {
    help: ["settings.skills.installedTab", "settings.skills.discoverTab", "settings.skills.searchInstalled"],
  });
  add({ section: "automations" }, t("settings.nav.automations"), ["settings.nav.automations"], {
    help: ["sidebar.automations", "settings.automations.labels.schedule"],
  });
  if (!settings) return items;

  row("models", "presets", "settings.models.presets", {
    help: [
      "settings.models.newPresetHelp", "settings.models.reasoningEffort", "settings.rows.contextWindow",
      "settings.models.temperature", "settings.models.maxTokens", "settings.models.imageInput",
    ],
  });
  row("models", "new-preset", "settings.models.newPreset", {
    help: ["settings.models.newPresetHelp"], fallbackTargetId: "models:presets",
  });
  row("models", "providers", "settings.providers.manageProviders", {
    help: ["settings.nav.providers", "settings.byok.apiKey"], fallbackTargetId: "models:presets",
    providers: settings.providers,
  });
  const providerLabels = new Map(settings.providers.map(provider => [provider.name, provider.label]));
  const seenPresets = new Set<string>();
  for (const preset of settings.model_presets ?? []) {
    const name = preset.name.trim();
    if (!name || seenPresets.has(name)) continue;
    seenPresets.add(name);
    const providerName = preset.resolved_provider || preset.provider;
    const providerLabel = providerName ? providerLabels.get(providerName) : undefined;
    add(
      { section: "models", targetId: `models:preset:${preset.name}`, fallbackTargetId: "models:presets" },
      preset.name,
      ["settings.models.presets"],
      { extra: [preset.model, preset.provider, preset.resolved_provider ?? "", providerLabel ?? ""].filter(Boolean) },
    );
  }

  row("capabilities", "image", DIALOG_LABELS.image);
  row("image", "model", "settings.rows.imageModel");
  row("image", "aspect-ratio", "settings.rows.defaultAspectRatio");
  row("image", "size", "settings.rows.defaultImageSize");
  row("image", "max-images", "settings.rows.maxImagesPerTurn", { openAdvanced: true });

  row("capabilities", "voice", DIALOG_LABELS.voice, { help: ["settings.help.transcription"] });
  row("voice", "model", "settings.rows.transcriptionModel", {
    help: ["settings.help.transcriptionModel"],
    providers: settings.transcription?.providers,
  });
  row("voice", "language", "settings.rows.transcriptionLanguage", { help: ["settings.help.transcriptionLanguage"] });
  row("voice", "duration", "settings.rows.voiceDuration", { openAdvanced: true });
  row("voice", "upload", "settings.rows.voiceUpload", { openAdvanced: true });

  row("browser", "provider", "settings.byok.webSearch.provider", {
    help: ["settings.sections.webSearch", "settings.byok.apiKey", "settings.byok.webSearch.baseUrl"],
    providers: settings.web_search.providers,
  });
  row("browser", "max-results", "settings.rows.maxResults", { openAdvanced: true });
  row("browser", "timeout", "settings.rows.timeout", { openAdvanced: true });
  row("browser", "jina-reader", "settings.rows.jinaReader", { openAdvanced: true, help: ["settings.help.jinaReader"] });

  row("advanced", "local-service-access", "settings.rows.localServiceAccess", { help: ["settings.help.localServiceAccess"] });
  row("advanced", "default-access", "settings.rows.webuiDefaultAccess", {
    help: ["settings.help.webuiDefaultAccess", "settings.values.defaultPermission", "settings.values.fullAccess"],
  });
  row("runtime", "config-path", "settings.rows.configPath");
  if (profileImportSupported) {
    row("runtime", "profile-import", "profileImport.title", {
      help: ["profileImport.section", "profileImport.summary", "profileImport.chooseSource"],
    });
  }
  row("about", "version", "settings.about.version", {
    help: ["settings.about.checkForUpdates", "updates.channel.receivePreview"],
  });

  if (!settings.runtime_config) return items;
  const readRuntime = (path: string) => runtimeValue ? runtimeValue(path) : settings.runtime_config?.[path];
  const sandbox = sandboxSupported && settings.advanced.exec_sandbox_status;

  for (const { group, path, kind, when, options } of RUNTIME_CONFIG_FIELDS) {
    const { page, enabledBy } = groupsById.get(group) ?? {};
    if (enabledBy && group !== "shell" && readRuntime(enabledBy) === false) continue;
    const launcher = path === "tools.exec.sandbox_launcher";
    if (launcher && (!sandbox || !sandbox.supported_backend)) continue;

    const destination: SettingsSearchDestination = {
      section: "advanced",
      targetId: `runtime-${path}`,
      fallbackTargetId: when ? `runtime-${when.path}` : undefined,
    };
    if (page === "runtime" || group === "observability") {
      destination.section = "runtime";
      if (kind === "idle-compaction") destination.fallbackTargetId = `${destination.targetId}-enabled`;
    } else if (page === "memory" || page === "browser") {
      destination.section = "capabilities";
    } else if (page === "network" || page === "image") {
      destination.section = "capabilities";
      destination.featureDialog = page === "image" ? "image" : "browser";
      destination.openAdvanced = true;
      if (page === "image") destination.fallbackTargetId = "image:max-images";
    } else if (group === "shell") {
      if (!sandbox && enabledBy && readRuntime(enabledBy) === false) {
        destination.section = "runtime";
        destination.targetId = `runtime-${enabledBy}`;
        destination.fallbackTargetId = undefined;
      } else if (sandbox && path !== "tools.exec.sandbox") {
        destination.openAdvanced = true;
        destination.fallbackTargetId ??= "runtime-tools.exec.sandbox";
      }
    }

    const field = { path, extra: options?.filter(Boolean) };
    if (path === LANGFUSE_TRACING_FIELD.path) {
      add(destination, "Langfuse", [
        "settings.observability.title", "settings.observability.allow", "settings.observability.environment",
      ], field);
    } else if (launcher) {
      add(destination, t("settings.sandbox.path"), [
        "settings.sandbox.title", "settings.sandbox.path", "settings.sandbox.pathHelp",
      ], field);
    } else {
      const key = kind === "idle-compaction" ? "settings.runtimeConfig.idleCompaction"
        : `settings.runtimeConfig.fields.${path.replaceAll(".", "_")}`;
      add(destination, t(`${key}.label`), [
        `${key}.label`, `${key}.help`, `settings.runtimeConfig.groups.${group}.title`,
      ], field);
    }
  }
  return items;
}

export function matchSettingsSearchItems(
  items: readonly SettingsSearchItem[],
  rawQuery: string,
): SettingsSearchItem[] {
  const query = rawQuery.trim().toLocaleLowerCase();
  if (!query) return [];

  const words = query.split(/\s+/);
  const exact: SettingsSearchItem[] = [];
  const prefixes: SettingsSearchItem[] = [];
  const partial: SettingsSearchItem[] = [];
  const other: SettingsSearchItem[] = [];
  for (const item of items) {
    if (!words.every(word => item.searchText.includes(word))) continue;
    const { titleLower: title, pathLower: path, pathLeafLower: leaf } = item;
    if (title === query || path === query || leaf === query) exact.push(item);
    else if (title.startsWith(query) || path.startsWith(query) || leaf.startsWith(query)) prefixes.push(item);
    else if (title.includes(query) || path.includes(query)) partial.push(item);
    else other.push(item);
  }
  return exact.concat(prefixes, partial, other).slice(0, 8);
}
