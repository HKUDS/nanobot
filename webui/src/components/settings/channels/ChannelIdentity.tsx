import i18n from "i18next";
import type { ReactNode } from "react";
import { useTranslation } from "react-i18next";

import { channelFieldMessageKey, channelTranslator } from "@/channel-plugins/i18n";
import { channelLocaleMessages } from "@/channel-plugins/locale-registry";
import { channelUiOwner, channelUiPresentation } from "@/channel-plugins/registry";
import {
  channelFieldInputType,
  type ChannelConfigField,
  type ChannelFieldPresentation,
  type ChannelSetupPresentation,
} from "@/channel-plugins/catalog";
import { channelValidationMessage } from "@/components/settings/channels/validationMessages";
import { useLogoFallback } from "@/hooks/useLogoFallback";
import { normalizeLocale } from "@/i18n/config";
import type { ChannelRuntimeStatus, NanobotFeatureInfo } from "@/lib/types";
import { cn } from "@/lib/utils";

export const CHANNEL_SETUP_PANEL_CLASS_NAME =
  "min-h-full rounded-panel bg-settings-surface p-6";

export function channelSetup(feature: NanobotFeatureInfo, locale = "en"): ChannelSetupPresentation {
  const { name, webui, setup: contract } = feature;
  const definition = channelUiPresentation(name, webui)?.setup;
  const owner = channelUiOwner(name);
  const messages = channelLocaleMessages(owner, normalizeLocale(locale))?.setup;
  const localize = (field: ChannelFieldPresentation): ChannelConfigField => {
    const copy = messages?.fields?.[channelFieldMessageKey(name, field.key)];
    return {
      label: copy?.label ?? fieldLabel(field.key.split(".").at(-1) ?? field.key),
      placeholder: copy?.placeholder,
      description: copy?.description,
      ...field,
    };
  };
  const presentation: ChannelSetupPresentation = {
    ...definition,
    privacyNotice: messages?.privacyNotice,
    primaryActionLabel: messages?.primaryAction,
    docsLabel: messages?.docsLabel,
    officialLabel: messages?.officialLabel,
    presetLabel: messages?.presetLabel,
    sectionLabels: messages?.sections,
    fields: definition?.fields?.map(localize),
    manualFields: definition?.manualFields?.map(localize),
    actions: definition?.actions?.map(action => ({
      ...action, label: messages?.actions?.[action.id] ?? fieldLabel(action.id),
    })),
    presets: definition?.presets?.map(preset => ({
      ...preset, label: messages?.presets?.[preset.id] ?? fieldLabel(preset.id),
    })),
  };
  if (!contract) return presentation;

  const common = i18n.getFixedT(locale, "common");
  const english = channelLocaleMessages(owner, "en")?.setup?.fields;
  const manual = new Map(presentation.manualFields?.map(field => [field.key, field] as const));
  const primary = new Map(presentation.fields?.map(field => [field.key, field] as const));

  const fields: ChannelConfigField[] = [];
  const manualFields: ChannelConfigField[] = [];
  for (const field of contract.fields) {
    const { key, kind, required, inheritable } = field;
    const copy = primary.get(key) ?? manual.get(key) ?? localize({ key });
    const messageKey = channelFieldMessageKey(name, key);
    const choices = messages?.fields?.[messageKey]?.choices;
    const en = english?.[messageKey]?.choices;
    const standardBool = kind === "bool" && !inheritable && !copy.choiceLabels
      && (en?.true ?? "On") === "On" && (en?.false ?? "Off") === "Off";
    const values = kind === "bool" ? ["true", "false"] : kind === "enum" ? field.choices : undefined;
    const option = (value: string) => {
      const label = choices?.[value] ?? copy.choiceLabels?.[value];
      if (label != null) return { value, label };
      if (!value) return { value, label: copy.placeholder ?? common("settings.values.default") };
      if (kind !== "bool") return { value, label: fieldLabel(value) };
      return { value, label: value === "true" ? common("settings.values.on", "On") : common("settings.values.off", "Off") };
    };
    const group = manual.has(key) ? manualFields : fields;
    group.push({
      ...copy,
      kind,
      section: copy.section ?? (required ? "credentials" : "advanced"),
      control: copy.control ?? (standardBool ? "switch" : undefined),
      secret: kind === "secret",
      optional: !required,
      inputType: channelFieldInputType(field.field, kind),
      defaultValue: field.default_value,
      options: values && (inheritable ? ["", ...values] : values).map(option),
    });
  }
  return {
    ...presentation,
    officialUrl: contract.official_url,
    officialLabel: presentation.officialLabel ?? (contract.official_url
      ? common("settings.channels.officialSetup", "Open official setup") : undefined),
    requirements: contract.requirements,
    fields: fields.length ? fields : undefined,
    manualFields: manualFields.length ? manualFields : undefined,
  };
}

