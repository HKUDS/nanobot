import { useCallback, useEffect, useId, useMemo, useRef, useState, type ReactNode } from "react";
import { LoadingRing } from "@/components/ui/loading-ring";
import { ChevronDown } from "@/icons";
import { useTranslation } from "react-i18next";

import { channelUiPresentation } from "@/channel-plugins/registry";
import { useEditCompletion } from "@/components/settings/shared/useEditCompletion";
import { DisclosureContent } from "@/components/ui/disclosure";
import { BlurMorph } from "@/components/ui/motion-primitives";
import { LocalToastViewport, PersistentToast, useToast } from "@/components/ui/toast";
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

export type ChannelInstanceActionResult = { applyIssue?: string | null } | void;

export type ChannelInstancesPanelViewProps = {
  feature: NanobotFeatureInfo;
  showBrandLogos: boolean;
  instances?: NanobotChannelInstanceInfo[];
  onToggleInstance: (
    instance: NanobotChannelInstanceInfo,
    checked: boolean,
  ) => ChannelInstanceActionResult | Promise<ChannelInstanceActionResult>;
  onSaveInstance: (
    instance: NanobotChannelInstanceInfo,
    values: Record<string, string>,
  ) => ChannelInstanceActionResult | Promise<ChannelInstanceActionResult>;
  onBeforeCloseChange?: (handler: (() => Promise<boolean>) | null) => void;
  customization?: ChannelInstancesPanelCustomization;
};

