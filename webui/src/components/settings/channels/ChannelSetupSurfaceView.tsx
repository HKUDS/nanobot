import { useEffect, useRef, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { Check, Clipboard } from "@/icons";
import {
  AlertDialog, AlertDialogCancel, AlertDialogContent, AlertDialogDescription,
  AlertDialogFooter, AlertDialogHeader, AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import { DisclosureContent } from "@/components/ui/disclosure";
import { LoadingRing } from "@/components/ui/loading-ring";
import { BlurMorph, MorphCopyIcon } from "@/components/ui/motion-primitives";
import { ToggleButton } from "@/components/ui/toggle-button";
import type { ChannelConfigField, ChannelProviderPreset, ChannelSetupPresentation } from "@/channel-plugins/catalog";
import type { ChannelValidationPayload, NanobotFeatureInfo } from "@/lib/types";
import { cn } from "@/lib/utils";
import { ChannelFieldGroups } from "./ChannelCredentialFields";
import { ChannelRuntimeError } from "./ChannelIdentity";
import { ChannelAdvancedButton, ChannelProviderPresets, ChannelSetupActions, useChannelCopy } from "./ChannelSetupParts";
import { ChannelValidationProgress } from "./ChannelValidationProgress";

interface ChannelSetupSurfaceViewProps {
  header: ReactNode;
  feature: NanobotFeatureInfo;
  setup: ChannelSetupPresentation;
  primaryFields: ChannelConfigField[];
  advancedFields: ChannelConfigField[];
  savedSecretFields: ChannelConfigField[];
  availablePresets: ChannelProviderPreset[];
  configuredFields: Set<string>;
  fieldValues: Record<string, string>;
  visibleSecrets: Record<string, boolean>;
  clearedSecrets: Set<string>;
  fieldErrors: Record<string, string>;
  actionPending: boolean;
  pendingSecrets: boolean;
  savingSecret?: string;
  onSaveSecret: (key: string) => void;
  enabled: boolean;
  autoSaving: boolean;
  autoSaveState: "idle" | "saved";
  advancedOpen: boolean;
  advancedPanelId: string;
  validation: ChannelValidationPayload | null;
  validating: boolean;
  notice: string | null;
  connectFlow?: ReactNode;
  onAdvancedOpenChange: (open: boolean) => void;
  onChangeField: (key: string, value: string) => void;
  onToggleSecret: (key: string) => void;
  onClearSecret: (key: string, clear: boolean) => void;
  onConfirmClearSecrets?: () => void | Promise<void>;
  onApplyPreset: (preset: ChannelProviderPreset) => void;
  onSubmit: () => void;
  onCheckConnection: () => void;
  onToggleEnabled: (enabled: boolean) => void;
  onCopyCommand: () => void | Promise<boolean>;
  onNotice: (notice: string | null) => void;
}

export function ChannelSetupSurfaceView(props: ChannelSetupSurfaceViewProps) {
  const { feature, setup, advancedOpen, advancedPanelId, advancedFields, savedSecretFields, availablePresets,
    fieldValues, fieldErrors, clearedSecrets, enabled, actionPending, notice, validation, validating } = props;
  const { t } = useTranslation();
  const lastNotice = useRef(notice);
  if (notice) lastNotice.current = notice;
  const { copied, markCopied } = useChannelCopy();
  const [confirmRemoveOpen, setConfirmRemoveOpen] = useState(false);
  const [advancedVisible, setAdvancedVisible] = useState(advancedOpen);
  useEffect(() => {
    if (advancedOpen) setAdvancedVisible(true);
  }, [advancedOpen]);
  const hidden = !advancedOpen && !advancedVisible;
  const saveStatus = props.autoSaving ? "saving" : props.autoSaveState;
  const mode = setup.mode ?? "credentials";
  const credentials = mode === "credentials";
  const connect = mode === "connect";
  const manual = connect && advancedOpen;
  const verify = credentials && feature.setup?.verifies_connection;
  const saveAndEnable = manual && !enabled && advancedFields.some(field => !field.optional);
  const showActions = credentials || manual || (connect && (feature.configured || enabled));
  const enableLabel = t("settings.channels.enable");
  const toggleDisabled = actionPending || (!enabled && (props.pendingSecrets || clearedSecrets.size > 0));
  const visible = (field: ChannelConfigField) =>
    !!fieldErrors[field.key] || !field.visibleWhen || field.visibleWhen(fieldValues);
  const primary = props.primaryFields.filter(visible);
  const advanced = advancedFields.filter(visible);
  const hasAdvanced = advancedFields.length > 0 || savedSecretFields.length > 0;
  const savedSecrets = savedSecretFields.filter(field => !fieldValues[field.key]?.trim());
  const pendingRemoval = savedSecrets.filter(field => clearedSecrets.has(field.key));
  const inlineActions = credentials && primary.length === 1 && !advancedOpen && !setup.presets?.length && !setup.actions?.length;
  const formProps = {
    sectionLabels: setup.sectionLabels,
    values: fieldValues,
    configuredFields: props.configuredFields,
    visibleSecrets: props.visibleSecrets,
    onChange: props.onChangeField,
    onToggleSecret: props.onToggleSecret,
    onSaveSecret: props.onSaveSecret,
    savingSecret: props.savingSecret,
    errors: fieldErrors,
    clearedSecrets,
    disabled: actionPending,
  };
  const commandButton = {
    type: "button", size: "sm", variant: "secondary",
    className: "h-8 rounded-full px-3.5 text-[12px] font-semibold",
  } as const;

  return (
    <form noValidate className="flex flex-col gap-4" onSubmit={event => {
      event.preventDefault();
      if (credentials || manual) props.onSubmit();
    }}>
      <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 pe-20">
        {props.header}
        <div className="ms-auto flex min-h-8 items-center gap-2">
          <span role="status" aria-live="polite" aria-atomic="true" className={cn(
            "inline-flex items-center gap-1.5 text-[11px] leading-4 text-muted-foreground",
            saveStatus === "idle" && "sr-only",
          )}>
            <BlurMorph contentKey={saveStatus} className="gap-1.5">
              {saveStatus === "saving" && <>
                <LoadingRing className="h-3 w-3" />
                {t("settings.actions.saving")}
              </>}
              {saveStatus === "saved" && <>
                <Check className="h-3 w-3 text-emerald-600 dark:text-emerald-400" aria-hidden />
                {t("settings.channels.savedSettings")}
              </>}
            </BlurMorph>
          </span>
          {hasAdvanced && <ChannelAdvancedButton open={advancedOpen} panelId={advancedPanelId}
            onClick={() => props.onAdvancedOpenChange(!advancedOpen)} />}
        </div>
      </div>
      <ChannelRuntimeError message={feature.runtime_error} />
      {setup.privacyNotice && <p className="text-pretty text-sm leading-relaxed text-muted-foreground">
        {setup.privacyNotice}
      </p>}
      <div className="flex flex-wrap items-center gap-4">
        <section className={cn("min-w-0", inlineActions ? "flex-[1_1_20rem]" : "w-full")}>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex max-w-full flex-wrap justify-end gap-2">
              {mode === "webui" && (
                <span className="inline-flex items-center gap-1 rounded-full bg-emerald-500/10 ps-2.5 pe-3 py-1 text-[11.5px] font-medium text-emerald-700 dark:text-emerald-200">
                  <Check className="h-3.5 w-3.5" aria-hidden />
                  {t("settings.channels.managedByWebui")}
                </span>
              )}
            </div>
          </div>
          <ChannelSetupActions feature={feature} setup={setup} onNotice={props.onNotice} />
          {connect && (props.connectFlow || <>
            <div className="mt-3 flex flex-wrap justify-end gap-2">
              <Button {...commandButton} className={cn(commandButton.className, "bg-background/80 settings-hover")}
                onClick={() => props.onNotice(t("settings.channels.connectPreview"))}>
                {setup.primaryActionLabel ?? t("settings.channels.connect")}
              </Button>
              {setup.command && <Button {...commandButton} onClick={async () => {
                if (await props.onCopyCommand() !== false) markCopied("command");
              }}>
                <MorphCopyIcon copied={!!copied} icon={Clipboard} className="mr-1.5 h-3.5 w-3.5" />
                {t("common.copyCommand")}
              </Button>}
            </div>
            {setup.command && (
              <code className="mt-3 block rounded-control border border-border/50 bg-muted/45 px-2.5 py-2 font-mono text-[11px] leading-5 text-foreground">
                {setup.command}
              </code>
            )}
          </>)}
          {credentials && availablePresets.length > 0 && <div className="mb-3">
            <ChannelProviderPresets presets={availablePresets} onApply={props.onApplyPreset}
              label={setup.presetLabel} disabled={actionPending} />
          </div>}
          {credentials && primary.length > 0 && (
            <ChannelFieldGroups {...formProps} fields={primary} requirements={setup.requirements ?? []} />
          )}
        </section>
        {hasAdvanced && (
          <div className={cn("min-w-0 w-full", hidden && "order-last -mt-4")}>
            <DisclosureContent id={advancedPanelId} open={advancedOpen} onExitComplete={() => setAdvancedVisible(false)}
              className="text-[12px] leading-5 text-muted-foreground">
              <div hidden={hidden} className="space-y-3">
                <div className="space-y-2">
                  {savedSecrets.map(({ key, label }) => {
                    const cleared = clearedSecrets.has(key);
                    return (
                      <div key={key} className="flex min-h-9 flex-wrap items-center justify-between gap-x-4 gap-y-1">
                        <span>{label}</span>
                        <button type="button" className="min-h-8 text-[12px] hover:text-foreground"
                          disabled={actionPending} onClick={() => props.onClearSecret(key, !cleared)}>
                          {t(cleared ? "settings.channels.keepSavedSecret" : "settings.channels.removeSavedSecret")}
                        </button>
                      </div>
                    );
                  })}
                  {pendingRemoval.length > 0 && props.onConfirmClearSecrets && (
                    <div className="flex justify-end pt-1">
                      <Button type="button" size="sm" variant="destructive" disabled={actionPending}
                        className="h-8 rounded-full px-3 text-[12px] font-semibold" onClick={() => setConfirmRemoveOpen(true)}>
                        {t("settings.channels.applySecretRemoval")}
                      </Button>
                    </div>
                  )}
                </div>
                {advanced.length > 0 && <div>
                  <ChannelFieldGroups {...formProps} fields={advanced} requirements={[]} />
                </div>}
              </div>
            </DisclosureContent>
          </div>
        )}
        {showActions && (
          <div className="ms-auto flex min-h-10 flex-wrap items-center justify-end gap-x-3 gap-y-2 sm:min-h-9">
            {(verify || saveAndEnable) && <Button size="sm" variant="secondary" disabled={verify ? actionPending : toggleDisabled}
              className="h-10 rounded-full px-4 text-[12px] font-semibold sm:h-9"
              type={verify ? "button" : "submit"} onClick={verify ? () => props.onCheckConnection() : undefined}>
              {t(verify ? "settings.channels.checkConnection" : "settings.channels.saveAndEnable")}
            </Button>}
            <label className={cn(
              "inline-flex select-none items-center gap-2 text-[12.5px] font-medium",
              toggleDisabled ? "cursor-not-allowed text-muted-foreground" : "cursor-pointer text-foreground",
            )}>
              <span>{enabled ? t("settings.nanobotFeatures.enabled") : enableLabel}</span>
              <ToggleButton checked={enabled} disabled={toggleDisabled} label={enableLabel} onChange={props.onToggleEnabled} />
            </label>
          </div>
        )}
      </div>
      {verify && (validation || validating) && <div>
        <ChannelValidationProgress validation={validation} validating={validating} feature={feature} />
      </div>}
      <p role="status" aria-live="polite" className={cn(
        "text-[12px] leading-5 text-muted-foreground",
        !notice && (lastNotice.current ? "invisible" : "sr-only"),
      )}>
        {notice ?? lastNotice.current ?? ""}
      </p>
      <AlertDialog open={confirmRemoveOpen} onOpenChange={setConfirmRemoveOpen}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{t("settings.channels.confirmRemoveSecretTitle")}</AlertDialogTitle>
            <AlertDialogDescription>
              {t("settings.channels.confirmRemoveSecretDescription", { fields: pendingRemoval.map(field => field.label).join(", ") })}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={actionPending}>{t("settings.actions.cancel")}</AlertDialogCancel>
            <Button type="button" variant="destructive" disabled={actionPending} onClick={() => {
              setConfirmRemoveOpen(false);
              void props.onConfirmClearSecrets?.();
            }}>
              {t("settings.channels.confirmRemoveSecretAction")}
            </Button>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </form>
  );
}
