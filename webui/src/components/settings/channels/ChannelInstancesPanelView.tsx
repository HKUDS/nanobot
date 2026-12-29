import { useEffect, useId, useMemo, useRef, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { channelUiPresentation } from "@/channel-plugins/registry";
import { useUnsavedDialogGuard } from "@/components/settings/shared/useUnsavedDialogGuard";
import { Button } from "@/components/ui/button";
import { DisclosureContent } from "@/components/ui/disclosure";
import { LoadingRing } from "@/components/ui/loading-ring";
import { BlurMorph } from "@/components/ui/motion-primitives";
import { LocalToastViewport, PersistentToast, useToast } from "@/components/ui/toast";
import { ToggleButton } from "@/components/ui/toggle-button";
import { useLogoFallback } from "@/hooks/useLogoFallback";
import type { NanobotChannelInstanceInfo as Instance, NanobotFeatureInfo } from "@/lib/types";
import { cn } from "@/lib/utils";
import { CredentialForm, channelValuesForSave } from "./CredentialForm";
import { ChannelAdvancedButton } from "./ChannelSetupParts";
import { channelValidationStatusClass, channelValidationStatusIcon } from "./ChannelValidationProgress";
import {
  CHANNEL_SETUP_PANEL_CLASS_NAME, ChannelLogo, ChannelRuntimeError, channelSetup, localizedChannelDisplayName,
} from "./ChannelIdentity";
import { useChannelDraft } from "./useChannelDraft";

type ChannelInstancesPanelCustomization = {
  toggleAriaLabel?: (instance: Instance) => string;
  configuredLabel?: string;
  needsSetupLabel?: string;
  renderInstanceSummary?: (instance: Instance) => ReactNode;
  renderInstanceAction?: (instance: Instance) => ReactNode;
  footer?: ReactNode;
};

type ActionResult = { applyIssue?: string | null } | void;
type InstanceAction<T> = (instance: Instance, value: T) => ActionResult | Promise<ActionResult>;

export type ChannelInstancesPanelViewProps = {
  feature: NanobotFeatureInfo;
  instances?: Instance[];
  onToggleInstance: InstanceAction<boolean>;
  onSaveInstance: InstanceAction<Record<string, string>>;
  onBeforeCloseChange?: (handler: (() => Promise<boolean>) | null) => void;
  customization?: ChannelInstancesPanelCustomization;
};

export function ChannelInstancesPanelView(props: ChannelInstancesPanelViewProps) {
  const { feature, instances = feature.instances ?? [], customization = {}, onBeforeCloseChange } = props;
  const { t, i18n } = useTranslation();
  const toast = useToast();
  const panelIdPrefix = useId();
  const [editor, setEditor] = useState<{ id: string; expanded: boolean } | null>(null);
  const [visiblePanelId, setVisiblePanelId] = useState<string | null>(null);
  const [pending, setPending] = useState<"save" | { id: string; checked: boolean } | null>(null);
  const [fallbackToast, setFallbackToast] = useState<{ tone: "success" | "error"; message: string } | null>(null);
  const pendingToggle = pending === "save" ? null : pending;
  const selected = editor?.id ? instances.find(instance => instance.id === editor.id) : undefined;
  const setup = useMemo(
    () => channelSetup(feature, i18n.resolvedLanguage ?? i18n.language),
    [feature.name, feature.setup, i18n.language, i18n.resolvedLanguage],
  );
  const fields = useMemo(() => {
    const all = [...setup.fields ?? [], ...setup.manualFields ?? []];
    const available = new Map(all.map(field => [field.key, field]));
    return feature.setup?.fields.flatMap(({ key }) => available.get(key) ?? []) ?? [...available.values()];
  }, [feature, setup]);
  const draft = useChannelDraft(
    `${feature.name}:${selected?.id ?? ""}`, fields, selected?.config_values,
    undefined, saveSelected, Boolean(selected && !pendingToggle), false,
  );
  const unsavedGuard = useUnsavedDialogGuard({
    dirty: draft.dirty,
    busy: pending === "save",
    onDiscard: draft.reset,
  });
  const beforeClose = useRef<(() => Promise<boolean>) | null>(null);
  beforeClose.current = () => new Promise<boolean>((resolve) => {
    unsavedGuard.requestDismiss(
      () => {
        draft.reset();
        resolve(true);
      },
      () => resolve(false),
    );
  });
  useEffect(() => {
    onBeforeCloseChange?.(draft.dirty ? () => beforeClose.current!() : null);
    return () => onBeforeCloseChange?.(null);
  }, [draft.dirty, onBeforeCloseChange]);
  useEffect(() => {
    if (editor?.expanded) setVisiblePanelId(editor.id);
    if (editor?.id && !selected) setEditor(null);
  }, [editor, selected]);

  function reportToast(tone: "success" | "error", message: string) {
    if (toast) toast({ tone, message, dedupeKey: `channel-instance:${feature.name}:${tone}` });
    else setFallbackToast({ tone, message });
  }

  async function apply(instance: Instance, checked?: boolean) {
    if (pending) return false;
    const saving = checked === undefined;
    setPending(saving ? "save" : { id: instance.id, checked });
    setFallbackToast(null);
    try {
      const result = saving
        ? await props.onSaveInstance(instance, channelValuesForSave(fields, draft.values))
        : await props.onToggleInstance(instance, checked);
      if (saving) draft.acknowledge();
      if (result?.applyIssue) reportToast("error", result.applyIssue);
      else if (saving) reportToast("success", t("settings.channels.savedSettings"));
      return true;
    } catch (err) {
      reportToast("error", (err as Error).message);
      return false;
    } finally {
      setPending(null);
    }
  }

  function saveSelected(): Promise<boolean> {
    return selected ? apply(selected) : Promise.resolve(false);
  }

  function toggleAdvanced(id: string) {
    if (editor?.id !== id && draft.dirty) {
      unsavedGuard.requestDismiss(() => {
        draft.reset();
        setEditor({ id, expanded: true });
      });
      return;
    }
    setEditor({ id, expanded: editor?.id !== id || !editor.expanded });
  }

  const form = selected && (
    <form noValidate onSubmit={event => event.preventDefault()}>
      <CredentialForm compact fields={fields} values={draft.values} disabled={pending === "save"}
        configuredFields={new Set(selected.configured_fields)} visibleSecrets={draft.visibleSecrets}
        onChange={(key, value) => draft.change({ [key]: value })} onToggleSecret={draft.toggleSecret} />
      <div className="mt-3 flex flex-wrap items-center justify-end gap-2">
        {draft.dirty && (
          <Button type="button" size="sm" variant="ghost" data-discard-edit="" disabled={!!pending}
            onClick={draft.reset}
            className="h-8 rounded-full px-3 text-[12px] font-medium text-muted-foreground hover:text-foreground">
            {t("settings.actions.discardChanges")}
          </Button>
        )}
        <Button type="button" size="sm" variant="secondary" disabled={!!pending} onClick={() => void saveSelected()}
          className="h-8 rounded-full bg-muted/70 px-3.5 text-[12px] font-semibold settings-hover">
          {pending === "save" && <LoadingRing className="mr-1.5 h-3.5 w-3.5" />}
          {t("settings.channels.saveSettings")}
        </Button>
      </div>
    </form>
  );

  return (
    <aside className={CHANNEL_SETUP_PANEL_CLASS_NAME}>
      {fallbackToast && <LocalToastViewport surface="catalog">
        <PersistentToast {...fallbackToast} secondaryAction={{
          label: t("common.dismiss"), run: () => setFallbackToast(null),
        }} />
      </LocalToastViewport>}
      <div className="pe-20">
        <ChannelLogo feature={feature} />
        <h3 className="sr-only">{localizedChannelDisplayName(feature, t)}</h3>
      </div>
      {!instances.some(row => row.runtime_error === feature.runtime_error) && (
        <ChannelRuntimeError message={feature.runtime_error} />
      )}
      <div className="mt-5 space-y-3">
        {instances.map(instance => {
          const { id, runtime_error: error } = instance;
          const name = instance.display_name?.trim() || instance.name?.trim() || id;
          const panelId = `${panelIdPrefix}-${id}`;
          const expanded = selected?.id === id && !!editor?.expanded;
          const visible = expanded || visiblePanelId === id;
          const toggling = pendingToggle?.id === id;
          const checked = toggling ? pendingToggle.checked : instance.enabled;
          const summary = customization.renderInstanceSummary ? customization.renderInstanceSummary(instance) : id;
          const action = customization.renderInstanceAction?.(instance);
          const overview = !!(summary || action);
          const details = !!error || overview;
          return (
            <article key={id} className={cn("overflow-hidden rounded-floating transition-colors",
              expanded ? "bg-background" : "bg-background/70")}>
              <div className="flex flex-wrap items-center gap-x-3 gap-y-1 px-3 py-3">
                <div className="flex min-w-0 flex-[1_1_12rem] items-center gap-3">
                  <ChannelInstanceAvatar feature={feature} avatar={instance.avatar_url} />
                  <span className="min-w-0 flex-1 truncate text-[13px] font-semibold text-foreground">{name}</span>
                  <ChannelInstanceStatusBadge instance={instance} labels={customization} />
                </div>
                <div className="ms-auto flex shrink-0 items-center gap-3">
                  {fields.length > 0 && <ChannelAdvancedButton open={expanded} panelId={panelId}
                    onClick={() => toggleAdvanced(id)} />}
                  {toggling && <LoadingRing className="h-3.5 w-3.5 text-muted-foreground" />}
                  <ToggleButton checked={checked} disabled={!!pending || (!instance.enabled && !instance.configured)}
                    ariaLabel={customization.toggleAriaLabel?.(instance) ?? t("settings.channels.toggleInstance", { name })}
                    label={t(checked ? "settings.values.on" : "settings.values.off")}
                    onChange={next => void apply(instance, next)} />
                </div>
              </div>
              {(details || fields.length > 0) && (
                <div className={cn("px-4", details || visible ? "pb-4 pt-1" : "py-0")}>
                  <ChannelRuntimeError message={error} className={overview || expanded ? "mb-3 mt-0" : "mt-0"} />
                  {overview && <section className={summary
                    ? "flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between" : "min-w-0"}>
                    {summary ? <p className="min-w-0 flex-1 truncate font-mono text-[11.5px] leading-6 text-muted-foreground">
                      {summary}
                    </p> : null}
                    {action}
                  </section>}
                  {fields.length > 0 && <DisclosureContent id={panelId} open={expanded}
                    onExitComplete={() => setVisiblePanelId(current => current === id ? null : current)}
                    className="text-[12px] leading-5 text-muted-foreground">
                    {selected?.id === id && (
                      <div hidden={!visible} className={cn(overview && "mt-3 border-t border-border/50 pt-3")}>
                        {form}
                      </div>
                    )}
                  </DisclosureContent>}
                </div>
              )}
            </article>
          );
        })}
      </div>
      {customization.footer}
      {unsavedGuard.confirmation}
    </aside>
  );
}

function ChannelInstanceStatusBadge({ instance, labels }: { instance: Instance; labels: ChannelInstancesPanelCustomization }) {
  const { t } = useTranslation();
  const { runtime_status: runtime, configured, enabled } = instance;
  const status = runtime === "failed" ? "invalid" : runtime === "running" ? "connected"
    : configured ? "configured" : "needs_setup";
  const label = runtime === "failed" ? t("settings.channels.runtimeFailed")
    : runtime === "starting" ? t("settings.channels.runtimeStarting")
    : runtime === "running" ? labels.configuredLabel ?? t("settings.channels.validation.connected")
    : enabled ? t("settings.channels.runtimeStopped")
    : configured ? t("settings.channels.instanceConfigured")
    : labels.needsSetupLabel ?? t("settings.channels.instanceNeedsSetup");
  return (
    <span className={cn(
      "inline-flex shrink-0 items-center rounded-full ps-2.5 pe-3 py-1 text-[11.5px] font-medium transition-colors duration-200",
      channelValidationStatusClass(status),
    )}>
      <BlurMorph contentKey={`${status}:${label}`} className="gap-1.5">
        {runtime === "starting" ? <LoadingRing className="h-3.5 w-3.5" /> : channelValidationStatusIcon(status)}
        <span>{label}</span>
      </BlurMorph>
    </span>
  );
}

function ChannelInstanceAvatar({ feature, avatar }: {
  feature: NanobotFeatureInfo;
  avatar: Instance["avatar_url"];
}) {
  const { logoUrl: brand, icon: Icon, initials, color } = channelUiPresentation(feature.name, feature.webui) ?? {};
  const { logoUrl, onLogoError, onLogoLoad } = useLogoFallback(brand ? [brand] : undefined);
  const [failed, setFailed] = useState(false);
  useEffect(() => setFailed(false), [avatar]);
  const remote = !failed && avatar?.trim();
  const src = remote || logoUrl;
  return (
    <span className="grid h-11 w-11 shrink-0 place-items-center overflow-hidden rounded-full bg-background text-[10px] font-bold"
      style={{ color: color ?? "#3370FF" }} aria-hidden>
      {src ? <img src={src} alt="" decoding="async" loading="lazy"
        className={remote ? "h-full w-full object-cover" : "h-6 w-6 object-contain"}
        onLoad={remote ? undefined : onLogoLoad}
        onError={remote ? () => setFailed(true) : onLogoError} />
        : Icon ? <Icon className="h-5 w-5" /> : initials ?? feature.display_name.slice(0, 2).toUpperCase()}
    </span>
  );
}
