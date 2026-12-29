import type { TFunction } from "i18next";
import type { SettingsSectionKey } from "@/components/settings/contracts";
import { LANGFUSE_TRACING_FIELD, RUNTIME_CONFIG_FIELDS, RUNTIME_CONFIG_GROUPS } from "@/components/settings/system/runtime-config-fields";
import type { SettingsPayload } from "@/lib/types";
export interface SettingsSearchDestination {
  section: SettingsSectionKey; targetId?: string; fallbackTargetId?: string;
  featureDialog?: "image" | "voice" | "browser"; openAdvanced?: boolean;
}
export interface SettingsSearchItem extends SettingsSearchDestination {
  id: string; title: string; sectionLabel: string; searchText: string; titleLower: string; pathLower: string; pathLeafLower: string;
}
const DIALOG_LABELS = {
  image: "settings.rows.imageGeneration", voice: "settings.rows.transcription", browser: "settings.runtimeConfig.groups.web.title",
};
const groupsById = new Map(RUNTIME_CONFIG_GROUPS.map(g => [g.id, g]));
type RowOptions = Pick<SettingsSearchDestination, "fallbackTargetId" | "openAdvanced"> & {
  help?: string[]; providers?: readonly { name: string; label: string }[];
};
const appHelp = (...keys: string[]) => ({ help: keys.map(k => `settings.appearance.${k}`) });
export function buildSettingsSearchItems({
  t, englishT, settings, runtimeValue, sandboxSupported = false, profileImportSupported = false,
}: {
  t: TFunction; englishT?: TFunction | null; settings: SettingsPayload | null;
  runtimeValue?: (path: string) => string | boolean; sandboxSupported?: boolean; profileImportSupported?: boolean;
}): SettingsSearchItem[] {
  const items: SettingsSearchItem[] = [];
  function add(
    dest: SettingsSearchDestination, title: string, labelKeys: string[],
    { path = "", help = [], extra = [] }: { path?: string; help?: string[]; extra?: string[] } = {},
  ) {
    const { section, targetId, fallbackTargetId, featureDialog, openAdvanced } = dest;
    const sectionKey = featureDialog ? DIALOG_LABELS[featureDialog] : targetId ? `settings.nav.${section}` : "settings.sidebar.title";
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
      titleLower: title.toLocaleLowerCase(), pathLower: path.toLocaleLowerCase(),
      pathLeafLower: path.slice(path.lastIndexOf(".") + 1).toLocaleLowerCase(),
      searchText: copy.concat(extra).join(" ").toLocaleLowerCase(),
    });
  }
  function row(page: SettingsSectionKey, name: string, label: string, options: RowOptions = {}) {
    const { help, providers, fallbackTargetId, openAdvanced } = options;
    const featureDialog = page === "image" || page === "voice" || page === "browser" ? page : undefined;
    add({
      section: featureDialog ? "capabilities" : page,
      targetId: `${page === "browser" ? "web" : page}:${name}`, featureDialog, fallbackTargetId, openAdvanced,
    }, t(label), [label], { help, extra: providers?.flatMap(p => [p.name, p.label]) });
  }
  const baseRows: Array<[SettingsSectionKey, string, string, RowOptions?]> = [
    ["appearance", "theme", "settings.rows.theme", { help: ["settings.appearance.system", "settings.values.light", "settings.values.dark"] }],
    ["appearance", "style", "settings.appearance.style", appHelp("paper", "sunset", "customStyle", "texture", "wallpaper", "background", "backgroundBlur", "backgroundFade")],
    ["appearance", "reading-size", "settings.rows.readingTextSize", appHelp("reading", "readingHelp")],
    ["appearance", "code-wrap", "settings.rows.codeWrap", { help: ["settings.help.codeWrap"] }],
    ["appearance", "streaming-text", "settings.rows.streamingText", appHelp("streamLetterHelp", "streamWordHelp", "streamPhraseHelp")],
    ["appearance", "language", "settings.rows.language", { help: ["sidebar.language.ariaLabel"] }],
    ["appearance", "activity-mode", "settings.rows.activityMode", appHelp("process", "processHelp", "autoHelp", "expandedHelp")],
    ["appearance", "file-edit-display", "settings.rows.fileEditDisplay", appHelp("summaryHelp", "diffHelp", "collapsedHelp")],
    ["notifications", "browser", "settings.rows.browserNotifications", { help: ["settings.help.browserNotifications"] }],
    ["notifications", "reply-preview", "settings.rows.notificationReplyPreview", { help: ["settings.help.notificationReplyPreview"], fallbackTargetId: "notifications:browser" }],
    ["notifications", "sound", "settings.rows.notificationSound", { help: ["settings.help.notificationSound"] }],
  ];
  for (const r of baseRows) row(...r);
  const navEntries: Array<[SettingsSearchDestination, string, string[], string[]?]> = [
    [{ section: "usage" }, "settings.nav.usage", ["settings.nav.usage"]],
    [{ section: "channels" }, "settings.nav.channels", ["settings.nav.channels"], ["settings.channels.search"]],
    [{ section: "apps" }, "settings.nav.apps", ["settings.nav.apps"], ["settings.apps.featured", "settings.apps.filterCli", "settings.apps.filterPlugins"]],
    [{ section: "apps", targetId: "apps:mcp" }, "settings.nav.mcp", ["settings.nav.mcp", "settings.apps.mcpTools"], ["settings.apps.filterMcp", "settings.mcp.saveCustom", "settings.mcp.configImport"]],
    [{ section: "skills" }, "settings.nav.skills", ["settings.nav.skills"], ["settings.skills.installedTab", "settings.skills.discoverTab", "settings.skills.searchInstalled"]],
    [{ section: "automations" }, "settings.nav.automations", ["settings.nav.automations"], ["sidebar.automations", "settings.automations.labels.schedule"]],
  ];
  for (const [dest, titleKey, labelKeys, help] of navEntries) add(dest, t(titleKey), labelKeys, help ? { help } : undefined);
  if (!settings) return items;
  row("models", "presets", "settings.models.presets", {
    help: ["settings.models.newPresetHelp", "settings.models.reasoningEffort", "settings.rows.contextWindow", "settings.models.temperature", "settings.models.maxTokens", "settings.models.imageInput"],
  });
  row("models", "new-preset", "settings.models.newPreset", { help: ["settings.models.newPresetHelp"], fallbackTargetId: "models:presets" });
  row("models", "providers", "settings.providers.manageProviders", { help: ["settings.nav.providers", "settings.byok.apiKey"], fallbackTargetId: "models:presets", providers: settings.providers });
  const providerLabels = new Map(settings.providers.map(p => [p.name, p.label]));
  const seenPresets = new Set<string>();
  for (const preset of settings.model_presets ?? []) {
    const name = preset.name.trim();
    if (!name || seenPresets.has(name)) continue;
    seenPresets.add(name);
    const prov = preset.resolved_provider || preset.provider;
    add({ section: "models", targetId: `models:preset:${preset.name}`, fallbackTargetId: "models:presets" }, preset.name, ["settings.models.presets"], {
      extra: [preset.model, preset.provider, preset.resolved_provider ?? "", (prov && providerLabels.get(prov)) || ""].filter(Boolean),
    });
  }
  const settingsRows: Array<[SettingsSectionKey, string, string, RowOptions?]> = [
    ["capabilities", "image", DIALOG_LABELS.image], ["image", "model", "settings.rows.imageModel"],
    ["image", "aspect-ratio", "settings.rows.defaultAspectRatio"],
    ["image", "size", "settings.rows.defaultImageSize"],
    ["image", "max-images", "settings.rows.maxImagesPerTurn", { openAdvanced: true }],
    ["capabilities", "voice", DIALOG_LABELS.voice, { help: ["settings.help.transcription"] }],
    ["voice", "model", "settings.rows.transcriptionModel", { help: ["settings.help.transcriptionModel"], providers: settings.transcription?.providers }],
    ["voice", "language", "settings.rows.transcriptionLanguage", { help: ["settings.help.transcriptionLanguage"] }],
    ["voice", "duration", "settings.rows.voiceDuration", { openAdvanced: true }],
    ["voice", "upload", "settings.rows.voiceUpload", { openAdvanced: true }],
    ["browser", "provider", "settings.byok.webSearch.provider", { help: ["settings.sections.webSearch", "settings.byok.apiKey", "settings.byok.webSearch.baseUrl"], providers: settings.web_search.providers }],
    ["browser", "max-results", "settings.rows.maxResults", { openAdvanced: true }],
    ["browser", "timeout", "settings.rows.timeout", { openAdvanced: true }],
    ["browser", "jina-reader", "settings.rows.jinaReader", { openAdvanced: true, help: ["settings.help.jinaReader"] }],
    ["advanced", "local-service-access", "settings.rows.localServiceAccess", { help: ["settings.help.localServiceAccess"] }],
    ["advanced", "default-access", "settings.rows.webuiDefaultAccess", { help: ["settings.help.webuiDefaultAccess", "settings.values.defaultPermission", "settings.values.fullAccess"] }],
    ["runtime", "config-path", "settings.rows.configPath"],
    ...(profileImportSupported ? [["runtime", "profile-import", "profileImport.title", { help: ["profileImport.section", "profileImport.summary", "profileImport.chooseSource"] }] as [SettingsSectionKey, string, string, RowOptions]] : []),
    ["about", "version", "settings.about.version", { help: ["settings.about.checkForUpdates", "updates.channel.receivePreview"] }]
  ];
  for (const r of settingsRows) row(...r);
  if (!settings.runtime_config) return items;
  const readRuntime = (path: string) => runtimeValue ? runtimeValue(path) : settings.runtime_config?.[path];
  const sandbox = sandboxSupported && settings.advanced.exec_sandbox_status;
  for (const { group, path, kind, when, options } of RUNTIME_CONFIG_FIELDS) {
    const { page, enabledBy } = groupsById.get(group) ?? {};
    if (enabledBy && group !== "shell" && readRuntime(enabledBy) === false) continue;
    const launcher = path === "tools.exec.sandbox_launcher";
    if (launcher && (!sandbox || !sandbox.supported_backend)) continue;
    const dest: SettingsSearchDestination = {
      section: "advanced", targetId: `runtime-${path}`, fallbackTargetId: when ? `runtime-${when.path}` : undefined,
    };
    if (page === "runtime" || group === "observability") {
      dest.section = "runtime";
      if (kind === "idle-compaction") dest.fallbackTargetId = `${dest.targetId}-enabled`;
    } else if (page === "memory" || page === "browser") dest.section = "capabilities";
    else if (page === "network" || page === "image") {
      dest.section = "capabilities"; dest.featureDialog = page === "image" ? "image" : "browser"; dest.openAdvanced = true;
      if (page === "image") dest.fallbackTargetId = "image:max-images";
    } else if (group === "shell") {
      if (!sandbox && enabledBy && readRuntime(enabledBy) === false) {
        dest.section = "runtime"; dest.targetId = `runtime-${enabledBy}`; dest.fallbackTargetId = undefined;
      } else if (sandbox && path !== "tools.exec.sandbox") {
        dest.openAdvanced = true; dest.fallbackTargetId ??= "runtime-tools.exec.sandbox";
      }
    }
    const field = { path, extra: options?.filter(Boolean) };
    if (path === LANGFUSE_TRACING_FIELD.path) {
      add(dest, "Langfuse", ["settings.observability.title", "settings.observability.allow", "settings.observability.environment"], field);
    } else if (launcher) {
      add(dest, t("settings.sandbox.path"), ["settings.sandbox.title", "settings.sandbox.path", "settings.sandbox.pathHelp"], field);
    } else {
      const key = kind === "idle-compaction" ? "settings.runtimeConfig.idleCompaction" : `settings.runtimeConfig.fields.${path.replaceAll(".", "_")}`;
      add(dest, t(`${key}.label`), [`${key}.label`, `${key}.help`, `settings.runtimeConfig.groups.${group}.title`], field);
    }
  }
  return items;
}
export function matchSettingsSearchItems(items: readonly SettingsSearchItem[], rawQuery: string): SettingsSearchItem[] {
  const query = rawQuery.trim().toLocaleLowerCase();
  if (!query) return [];
  const words = query.split(/\s+/);
  const buckets: SettingsSearchItem[][] = [[], [], [], []];
  for (const item of items) {
    if (!words.every(w => item.searchText.includes(w))) continue;
    const { titleLower: title, pathLower: path, pathLeafLower: leaf } = item;
    const rank = title === query || path === query || leaf === query ? 0
      : title.startsWith(query) || path.startsWith(query) || leaf.startsWith(query) ? 1
      : title.includes(query) || path.includes(query) ? 2 : 3;
    buckets[rank].push(item);
  }
  return buckets.flat().slice(0, 8);
}
