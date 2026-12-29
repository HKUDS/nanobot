import { SETTINGS_SECTION_KEYS, sectionGroup, type SettingsSectionKey } from "./contracts";
import {
  RUNTIME_CONFIG_FIELDS,
  RUNTIME_CONFIG_GROUPS,
  SANDBOX_LAUNCHER_GROUP,
} from "./system/runtime-config-fields";
import type { SettingsPayload } from "@/lib/types";

const RUNTIME_FIELD_BY_PATH = new Map(RUNTIME_CONFIG_FIELDS.map((field) => [field.path, field]));
const RUNTIME_PAGE_BY_GROUP = new Map(RUNTIME_CONFIG_GROUPS.map((group) => [group.id, group.page]));
const SETTINGS_SECTION_SET = new Set<string>(SETTINGS_SECTION_KEYS);
const SHELL_ADVANCED_PATHS = new Set(
  RUNTIME_CONFIG_FIELDS
    .filter((field) => field.group === SANDBOX_LAUNCHER_GROUP
      || (field.group === "shell" && field.path !== "tools.exec.sandbox"))
    .map((field) => field.path),
);

function isSettingsSectionKey(value: string): value is SettingsSectionKey {
  return SETTINGS_SECTION_SET.has(value);
}

export function activeRestartReasons(settings: SettingsPayload | null): string[] {
  return settings?.requires_restart ? (settings.restart_required_reasons ?? []) : [];
}

function sectionsForReason(
  reason: string,
  settings: SettingsPayload,
  sandboxSupported: boolean,
): SettingsSectionKey[] | null {
  const runtimeField = RUNTIME_FIELD_BY_PATH.get(reason);
  if (runtimeField) {
    if (reason === "tools.exec.enable") {
      return sandboxSupported && settings.advanced?.exec_sandbox_status
        ? ["runtime", "advanced"]
        : ["runtime"];
    }
    const page = RUNTIME_PAGE_BY_GROUP.get(runtimeField.group);
    if (page === "runtime" || runtimeField.group === "observability") return ["runtime"];
    if (page === "advanced" || runtimeField.group === SANDBOX_LAUNCHER_GROUP) return ["advanced"];
    return ["capabilities"];
  }
  if (reason === "tools.webui_allow_local_service_access") return ["advanced"];
  if (
    reason.startsWith("tools.image_generation.")
    || reason.startsWith("tools.web.")
    || reason.startsWith("transcription.")
    || reason === "feature:olostep"
  ) {
    return ["capabilities"];
  }
  if (reason === "feature:langfuse") return ["runtime"];
  if (reason === "agents.defaults.dream.model_override") return ["models"];
  if (reason.startsWith("channel:") || reason.startsWith("feature:")) return ["channels"];
  if (reason === "mcp") return ["apps"];
  return null;
}

export function pendingRestartSections(
  settings: SettingsPayload | null,
  options: { sandboxSupported?: boolean } = {},
): SettingsSectionKey[] {
  if (!settings?.requires_restart) return [];
  const sandboxSupported = Boolean(options.sandboxSupported);
  const reasons = settings.restart_required_reasons ?? [];
  const result = new Set<SettingsSectionKey>();
  let includeFallbackSections = reasons.length === 0;

  for (const reason of reasons) {
    const mapped = sectionsForReason(reason, settings, sandboxSupported);
    if (mapped) {
      for (const section of mapped) result.add(section);
    } else {
      includeFallbackSections = true;
    }
  }

  if (includeFallbackSections) {
    for (const rawSection of settings.restart_required_sections ?? []) {
      if (isSettingsSectionKey(rawSection)) {
        result.add(sectionGroup(rawSection));
      }
    }
  }

  return [...result];
}

export function hasSpecificSectionReason(
  settings: SettingsPayload | null,
  section: "runtime" | "advanced",
  options: { sandboxSupported?: boolean } = {},
): boolean {
  if (!settings?.requires_restart) return false;
  const sandboxSupported = Boolean(options.sandboxSupported);
  return (settings.restart_required_reasons ?? []).some((reason) => {
    const mapped = sectionsForReason(reason, settings, sandboxSupported);
    return mapped ? mapped.includes(section) : false;
  });
}

export function isImageCapabilityPending(settings: SettingsPayload | null): boolean {
  if (!settings?.requires_restart) return false;
  const reasons = settings.restart_required_reasons ?? [];
  if (reasons.some((reason) => reason.startsWith("tools.image_generation."))) return true;
  return reasons.length === 0 && (settings.restart_required_sections ?? []).includes("image");
}

export function isVoiceCapabilityPending(settings: SettingsPayload | null): boolean {
  if (!settings?.requires_restart) return false;
  const reasons = settings.restart_required_reasons ?? [];
  if (reasons.some((reason) => reason.startsWith("transcription."))) return true;
  return reasons.length === 0 && (settings.restart_required_sections ?? []).includes("voice");
}

export function isWebCapabilityPending(settings: SettingsPayload | null): boolean {
  if (!settings?.requires_restart) return false;
  const reasons = settings.restart_required_reasons ?? [];
  if (reasons.some((reason) => reason.startsWith("tools.web.") || reason === "feature:olostep")) return true;
  return reasons.length === 0 && (settings.restart_required_sections ?? []).includes("browser");
}

export function isSandboxAdvancedPending(settings: SettingsPayload | null): boolean {
  return activeRestartReasons(settings).some((reason) => SHELL_ADVANCED_PATHS.has(reason));
}
