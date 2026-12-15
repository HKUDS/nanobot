import { useEffect, useMemo, useState, type ReactNode } from "react";
import { LoadingRing } from "@/components/ui/loading-ring";
import { ChevronDown } from "@/icons";
import { useTranslation } from "react-i18next";

import { channelUiPresentation } from "@/channel-plugins/registry";
import { DisclosureContent } from "@/components/ui/disclosure";
import { AnimatedPresencePanel, BlurMorph } from "@/components/ui/motion-primitives";
import { ToggleButton } from "@/components/ui/toggle-button";
import type { ChannelConfigField } from "@/channel-plugins/catalog";
import {
  CredentialForm,
  channelValuesForSave,
  defaultChannelFieldValues,
} from "@/components/settings/channels/CredentialForm";
import {
  channelValidationStatusClass,
  channelValidationStatusIcon,
} from "@/components/settings/channels/ChannelValidationProgress";
import {
  CHANNEL_SETUP_PANEL_CLASS_NAME,
  ChannelLogo,
  ChannelRuntimeError,
  channelSetup,
  localizedChannelDisplayName,
} from "@/components/settings/channels/ChannelIdentity";
import { Button } from "@/components/ui/button";
import { useLogoFallback } from "@/hooks/useLogoFallback";
import type {
  NanobotChannelInstanceInfo,
  NanobotFeatureInfo,
} from "@/lib/types";
import { cn } from "@/lib/utils";

export type ChannelInstancesPanelCustomization = {
  toggleAriaLabel?: (instance: NanobotChannelInstanceInfo) => string;
  configuredLabel?: string;
  needsSetupLabel?: string;
  renderInstanceSummary?: (instance: NanobotChannelInstanceInfo) => ReactNode;
  renderInstanceAction?: (instance: NanobotChannelInstanceInfo) => ReactNode;
  footer?: ReactNode;
};

export type ChannelInstancesPanelViewProps = {
  feature: NanobotFeatureInfo;
  showBrandLogos: boolean;
  instances?: NanobotChannelInstanceInfo[];
  onToggleInstance: (instance: NanobotChannelInstanceInfo, checked: boolean) => void | Promise<void>;
  onSaveInstance: (instance: NanobotChannelInstanceInfo, values: Record<string, string>) => void | Promise<void>;
  customization?: ChannelInstancesPanelCustomization;
};

