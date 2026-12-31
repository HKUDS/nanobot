import type { TFunction } from "i18next";

function hasControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

export function validatePresetName(raw: string, t: TFunction): string | null {
  const name = raw.trim();
  if (!name) {
    return t("settings.models.presetNameRequired", {
      defaultValue: "Enter a preset name.",
    });
  }
  if (name.toLowerCase() === "default") {
    return t("settings.models.presetNameReserved", {
      defaultValue: "“default” is a reserved preset name.",
    });
  }
  if (name.length > 48) {
    return t("settings.models.presetNameTooLong", {
      defaultValue: "Preset name must be 48 characters or fewer.",
    });
  }
  if (hasControlChar(name)) {
    return t("settings.models.presetNameUnsupported", {
      defaultValue: "Preset name contains unsupported characters.",
    });
  }
  return null;
}

export function localizedPresetNameError(message: string, t: TFunction): string | null {
  const normalized = message.trim().toLowerCase();
  if (normalized === "configuration name is required") {
    return t("settings.models.presetNameRequired", {
      defaultValue: "Enter a preset name.",
    });
  }
  if (normalized === "configuration name is reserved") {
    return t("settings.models.presetNameReserved", {
      defaultValue: "“default” is a reserved preset name.",
    });
  }
  if (normalized === "configuration name must be 48 characters or fewer") {
    return t("settings.models.presetNameTooLong", {
      defaultValue: "Preset name must be 48 characters or fewer.",
    });
  }
  if (normalized === "configuration name contains unsupported characters") {
    return t("settings.models.presetNameUnsupported", {
      defaultValue: "Preset name contains unsupported characters.",
    });
  }
  return null;
}