function fieldLabel(value: string): string {
  const spaced = value.replace(/([a-z0-9])([A-Z])/g, "$1 $2").replace(/[_-]+/g, " ").trim();
  return spaced ? spaced[0].toUpperCase() + spaced.slice(1) : value;
}

export function ChannelLogo({ feature, showBrandLogos }: { feature: NanobotFeatureInfo; showBrandLogos: boolean }) {
  const { name, webui, display_name } = feature;
  const { icon: Icon, initials, logoUrl: brand } = channelUiPresentation(name, webui) ?? channelUiPresentation(name) ?? {};
  const { logoUrl, logoLoaded, onLogoError, onLogoLoad } = useLogoFallback(brand ? [brand] : undefined);
  const loaded = showBrandLogos && logoLoaded;
  return (
    <span
      data-testid={`channel-logo-${name}`}
      className={cn(
        "relative grid h-8 w-8 shrink-0 place-items-center overflow-hidden rounded-[9px] text-[11px] font-semibold text-muted-foreground",
        loaded ? "bg-white" : "bg-muted",
      )}
      aria-hidden
    >
      <span className={cn("transition-opacity duration-150 motion-reduce:transition-none", loaded ? "opacity-0" : "opacity-100")}>
        {Icon ? <Icon className="h-6 w-6" /> : initials ?? display_name.slice(0, 2).toUpperCase()}
      </span>
      {showBrandLogos && logoUrl ? <img
        src={logoUrl}
        alt=""
        decoding="async"
        loading="lazy"
        referrerPolicy="no-referrer"
        draggable={false}
        className={cn(
          "absolute h-6 w-6 object-contain transition-opacity duration-150 motion-reduce:transition-none",
          loaded ? "opacity-100" : "opacity-0",
        )}
        onLoad={onLogoLoad}
        onError={onLogoError}
      /> : null}
    </span>
  );
}

export function localizedChannelDisplayName(feature: NanobotFeatureInfo, t: ReturnType<typeof useTranslation>["t"]): string {
  const fallback = channelUiPresentation(feature.name, feature.webui)?.displayName ?? feature.display_name;
  return channelTranslator(t, channelUiOwner(feature.name))("displayName", fallback);
}

export function channelIsRunning(feature: NanobotFeatureInfo): boolean {
  return feature.runtime_status === "running";
}

export function channelStatusLabel(feature: NanobotFeatureInfo, tx: (key: string, fallback: string) => string): string {
  if (feature.runtime_status === "failed") return tx("settings.channels.runtimeFailed", "Failed");
  if (feature.runtime_status === "starting") return tx("settings.channels.runtimeStarting", "Starting");
  if (channelIsRunning(feature)) return tx("settings.values.on", "On");
  if (feature.enabled) return tx("settings.channels.runtimeStopped", "Not running");
  if (feature.configured === false) return tx("settings.channels.needsConfig", "Needs setup");
  if (feature.configured === true) return tx("settings.nanobotFeatures.ready", "Ready");
  return tx("settings.values.off", "Off");
}

export function ChannelStatusBadge({ children, status }: { children: ReactNode; status?: ChannelRuntimeStatus }) {
  const tone = status === "failed" ? "bg-destructive/10 text-destructive"
    : status === "running" ? "bg-emerald-500/10 text-emerald-700 dark:text-emerald-200"
    : "bg-muted/75 text-muted-foreground";
  return <span className={`shrink-0 rounded-full px-2.5 py-0.5 text-[11px] font-medium leading-4 ${tone}`}>{children}</span>;
}

export function ChannelRuntimeError({ message, className = "mt-3" }: { message?: string; className?: string }) {
  const { t } = useTranslation();
  if (!message) return null;
  return (
    <div className={`${className} rounded-control border border-destructive/20 bg-destructive/5 px-3 py-2 text-[12px] leading-5 text-destructive`}>
      {channelValidationMessage(message, t)}
    </div>
  );
}