export function ChannelInstancesPanelView({
  feature,
  showBrandLogos,
  instances: providedInstances,
  onToggleInstance,
  onSaveInstance,
  customization = {},
}: ChannelInstancesPanelViewProps) {
  const { t, i18n } = useTranslation();
  const tx = (key: string, fallback: string) => t(key, { defaultValue: fallback });
  const displayName = localizedChannelDisplayName(feature, t);
  const instances = providedInstances ?? feature.instances ?? [];
  const [editor, setEditor] = useState<{ id: string; expanded: boolean } | null>(null);
  const [visiblePanelId, setVisiblePanelId] = useState<string | null>(null);
  const selectedId = editor?.id;
  useEffect(() => {
    if (editor?.expanded) setVisiblePanelId(editor.id);
  }, [editor]);
  const [pendingToggle, setPendingToggle] = useState<{ id: string; checked: boolean } | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const selected = selectedId ? instances.find((instance) => instance.id === selectedId) : undefined;
  const setup = useMemo(
    () => channelSetup(feature, i18n.resolvedLanguage ?? i18n.language),
    [feature.name, feature.setup, i18n.language, i18n.resolvedLanguage],
  );
  const instanceFields = useMemo(
    () => channelInstanceFields(feature, setup.fields, setup.manualFields),
    [feature, setup.fields, setup.manualFields],
  );
  const [fieldValues, setFieldValues] = useState<Record<string, string>>(() =>
    defaultChannelFieldValues(instanceFields, selected?.config_values),
  );
  const [visibleSecrets, setVisibleSecrets] = useState<Record<string, boolean>>({});
  const [savingFields, setSavingFields] = useState(false);
  const selectedValuesKey = JSON.stringify(
    defaultChannelFieldValues(instanceFields, selected?.config_values),
  );
  const selectedConfiguredFields = useMemo(
    () => new Set(selected?.configured_fields ?? []),
    [selected?.configured_fields],
  );

  useEffect(() => {
    if (selectedId && !instances.some((instance) => instance.id === selectedId)) {
      setEditor(null);
    }
  }, [instances, selectedId]);

  useEffect(() => {
    setFieldValues(defaultChannelFieldValues(instanceFields, selected?.config_values));
    setVisibleSecrets({});
  }, [selected?.id, selectedValuesKey]);

  const toggleInstance = async (instance: NanobotChannelInstanceInfo, checked: boolean) => {
    if (pendingToggle || savingFields) return;
    setPendingToggle({ id: instance.id, checked });
    setNotice(null);
    try {
      await onToggleInstance(instance, checked);
    } catch (err) {
      setNotice((err as Error).message);
    } finally {
      setPendingToggle(null);
    }
  };

  const saveSelectedInstanceSettings = async () => {
    if (!selected || pendingToggle || savingFields) return;
    setSavingFields(true);
    setNotice(null);
    try {
      await onSaveInstance(selected, channelValuesForSave(instanceFields, fieldValues));
      setNotice(tx("settings.channels.savedSettings", "Settings saved."));
    } catch (err) {
      setNotice((err as Error).message);
    } finally {
      setSavingFields(false);
    }
  };

  return (
    <aside className={CHANNEL_SETUP_PANEL_CLASS_NAME}>
      <div className="pe-20">
        <ChannelLogo feature={feature} showBrandLogos={showBrandLogos} />
        <h3 className="sr-only">{displayName}</h3>
      </div>

      <ChannelRuntimeError message={feature.runtime_error} />

      <div className="mt-5 space-y-3">
        {instances.map((instance) => {
          const expanded = selected?.id === instance.id && editor?.expanded === true;
          const toggling = pendingToggle?.id === instance.id;
          const checked = toggling ? pendingToggle.checked : instance.enabled;
          const instanceSummary = customization.renderInstanceSummary
            ? customization.renderInstanceSummary(instance)
            : instance.id;
          const instanceAction = customization.renderInstanceAction?.(instance);
          const hasInstanceOverview = Boolean(instanceSummary || instanceAction);
          return (
            <article
              key={instance.id}
              className={cn(
                "overflow-hidden rounded-floating transition-colors",
                expanded
                  ? "bg-background"
                  : "bg-background/70",
              )}
            >
              <div className="flex flex-wrap items-center gap-x-3 gap-y-1 px-3 py-3">
                <div className="flex min-w-0 flex-[1_1_12rem] items-center gap-3">
                  <ChannelInstanceAvatar
                    feature={feature}
                    instance={instance}
                    showBrandLogos={showBrandLogos}
                  />
                  <span className="min-w-0 flex-1 truncate text-[13px] font-semibold text-foreground">
                    {channelInstanceDisplayName(instance)}
                  </span>
                  <ChannelInstanceStatusBadge
                    instance={instance}
                    configuredLabel={customization.configuredLabel}
                    needsSetupLabel={customization.needsSetupLabel}
                  />
                </div>
                <div className="ms-auto flex shrink-0 items-center gap-3">
                  {instanceFields.length ? (
                    <button
                      type="button"
                      className="inline-flex min-h-8 items-center gap-1.5 rounded px-1 text-[12px] text-muted-foreground transition-colors hover:text-foreground focus-visible:outline-offset-2"
                      onClick={() =>
                        setEditor((current) => ({
                          id: instance.id,
                          expanded: current?.id !== instance.id || !current.expanded,
                        }))
                      }
                      aria-expanded={expanded}
                    >
                      {tx("settings.channels.advanced", "Advanced")}
                      <ChevronDown
                        className={cn(
                          "h-3.5 w-3.5 transition-transform motion-reduce:transition-none",
                          expanded && "rotate-180",
                        )}
                        aria-hidden
                      />
                    </button>
                  ) : null}
                  {toggling ? (
                    <LoadingRing className="h-3.5 w-3.5 text-muted-foreground" />
                  ) : null}
                  <ToggleButton
                    checked={checked}
                    disabled={
                      Boolean(pendingToggle)
                      || savingFields
                      || (!instance.enabled && !instance.configured)
                    }
                    ariaLabel={customization.toggleAriaLabel?.(instance)
                      ?? t("settings.channels.toggleInstance", {
                        name: channelInstanceDisplayName(instance),
                        defaultValue: "{{name}} instance",
                      })}
                    label={checked ? tx("settings.values.on", "On") : tx("settings.values.off", "Off")}
                    onChange={(checked) => void toggleInstance(instance, checked)}
                  />
                </div>
              </div>

              {hasInstanceOverview || instanceFields.length > 0 ? (
                <div className={cn(
                  "px-4",
                  hasInstanceOverview ? "pb-4 pt-1" : (expanded || visiblePanelId === instance.id) ? "pb-4 pt-1" : "py-0",
                )}>
                  {hasInstanceOverview ? <section className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
                    {instanceSummary ? (
                      <p className="min-w-0 flex-1 truncate font-mono text-[11.5px] leading-6 text-muted-foreground">
                        {instanceSummary}
                      </p>
                    ) : <span className="flex-1" />}
                    {instanceAction}
                  </section> : null}
                  {instanceFields.length > 0 ? (
                    <DisclosureContent
                      open={expanded}
                      onExitComplete={() => {
                        setVisiblePanelId((current) => (current === instance.id ? null : current));
                      }}
                      className="text-[12px] leading-5 text-muted-foreground"
                    >
                      {selected?.id === instance.id ? (
                        <div
                          hidden={!expanded && visiblePanelId !== instance.id}
                          className={cn(hasInstanceOverview && "mt-3 border-t border-border/50 pt-3")}
                        >
                          <form
                            onSubmit={(event) => {
                              event.preventDefault();
                              void saveSelectedInstanceSettings();
                            }}
                          >
                            <CredentialForm
                              fields={instanceFields}
                              values={fieldValues}
                              configuredFields={selectedConfiguredFields}
                              visibleSecrets={visibleSecrets}
                              onChange={(key, value) =>
                                setFieldValues((current) => ({ ...current, [key]: value }))
                              }
                              onToggleSecret={(key) =>
                                setVisibleSecrets((current) => ({ ...current, [key]: !current[key] }))
                              }
                              compact
                            />
                            <div className="mt-3 flex justify-end">
                              <Button
                                type="submit"
                                size="sm"
                                variant="secondary"
                                className="h-8 rounded-full bg-muted/70 px-3.5 text-[12px] font-semibold settings-hover"
                                disabled={savingFields || Boolean(pendingToggle)}
                              >
                                {savingFields ? (
                                  <LoadingRing className="mr-1.5 h-3.5 w-3.5" />
                                ) : null}
                                {tx("settings.channels.saveSettings", "Save settings")}
                              </Button>
                            </div>
                          </form>
                        </div>
                      ) : null}
                    </DisclosureContent>
                  ) : null}
                </div>
              ) : null}
            </article>
          );
        })}
      </div>

      {customization.footer}

      <AnimatedPresencePanel open={Boolean(notice)}>
        {notice ? (
          <div className="mt-3 rounded-control border border-destructive/20 px-3 py-2 text-[12px] leading-5 text-destructive">
            {notice}
          </div>
        ) : null}
      </AnimatedPresencePanel>
    </aside>
  );
}

