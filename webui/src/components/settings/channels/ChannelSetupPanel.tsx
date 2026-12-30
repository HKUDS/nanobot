import { Suspense, useEffect, useId, useRef, useState, type ReactNode } from "react";
import { Download } from "@/icons";
import { useTranslation } from "react-i18next";

import { channelUiContribution } from "@/channel-plugins/registry";
import type { ChannelPluginPanelProps, ChannelUiContribution } from "@/channel-plugins/types";
import type { ChannelConfigField, ChannelProviderPreset, ChannelSetupPresentation } from "@/channel-plugins/catalog";
import { useEditCompletion } from "@/components/settings/shared/useEditCompletion";
import { useUnsavedDialogGuard } from "@/components/settings/shared/useUnsavedDialogGuard";
import { Button } from "@/components/ui/button";
import { LoadingRing } from "@/components/ui/loading-ring";
import { configureChannel, disableNanobotFeature, validateChannel } from "@/lib/api";
import { copyTextToClipboard } from "@/lib/clipboard";
import type { ChannelValidationPayload } from "@/lib/types";
import { cn } from "@/lib/utils";
import { useClient } from "@/providers/ClientProvider";
import { channelApplyIssue } from "./channelApplyIssue";
import { channelRequirementErrors, channelServerValidationErrors, focusFirstChannelFieldError } from "./ChannelCredentialFields";
import {
  ChannelLogo, ChannelRuntimeError, CHANNEL_SETUP_PANEL_CLASS_NAME, channelSetup, localizedChannelDisplayName,
} from "./ChannelIdentity";
import { ChannelInstancesPanel } from "./ChannelInstancesPanel";
import { ChannelSetupSurfaceView } from "./ChannelSetupSurfaceView";
import { channelValuesForSubmit, defaultChannelFieldValues } from "./CredentialForm";
import { useChannelDraft } from "./useChannelDraft";
import { channelValidationMessage } from "./validationMessages";

function requiredFields(setup: ChannelSetupPresentation) {
  const keys = new Set(setup.requirements?.flatMap((requirement) => requirement.alternatives.flat()));
  return (field: ChannelConfigField) => !field.optional || keys.has(field.key);
}

export function ChannelSetupPanel(props: ChannelPluginPanelProps) {
  const { feature, connectRequestId = 0, actionKey, onAction } = props;
  const { t, i18n } = useTranslation();
  const contribution = channelUiContribution(feature.name, feature.webui);
  const PluginPanel = contribution?.Panel;
  if (feature.installed && PluginPanel) {
    return (
      <Suspense fallback={<ChannelPluginLoading />}>
        <PluginPanel {...props} connectRequestId={connectRequestId} />
      </Suspense>
    );
  }
  if (feature.installed && feature.instances !== undefined) {
    return <ChannelInstancesPanel feature={feature}
      onFeaturesUpdate={props.onFeaturesUpdate} onBeforeCloseChange={props.onBeforeCloseChange} />;
  }

  const displayName = localizedChannelDisplayName(feature, t);
  const setup = channelSetup(feature, i18n.resolvedLanguage ?? i18n.language);
  const header = (
    <div className="flex min-w-0 items-center gap-3">
      <ChannelLogo feature={feature} />
      <h3 className="text-ui-heading">{displayName}</h3>
    </div>
  );
  if (feature.installed) {
    return (
      <aside className={CHANNEL_SETUP_PANEL_CLASS_NAME}>
        <ChannelSetupSurface key={feature.name} {...props} header={header} setup={setup}
          connectRequestId={connectRequestId} ConnectFlow={contribution?.ConnectFlow} />
      </aside>
    );
  }

  const previewFields = [...(setup.fields ?? []), ...(setup.manualFields ?? [])].filter(requiredFields(setup));
  const installing = actionKey === `enable:${feature.name}` || actionKey === `install:${feature.name}`;
  return (
    <aside className={CHANNEL_SETUP_PANEL_CLASS_NAME}>
      <div className="flex flex-col gap-4">
        <div className="pe-20">{header}</div>
        <ChannelRuntimeError message={feature.runtime_error} className="mt-0" />
        <p className="text-pretty text-[13px] leading-5 text-muted-foreground">
          {t("settings.channels.installDependenciesHint", {
            name: displayName,
            defaultValue: "Install required dependencies to configure and connect {{name}}.",
          })}
        </p>
        {setup.privacyNotice && (
          <p className="text-pretty text-[13px] leading-5 text-muted-foreground">{setup.privacyNotice}</p>
        )}
        {previewFields.length > 0 && (
          <section className="space-y-2">
            <h4 className="text-[12px] font-medium text-muted-foreground">
              {t("settings.channels.requiredSetup", "Required setup")}
            </h4>
            <ul className="space-y-1.5 rounded-control border border-border/50 bg-background/60 p-3">
              {previewFields.map((field) => (
                <li key={field.key} className="space-y-0.5 text-[13px]">
                  <div className="flex items-baseline justify-between gap-3">
                    <span className="font-medium text-foreground">{field.label}</span>
                    {field.placeholder && (
                      <span className="truncate text-[12px] text-muted-foreground">{field.placeholder}</span>
                    )}
                  </div>
                  {field.description && (
                    <p className="text-pretty text-[12px] leading-4 text-muted-foreground">{field.description}</p>
                  )}
                </li>
              ))}
            </ul>
          </section>
        )}
        {feature.dependencies?.length ? (
          <details className="text-[12px]">
            <summary className="cursor-pointer rounded py-2 font-medium text-muted-foreground hover:text-foreground">
              {t("settings.channels.requiredPackages", "Packages to install")} ({feature.dependencies.length})
            </summary>
            <ul dir="ltr" className="space-y-1 rounded-control bg-muted/50 p-3 [overflow-wrap:anywhere]">
              {feature.dependencies.map(pkg => <li key={pkg}><code className="select-text">{pkg}</code></li>)}
            </ul>
          </details>
        ) : null}
        {feature.install_supported ? (
          <div className="flex justify-end">
            <Button type="button" size="sm" disabled={Boolean(actionKey)}
              onClick={() => onAction("enable", feature.name, { installOnly: true, confirmed: true })}
              className="h-9 rounded-full px-4 text-[13px] font-semibold">
              {installing ? <LoadingRing className="mr-1.5 h-3.5 w-3.5" /> : <Download className="mr-1.5 h-3.5 w-3.5" aria-hidden />}
              {t("settings.channels.installDependencies", "Install dependencies")}
            </Button>
          </div>
        ) : (
          <p className="rounded-control border border-border/50 bg-muted/40 px-3 py-2 text-pretty text-[12px] leading-5 text-muted-foreground">
            {t("settings.channels.manualInstallHint",
              "Automatic installation is not available in this environment. Install the required packages manually, then restart nanobot.")}
          </p>
        )}
      </div>
    </aside>
  );
}