export function ChannelInstancesPanelView({
  feature,
  showBrandLogos,
  instances: providedInstances,
  onToggleInstance,
  onSaveInstance,
  onBeforeCloseChange,
  customization = {},
}: ChannelInstancesPanelViewProps) {
  const { t, i18n } = useTranslation();
  const toast = useToast();
  const tx = (key: string, fallback: string) => t(key, { defaultValue: fallback });
  const displayName = localizedChannelDisplayName(feature, t);
  const instances = providedInstances ?? feature.instances ?? [];
  const panelIdPrefix = useId();
  const [editor, setEditor] = useState<{ id: string; expanded: boolean } | null>(null);
  const [visiblePanelId, setVisiblePanelId] = useState<string | null>(null);
  const selectedId = editor?.id;
  useEffect(() => {
    if (editor?.expanded) setVisiblePanelId(editor.id);
  }, [editor]);
  const [pendingToggle, setPendingToggle] = useState<{ id: string; checked: boolean } | null>(null);
  const [fallbackToast, setFallbackToast] = useState<{ tone: "success" | "error"; message: string } | null>(null);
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
  const [touchedFields, setTouchedFields] = useState<Set<string>>(() => new Set());
  const [visibleSecrets, setVisibleSecrets] = useState<Record<string, boolean>>({});
  const [savingFields, setSavingFields] = useState(false);
  const previousSelectedIdRef = useRef<string | undefined>(selected?.id);
  const selectedValuesKey = JSON.stringify(
    defaultChannelFieldValues(instanceFields, selected?.config_values),
  );
  const selectedConfiguredFields = useMemo(
    () => new Set(selected?.configured_fields ?? []),
    [selected?.configured_fields],
  );

  const reportToast = useCallback((tone: "success" | "error", message: string) => {
    if (toast) {
      toast({ tone, message, dedupeKey: `channel-instance:${feature.name}:${tone}` });
    } else {
      setFallbackToast({ tone, message });
    }
  }, [feature.name, toast]);

  useEffect(() => {
    if (selectedId && !instances.some((instance) => instance.id === selectedId)) {
      setEditor(null);
      setTouchedFields(new Set());
    }
  }, [instances, selectedId]);

  useEffect(() => {
    const saved = defaultChannelFieldValues(instanceFields, selected?.config_values);
    if (previousSelectedIdRef.current !== selected?.id) {
      previousSelectedIdRef.current = selected?.id;
      setFieldValues(saved);
      setTouchedFields(new Set());
      setVisibleSecrets({});
      return;
    }
    setFieldValues((current) => ({
      ...saved,
      ...Object.fromEntries(Object.entries(current).filter(([key]) => touchedFields.has(key))),
    }));
  }, [selected?.id, selectedValuesKey]);

  const dirty = Boolean(selected && touchedFields.size > 0);

  const toggleInstance = async (instance: NanobotChannelInstanceInfo, checked: boolean) => {
    if (pendingToggle || savingFields) return;
    setPendingToggle({ id: instance.id, checked });
    setFallbackToast(null);
    try {
      const result = await onToggleInstance(instance, checked);
      if (result && result.applyIssue) {
        reportToast("error", result.applyIssue);
      }
    } catch (err) {
      reportToast("error", (err as Error).message);
    } finally {
      setPendingToggle(null);
    }
  };

  const saveSelectedInstanceSettings = useCallback(async (): Promise<boolean> => {
    if (!selected || pendingToggle || savingFields) return false;
    setSavingFields(true);
    setFallbackToast(null);
    const submittedTouched = touchedFields;
    try {
      const result = await onSaveInstance(selected, channelValuesForSave(instanceFields, fieldValues));
      setTouchedFields((current) => (current === submittedTouched ? new Set() : current));
      if (result && result.applyIssue) {
        reportToast("error", result.applyIssue);
      } else {
        reportToast("success", t("settings.channels.savedSettings", { defaultValue: "Settings saved." }));
      }
      return true;
    } catch (err) {
      reportToast("error", (err as Error).message);
      return false;
    } finally {
      setSavingFields(false);
    }
  }, [fieldValues, instanceFields, onSaveInstance, pendingToggle, reportToast, savingFields, selected, t, touchedFields]);

  const edits = useEditCompletion(
    { fieldValues, touchedFields: [...touchedFields] },
    dirty,
    saveSelectedInstanceSettings,
    Boolean(selected && !pendingToggle),
    `${feature.name}:${selected?.id ?? ""}`,
  );
  const editsCommitRef = useRef(edits.commit);
  editsCommitRef.current = edits.commit;

  useEffect(() => {
    if (!onBeforeCloseChange) return;
    onBeforeCloseChange(dirty ? () => editsCommitRef.current() : null);
    return () => onBeforeCloseChange(null);
  }, [dirty, onBeforeCloseChange]);

  const handleToggleAdvanced = (instance: NanobotChannelInstanceInfo) => {
    if (editor?.id === instance.id) {
      setEditor({ id: instance.id, expanded: !editor.expanded });
      return;
    }
    if (dirty) {
      void edits.commit().then((saved) => {
        if (saved) setEditor({ id: instance.id, expanded: true });
      });
      return;
    }
    setEditor({ id: instance.id, expanded: true });
  };

  const showTopLevelRuntimeError = Boolean(
    feature.runtime_error
    && !instances.some((instance) => instance.runtime_error === feature.runtime_error),
  );

  return (
    <aside className={CHANNEL_SETUP_PANEL_CLASS_NAME}>
      {fallbackToast ? (
        <LocalToastViewport surface="catalog">
          <PersistentToast
            tone={fallbackToast.tone}
            message={fallbackToast.message}
            secondaryAction={{
              label: t("common.dismiss", { defaultValue: "Dismiss" }),
              run: () => setFallbackToast(null),
            }}
          />
        </LocalToastViewport>
      ) : null}
      <div className="pe-20">
        <ChannelLogo feature={feature} showBrandLogos={showBrandLogos} />
        <h3 className="sr-only">{displayName}</h3>
      </div>

      {showTopLevelRuntimeError ? <ChannelRuntimeError message={feature.runtime_error} /> : null}

      <div className="mt-5 space-y-3">
        {instances.map((instance) => {
          const expanded = selected?.id === instance.id && editor?.expanded === true;
          const instancePanelId = `${panelIdPrefix}-${instance.id}`;
          const toggling = pendingToggle?.id === instance.id;
          const checked = toggling ? pendingToggle.checked : instance.enabled;
          const instanceSummary = customization.renderInstanceSummary
            ? customization.renderInstanceSummary(instance)
            : instance.id;
          const instanceAction = customization.renderInstanceAction?.(instance);
          const hasInstanceOverview = Boolean(instanceSummary || instanceAction);
          const hasInstanceError = Boolean(instance.runtime_error);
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
                      onClick={() => handleToggleAdvanced(instance)}
                      aria-expanded={expanded}
                      aria-controls={instancePanelId}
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

              {hasInstanceError || hasInstanceOverview || instanceFields.length > 0 ? (
                <div className={cn(
                  "px-4",
                  hasInstanceError || hasInstanceOverview
                    ? "pb-4 pt-1"
                    : (expanded || visiblePanelId === instance.id) ? "pb-4 pt-1" : "py-0",
                )}>
                  {hasInstanceError ? (
                    <ChannelRuntimeError
                      message={instance.runtime_error}
                      className={hasInstanceOverview || expanded ? "mb-3 mt-0" : "mt-0"}
                    />
                  ) : null}
                  {hasInstanceOverview ? (
                    instanceSummary ? (
                      <section className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
                        <p className="min-w-0 flex-1 truncate font-mono text-[11.5px] leading-6 text-muted-foreground">
                          {instanceSummary}
                        </p>
                        {instanceAction}
                      </section>
                    ) : (
                      <section className="min-w-0">{instanceAction}</section>
                    )
                  ) : null}
                  {instanceFields.length > 0 ? (
                    <DisclosureContent
                      id={instancePanelId}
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
                          onChangeCapture={edits.onChangeCapture}
                          onFocusCapture={edits.onFocusCapture}
                          onBlurCapture={edits.onBlurCapture}
                        >
                          <form
                            noValidate
                            onSubmit={(event) => {
                              event.preventDefault();
                              if (dirty) void edits.commit();
                              else void saveSelectedInstanceSettings();
                            }}
                          >
                            <CredentialForm
                              fields={instanceFields}
                              values={fieldValues}
                              configuredFields={selectedConfiguredFields}
                              visibleSecrets={visibleSecrets}
                              onChange={(key, value) => {
                                setFieldValues((current) => ({ ...current, [key]: value }));
                                setTouchedFields((current) => new Set(current).add(key));
                              }}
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