function channelInstanceDisplayName(instance: NanobotChannelInstanceInfo): string {
  const displayName = instance.display_name?.trim();
  if (displayName) return displayName;
  const localName = instance.name?.trim();
  if (localName) return localName;
  return instance.id;
}

function ChannelInstanceStatusBadge({
  instance,
  configuredLabel,
  needsSetupLabel,
}: {
  instance: NanobotChannelInstanceInfo;
  configuredLabel?: string;
  needsSetupLabel?: string;
}) {
  const { t } = useTranslation();
  let status = instance.configured ? "configured" : "needs_setup";
  let label = instance.configured
    ? t("settings.channels.instanceConfigured", { defaultValue: "Configured" })
    : needsSetupLabel ?? t("settings.channels.instanceNeedsSetup", { defaultValue: "Needs setup" });
  if (instance.runtime_status === "failed") {
    status = "invalid";
    label = t("settings.channels.runtimeFailed", { defaultValue: "Failed" });
  } else if (instance.runtime_status === "starting") {
    label = t("settings.channels.runtimeStarting", { defaultValue: "Starting" });
  } else if (instance.enabled && instance.runtime_status !== "running") {
    label = t("settings.channels.runtimeStopped", { defaultValue: "Not running" });
  } else if (instance.runtime_status === "running") {
    status = "connected";
    label = configuredLabel
      ?? t("settings.channels.validation.connected", { defaultValue: "Connected" });
  }
  return (
    <span
      className={cn(
        "inline-flex shrink-0 items-center rounded-full ps-2.5 pe-3 py-1 text-[11.5px] font-medium transition-colors duration-200",
        channelValidationStatusClass(status),
      )}
    >
      <BlurMorph contentKey={`${status}:${label}`} className="gap-1.5">
        {instance.runtime_status === "starting" ? (
          <LoadingRing className="h-3.5 w-3.5" />
        ) : (
          channelValidationStatusIcon(status)
        )}
        <span>{label}</span>
      </BlurMorph>
    </span>
  );
}

