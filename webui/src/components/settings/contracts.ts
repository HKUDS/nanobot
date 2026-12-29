import type { SettingsModel } from "@/application/settings/settings-model";

export { SETTINGS_SECTION_KEYS, isAppsSection, isCapabilitySection, sectionGroup,
  type AppsSectionKey, type SettingsSectionKey } from "../../application/settings/visit/navigation";

export type SettingsExitGuard = (leave: () => void, options?: { promptRestart?: boolean }) => void;
export type ApplySettingsPayload = SettingsModel["applyMutation"];
export type SettingsFocusTarget = "sandbox" | "sandbox-launcher" | `image-input:${string}` | `provider:${string}`;

export function imageInputPresetFromFocus(target?: SettingsFocusTarget): string | undefined {
  return target?.startsWith("image-input:") ? target.slice("image-input:".length) : undefined;
}

export function providerFromFocus(target?: SettingsFocusTarget): string | undefined {
  return target?.startsWith("provider:") ? target.slice("provider:".length) : undefined;
}