type Action = "enable" | "disable" | "check" | "clear";
type SurfaceProps = ChannelPluginPanelProps & {
  header: ReactNode;
  setup: ChannelSetupPresentation;
  ConnectFlow: ChannelUiContribution["ConnectFlow"];
};

function ChannelSetupSurface({
  header, token, feature, setup, connectRequestId, ConnectFlow, onFeaturesUpdate, onBeforeCloseChange,
}: SurfaceProps) {
  const { client } = useClient();
  const { t } = useTranslation();
  const [notice, setNotice] = useState<string | null>(null);
  const [action, setAction] = useState<Action | { secret: string } | null>(null);
  const [secrets, setSecrets] = useState<Record<string, string>>({});
  const [autoSaving, setAutoSaving] = useState(false);
  const [autoSaveState, setAutoSaveState] = useState<"idle" | "saved">("idle");
  const [validation, setValidation] = useState<ChannelValidationPayload | null>(null);
  const [clearedSecrets, setClearedSecrets] = useState<Set<string>>(() => new Set());
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({});
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const advancedPanelId = useId();
  const mode = setup.mode ?? "credentials";
  const fields = setup.fields ?? [];
  const manualFields = setup.manualFields ?? [];
  const editable = mode === "credentials" ? fields : mode === "connect" ? manualFields : [];
  // Only ordinary fields participate in the blur/close queue, including its revision signature.
  const ordinary = editable.filter(field => !field.secret);
  const draft = useChannelDraft(feature.name, ordinary, feature.config_values);
  const { touched, dirty } = draft;
  const edits = useEditCompletion({ values: draft.values, touched: [...touched] }, dirty, saveDraft, true, feature.name);
  const values = { ...draft.values, ...secrets };
  const pendingSecrets = Object.values(secrets).some(value => value.trim());
  const savingSecret = action && typeof action === "object" ? action.secret : undefined;
  const guard = useUnsavedDialogGuard({ dirty: pendingSecrets, busy: !!savingSecret, onDiscard: () => setSecrets({}) });
  const beforeClose = useRef<() => Promise<boolean>>(edits.commit);
  beforeClose.current = async () => {
    if (!await edits.commit()) return false;
    return new Promise(resolve => guard.requestDismiss(() => resolve(true), () => resolve(false)));
  };
  useEffect(() => {
    onBeforeCloseChange?.(dirty || pendingSecrets ? () => beforeClose.current() : null);
    return () => onBeforeCloseChange?.(null);
  }, [dirty, pendingSecrets, onBeforeCloseChange]);
  const configuredFields = new Set(feature.configured_fields);
  const required = requiredFields(setup);
  const primaryFields = fields.filter((field) => required(field) || field.primaryWhen?.(values));
  const advancedFields = mode === "connect" ? manualFields : fields.filter((field) => !primaryFields.includes(field));
  const presetValues = useRef<Record<string, string>>({});
  const draftSave = useRef<Promise<boolean> | null>(null);
  const writing = useRef(false);

  useEffect(() => {
    if (autoSaveState !== "saved") return;
    const timeout = window.setTimeout(() => setAutoSaveState("idle"), 1500);
    return () => window.clearTimeout(timeout);
  }, [autoSaveState]);

  function setSecretCleared(key: string, clear: boolean) {
    setClearedSecrets((current) => {
      const next = new Set(current);
      if (clear) next.add(key);
      else next.delete(key);
      return next;
    });
    setAutoSaveState("idle");
  }

  function changeField(key: string, value: string) {
    delete presetValues.current[key];
    if (editable.some(field => field.key === key && field.secret)) {
      setSecrets(current => ({ ...current, [key]: value }));
      if (!value) draft.hideSecret(key);
    } else draft.change({ [key]: value });
    setSecretCleared(key, false);
    clearFieldError(key);
  }

  function clearFieldError(key: string) {
    setFieldErrors(current => {
      if (!(key in current)) return current;
      const next = { ...current };
      delete next[key];
      return next;
    });
  }

  function applyPreset(preset: ChannelProviderPreset) {
    edits.complete();
    const defaults = defaultChannelFieldValues(ordinary);
    const patch = Object.fromEntries(Object.entries(preset.values).filter(([key]) => {
      if (!(key in defaults)) return false;
      const current = values[key]?.trim();
      return !current || current === defaults[key]?.trim() || current === presetValues.current[key]?.trim();
    }));
    if (!Object.keys(patch).length) return;
    presetValues.current = { ...presetValues.current, ...patch };
    draft.change(patch);
    setAutoSaveState("idle");
  }

  async function saveDraft(): Promise<boolean> {
    if (writing.current || action) return false;
    if (!dirty) return true;
    const patch = channelValuesForSubmit(ordinary, draft.values, touched);
    if (!Object.keys(patch).length) return true;
    setAutoSaving(true);
    setAutoSaveState("idle");
    setNotice(null);
    const request = configureChannel(client, feature.name, patch).then(({ nanobot_features }) => {
      draft.acknowledge();
      if (!writing.current) {
        setAutoSaveState("saved");
        if (nanobot_features) onFeaturesUpdate(nanobot_features);
      }
      return true;
    }).catch((error: Error) => {
      if (!writing.current) setNotice(error.message);
      return false;
    });
    draftSave.current = request;
    try {
      return await request;
    } finally {
      draftSave.current = null;
      setAutoSaving(false);
    }
  }

  const requiredMessage = t("settings.channels.fieldRequired", "Required to complete setup.");
  function showErrors(errors: Record<string, string>, message?: string) {
    setFieldErrors(errors);
    if (advancedFields.some((field) => errors[field.key])) setAdvancedOpen(true);
    setNotice(message ?? t("settings.channels.validationFailed", "Check the required setup before enabling."));
    focusFirstChannelFieldError(errors);
  }

  async function saveSecret(key: string) {
    const value = secrets[key];
    if (action || !value?.trim()) return;
    setAction({ secret: key });
    clearFieldError(key);
    try {
      if (!await edits.commit()) return;
      const { nanobot_features } = await configureChannel(client, feature.name, { [key]: value });
      setSecrets(current => current[key] === value ? { ...current, [key]: "" } : current);
      draft.hideSecret(key);
      if (nanobot_features) onFeaturesUpdate(nanobot_features);
      setAutoSaveState("saved");
    } catch (error) {
      setFieldErrors(current => ({ ...current, [key]: (error as Error).message }));
    } finally {
      setAction(null);
    }
  }

  async function run(next: Action) {
    if (action || writing.current || (next === "clear" && !clearedSecrets.size)) return;
    if (next === "enable") {
      if (pendingSecrets || clearedSecrets.size) return;
      const errors = channelRequirementErrors(editable, setup.requirements ?? [], values,
        configuredFields, clearedSecrets, requiredMessage);
      if (Object.keys(errors).length) return showErrors(errors);
    }
    setAction(next);
    setNotice(null);
    writing.current = next !== "check";
    if (next === "check") setValidation(null);
    try {
      // Explicit mutations own the result even if blur already started a save.
      if (writing.current && draftSave.current) await draftSave.current;
      if (next === "disable") {
        onFeaturesUpdate(await disableNanobotFeature(client, feature.name));
        return;
      }
      const patch = next === "clear"
        ? Object.fromEntries([...clearedSecrets].map((key) => [key, null]))
        : next === "check" ? channelValuesForSubmit(editable, values, touched, clearedSecrets)
        : channelValuesForSubmit(ordinary, draft.values, touched);
      if (next !== "clear") {
        const result = await validateChannel(client, feature.name, patch);
        setValidation(result);
        const text = result.checks.find((check) => check.status === "fail")?.message ?? result.message;
        const message = text ? channelValidationMessage(text, t) : undefined;
        if (next === "check") {
          const runtimeError = feature.runtime_error && channelValidationMessage(feature.runtime_error, t);
          setNotice(result.status !== "connected" && message && message !== runtimeError ? message : null);
          return;
        }
        if (!result.can_enable) {
          return showErrors(channelServerValidationErrors(editable, result.missing_fields, requiredMessage), message);
        }
      }
      const { nanobot_features } = await configureChannel(client, feature.name, patch,
        next === "enable" ? { enable: true } : undefined);
      if (next === "enable") draft.acknowledge();
      setClearedSecrets((current) => current === clearedSecrets ? new Set() : current);
      if (nanobot_features) onFeaturesUpdate(nanobot_features);
      if (next === "clear" || channelApplyIssue(nanobot_features)) setAutoSaveState("saved");
      else setNotice(t("settings.channels.checkedAndEnabled", "Checked and enabled."));
    } catch (err) {
      setNotice((err as Error).message);
    } finally {
      writing.current = false;
      setAction(null);
    }
  }

  async function copyCommand() {
    if (!setup.command) return false;
    const ok = await copyTextToClipboard(setup.command);
    setNotice(ok ? t("settings.channels.commandCopied", "Command copied.")
      : t("settings.channels.commandCopyFailed", "Could not copy command."));
    return ok;
  }

  return <div onChangeCapture={edits.onChangeCapture} onFocusCapture={edits.onFocusCapture}
    onBlurCapture={edits.onBlurCapture}><ChannelSetupSurfaceView
    header={header} feature={feature} setup={setup}
    primaryFields={primaryFields} advancedFields={advancedFields}
    savedSecretFields={editable.filter((field) => field.secret && configuredFields.has(field.key))}
    availablePresets={feature.configured ? [] : setup.presets ?? []} configuredFields={configuredFields}
    fieldValues={values} visibleSecrets={draft.visibleSecrets} clearedSecrets={clearedSecrets} fieldErrors={fieldErrors}
    actionPending={!!action} enabled={action === "enable" || (action !== "disable" && feature.enabled)}
    savingSecret={savingSecret} onSaveSecret={saveSecret} pendingSecrets={pendingSecrets}
    autoSaving={autoSaving} autoSaveState={pendingSecrets ? "idle" : autoSaveState} notice={notice}
    advancedOpen={advancedOpen} advancedPanelId={advancedPanelId}
    validation={validation} validating={action === "check" || action === "enable"}
    onAdvancedOpenChange={async (open) => {
      if (open || !edits.needsCompletion() || await edits.commit()) setAdvancedOpen(open);
    }}
    onChangeField={changeField} onToggleSecret={draft.toggleSecret} onClearSecret={setSecretCleared}
    onConfirmClearSecrets={() => run("clear")} onApplyPreset={applyPreset}
    onSubmit={() => run("enable")} onCheckConnection={() => run("check")}
    onToggleEnabled={(next) => run(next ? "enable" : "disable")}
    onCopyCommand={copyCommand} onNotice={setNotice}
    connectFlow={mode === "connect" && ConnectFlow ? <Suspense fallback={<ChannelPluginLoading compact />}>
      <ConnectFlow token={token} feature={feature}
        idleLabel={setup.primaryActionLabel ?? t("settings.channels.connect", "Connect")}
        connectRequestId={connectRequestId} manualOpen={advancedOpen}
        onOpenAdvanced={() => setAdvancedOpen(true)}
        onFeaturesUpdate={onFeaturesUpdate} />
    </Suspense> : undefined}
  />{guard.confirmation}</div>;
}

function ChannelPluginLoading({ compact = false }: { compact?: boolean }) {
  const { t } = useTranslation();
  return (
    <div role="status" className={cn(
      "flex items-center justify-center gap-2 text-sm text-muted-foreground",
      compact ? "min-h-12" : `${CHANNEL_SETUP_PANEL_CLASS_NAME} min-h-48`,
    )}>
      <LoadingRing className="h-4 w-4" />
      {t("settings.status.loading")}
    </div>
  );
}