function ChannelInstanceAvatar({
  feature,
  instance,
  showBrandLogos,
}: {
  feature: NanobotFeatureInfo;
  instance: NanobotChannelInstanceInfo;
  showBrandLogos: boolean;
}) {
  const presentation = channelUiPresentation(feature.name, feature.webui);
  const [avatarFailed, setAvatarFailed] = useState(false);
  const brandLogoUrl = presentation?.logoUrl;
  const { logoUrl, onLogoError, onLogoLoad } = useLogoFallback(brandLogoUrl ? [brandLogoUrl] : undefined);
  const remoteAvatarUrl = !avatarFailed ? instance.avatar_url?.trim() : "";
  const imageUrl = remoteAvatarUrl || (showBrandLogos ? logoUrl : "");
  const Icon = presentation?.icon;
  const initials = presentation?.initials ?? feature.display_name.slice(0, 2).toUpperCase();
  const color = presentation?.color ?? "#3370FF";

  useEffect(() => {
    setAvatarFailed(false);
  }, [instance.avatar_url]);

  return (
    <span
      className="grid h-11 w-11 shrink-0 place-items-center overflow-hidden rounded-full bg-background text-[10px] font-bold"
      style={{ color }}
      aria-hidden
    >
      {remoteAvatarUrl ? (
        <img
          src={remoteAvatarUrl}
          alt=""
          decoding="async"
          loading="lazy"
          className="h-full w-full object-cover"
          onError={() => setAvatarFailed(true)}
        />
      ) : imageUrl ? (
        <img
          src={imageUrl}
          alt=""
          decoding="async"
          loading="lazy"
          className="h-6 w-6 object-contain"
          onLoad={onLogoLoad}
          onError={onLogoError}
        />
      ) : Icon ? (
        <Icon className="h-5 w-5" />
      ) : (
        initials
      )}
    </span>
  );
}

function channelInstanceFields(
  feature: NanobotFeatureInfo,
  fields: ChannelConfigField[] | undefined,
  manualFields: ChannelConfigField[] | undefined,
): ChannelConfigField[] {
  const available = new Map(
    [...(fields ?? []), ...(manualFields ?? [])].map((field) => [field.key, field]),
  );
  if (!feature.setup) return [...available.values()];
  return feature.setup.fields.flatMap((field) => {
    const resolved = available.get(field.key);
    return resolved ? [resolved] : [];
  });
}
