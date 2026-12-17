import { useEffect, useRef, useState, type ReactNode } from "react";
import { LoadingRing } from "@/components/ui/loading-ring";
import { Check, ChevronDown, Clipboard } from "@/icons";
import { useTranslation } from "react-i18next";

import {
  AlertDialog,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { DisclosureContent } from "@/components/ui/disclosure";
import { BlurMorph, MorphCopyIcon } from "@/components/ui/motion-primitives";
import { ToggleButton } from "@/components/ui/toggle-button";
import type { ChannelConfigField, ChannelProviderPreset, ChannelSetupPresentation } from "@/channel-plugins/catalog";
import { ChannelFieldGroups } from "./ChannelCredentialFields";
import { ChannelRuntimeError } from "./ChannelIdentity";
import { ChannelProviderPresets, ChannelSetupActions } from "./ChannelSetupParts";
import { ChannelValidationProgress } from "./ChannelValidationProgress";
import { Button } from "@/components/ui/button";
import type { ChannelValidationPayload, NanobotFeatureInfo } from "@/lib/types";
import { cn } from "@/lib/utils";

export interface ChannelSetupSurfaceViewProps {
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

export function ChannelSetupSurfaceView({
  header, feature, setup, primaryFields, advancedFields, savedSecretFields, availablePresets,
  configuredFields, fieldValues, visibleSecrets, clearedSecrets, fieldErrors, actionPending,
  enabled, autoSaving, autoSaveState, advancedOpen, advancedPanelId, validation, validating,
  notice, connectFlow, onAdvancedOpenChange,
  onChangeField: setFieldValue, onToggleSecret: toggleSecret,
  onClearSecret: setSecretCleared, onConfirmClearSecrets, onApplyPreset: applyPreset, onSubmit: saveCredentialSettings,
  onCheckConnection: checkCurrentSettings, onToggleEnabled: toggleEnabled,
  onCopyCommand: copyCommand, onNotice: setNotice,
}: ChannelSetupSurfaceViewProps) {
  const { t } = useTranslation();
  const tx = (key: string, fallback: string) => t(key, { defaultValue: fallback });
  const mode = setup.mode ?? "credentials";
  // Keep feedback's footprint so blur-save updates cannot move the close target mid-click.
  const lastNotice = useRef(notice);
  if (notice) lastNotice.current = notice;
  const [advancedVisible, setAdvancedVisible] = useState(advancedOpen);
  const [commandCopied, setCommandCopied] = useState(false);
  const [confirmRemoveOpen, setConfirmRemoveOpen] = useState(false);
  const copyTimer = useRef<number | null>(null);
  useEffect(() => {
    if (advancedOpen) setAdvancedVisible(true);
  }, [advancedOpen]);
  useEffect(() => () => {
    if (copyTimer.current != null) window.clearTimeout(copyTimer.current);
  }, []);
  const handleCopyCommand = () => {
    void Promise.resolve(copyCommand()).then((ok) => {
      if (ok === false) return;
      setCommandCopied(true);
      if (copyTimer.current != null) window.clearTimeout(copyTimer.current);
      copyTimer.current = window.setTimeout(() => setCommandCopied(false), 1600);
    });
  };
  const isFieldVisible = (field: ChannelConfigField) =>
    Boolean(fieldErrors[field.key]) || !field.visibleWhen || field.visibleWhen(fieldValues);
  const visiblePrimaryFields = primaryFields.filter(isFieldVisible);
  const visibleAdvancedFields = advancedFields.filter(isFieldVisible);
  const hasAdvanced = advancedFields.length > 0 || savedSecretFields.length > 0;
  const pendingClearedSecrets = savedSecretFields.filter(
    (field) => clearedSecrets.has(field.key) && !(fieldValues[field.key] ?? "").trim(),
  );
  const hasRequiredManualFields = mode === "connect" && advancedFields.some((field) => !field.optional);
  const showConnectActions = mode === "connect" && (feature.configured || enabled || advancedOpen);
  const advancedFormProps = {
    fields: visibleAdvancedFields,
    values: fieldValues,
    configuredFields,
    visibleSecrets,
    onChange: setFieldValue,
    onToggleSecret: toggleSecret,
    errors: fieldErrors,
    clearedSecrets,
    disabled: actionPending,
  };
  const inlineActions = mode === "credentials" && visiblePrimaryFields.length === 1
    && !advancedOpen && !setup.presets?.length && !setup.actions?.length;
  const credentialActions = mode === "credentials" || showConnectActions ? (
    <div className="ms-auto flex min-h-10 flex-wrap items-center justify-end gap-x-3 gap-y-2 sm:min-h-9">
      {mode === "credentials" && feature.setup?.verifies_connection ? (
        <Button
          type="button"
          size="sm"
          variant="secondary"
          className="h-10 rounded-full px-4 text-[12px] font-semibold sm:h-9"
          onClick={() => void checkCurrentSettings()}
          disabled={actionPending}
        >
          {tx("settings.channels.checkConnection", "Check connection")}
        </Button>
      ) : null}
      {mode === "connect" && advancedOpen && !enabled && hasRequiredManualFields ? (
        <Button
          type="submit"
          size="sm"
          variant="secondary"
          className="h-10 rounded-full px-4 text-[12px] font-semibold sm:h-9"
          disabled={actionPending}
        >
          {tx("settings.channels.saveAndEnable", "Save & Enable")}
        </Button>
      ) : null}
      <label className={cn(
        "inline-flex select-none items-center gap-2 text-[12.5px] font-medium",
        actionPending ? "cursor-not-allowed text-muted-foreground" : "cursor-pointer text-foreground",
      )}>
        <span>
          {enabled
            ? tx("settings.nanobotFeatures.enabled", "Enabled")
            : tx("settings.channels.enable", "Enable channel")}
        </span>
        <ToggleButton checked={enabled} disabled={actionPending}
          label={tx("settings.channels.enable", "Enable channel")}
          onChange={(next) => void toggleEnabled(next)} />
      </label>
    </div>
  ) : null;

  return (
    <form
      noValidate
      className="flex flex-col gap-4"
      onSubmit={(event) => {
        event.preventDefault();
        if (mode === "credentials" || (mode === "connect" && advancedOpen)) {
          void saveCredentialSettings();
        }
      }}
    >
      <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 pe-20">
        {header}
        <div className="ms-auto flex min-h-8 items-center gap-2">
          <span
            role="status"
            aria-live="polite"
            aria-atomic="true"
            className={cn(
              "inline-flex items-center gap-1.5 text-[11px] leading-4 text-muted-foreground",
              !autoSaving && autoSaveState !== "saved" && "sr-only",
            )}
          >
            <BlurMorph
              contentKey={autoSaving ? "saving" : autoSaveState === "saved" ? "saved" : "idle"}
              className="gap-1.5"
            >
              {autoSaving ? (
                <>
                  <LoadingRing className="h-3 w-3" />
                  {tx("settings.actions.saving", "Saving")}
                </>
              ) : autoSaveState === "saved" ? (
                <>
                  <Check className="h-3 w-3 text-emerald-600 dark:text-emerald-400" aria-hidden />
                  {tx("settings.channels.savedSettings", "Settings saved.")}
                </>
              ) : null}
            </BlurMorph>
          </span>
        {hasAdvanced ? (
          <button
            type="button"
            className="inline-flex min-h-8 items-center gap-1.5 rounded px-1 text-[12px] text-muted-foreground transition-colors hover:text-foreground focus-visible:outline-offset-2"
            aria-expanded={advancedOpen}
            aria-controls={advancedPanelId}
            onClick={() => onAdvancedOpenChange(!advancedOpen)}
          >
            {tx("settings.channels.advanced", "Advanced")}
            <ChevronDown className={cn(
              "h-3.5 w-3.5 transition-transform motion-reduce:transition-none",
              advancedOpen && "rotate-180",
            )} aria-hidden />
          </button>
        ) : null}
        </div>
      </div>
      <ChannelRuntimeError message={feature.runtime_error} />
      {setup.privacyNotice ? (
        <p className="text-pretty text-sm leading-relaxed text-muted-foreground">
          {setup.privacyNotice}
        </p>
      ) : null}
      <div className="flex flex-wrap items-center gap-4">
        <section className={cn("min-w-0", inlineActions ? "flex-[1_1_20rem]" : "w-full")}>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex max-w-full flex-wrap justify-end gap-2">
              {mode === "webui" ? (
                <span className="inline-flex items-center gap-1 rounded-full bg-emerald-500/10 ps-2.5 pe-3 py-1 text-[11.5px] font-medium text-emerald-700 dark:text-emerald-200">
                  <Check className="h-3.5 w-3.5" aria-hidden />
                  {tx("settings.channels.managedByWebui", "Managed by WebUI")}
                </span>
              ) : null}
            </div>
          </div>
          <ChannelSetupActions feature={feature} setup={setup} onNotice={setNotice} />

          {mode === "connect" && connectFlow ? (
            connectFlow
          ) : mode === "connect" ? (
            <>
              <div className="mt-3 flex flex-wrap justify-end gap-2">
                <Button
                  type="button"
                  size="sm"
                  variant="secondary"
                  className="h-8 rounded-full bg-background/80 px-3.5 text-[12px] font-semibold settings-hover"
                  onClick={() =>
                    setNotice(
                      tx(
                        "settings.channels.connectPreview",
                        "Run the command below in your terminal to connect.",
                      ),
                    )
                  }
                >
                  {setup.primaryActionLabel ?? tx("settings.channels.connect", "Connect")}
                </Button>
                {setup.command ? (
                  <Button
                    type="button"
                    size="sm"
                    variant="secondary"
                    className="h-8 rounded-full px-3.5 text-[12px] font-semibold"
                    onClick={handleCopyCommand}
                  >
                    <MorphCopyIcon copied={commandCopied} icon={Clipboard} className="mr-1.5 h-3.5 w-3.5" />
                    {tx("common.copyCommand", "Copy command")}
                  </Button>
                ) : null}
              </div>
              {setup.command ? (
                <code className="mt-3 block rounded-control border border-border/50 bg-muted/45 px-2.5 py-2 font-mono text-[11px] leading-5 text-foreground">
                  {setup.command}
                </code>
              ) : null}
            </>
          ) : mode === "credentials" ? (
            <>
              {availablePresets.length ? (
                <div className="mb-3">
                  <ChannelProviderPresets
                    presets={availablePresets}
                    onApply={applyPreset}
                    label={setup.presetLabel}
                    disabled={actionPending}
                  />
                </div>
              ) : null}
              {visiblePrimaryFields.length ? (
                <ChannelFieldGroups
                  fields={visiblePrimaryFields}
                  values={fieldValues}
                  configuredFields={configuredFields}
                  visibleSecrets={visibleSecrets}
                  onChange={setFieldValue}
                  onToggleSecret={toggleSecret}
                  errors={fieldErrors}
                  clearedSecrets={clearedSecrets}
                  requirements={setup.requirements ?? []}
                  sectionLabels={setup.sectionLabels}
                  disabled={actionPending}
                />
              ) : null}
            </>
          ) : null}
        </section>

        {hasAdvanced ? (
          <div className={cn("min-w-0 w-full", !advancedOpen && !advancedVisible && "order-last -mt-4")}>
            <DisclosureContent
              id={advancedPanelId}
              open={advancedOpen}
              onExitComplete={() => setAdvancedVisible(false)}
              className="text-[12px] leading-5 text-muted-foreground"
            >
              <div hidden={!advancedOpen && !advancedVisible} className="space-y-3">
                <div className="space-y-2">
                  {savedSecretFields.filter((field) => !(fieldValues[field.key] ?? "").trim()).map((field) => (
                    <div key={field.key} className="flex min-h-9 flex-wrap items-center justify-between gap-x-4 gap-y-1">
                      <span>{field.label}</span>
                      <button type="button" className="min-h-8 text-[12px] hover:text-foreground"
                        disabled={actionPending}
                        onClick={() => setSecretCleared(field.key, !clearedSecrets.has(field.key))}>
                        {clearedSecrets.has(field.key)
                          ? tx("settings.channels.keepSavedSecret", "Keep credentials")
                          : tx("settings.channels.removeSavedSecret", "Remove credentials")}
                      </button>
                    </div>
                  ))}
                  {pendingClearedSecrets.length > 0 && onConfirmClearSecrets ? (
                    <div className="flex justify-end pt-1">
                      <Button
                        type="button"
                        size="sm"
                        variant="destructive"
                        disabled={actionPending}
                        className="h-8 rounded-full px-3 text-[12px] font-semibold"
                        onClick={() => setConfirmRemoveOpen(true)}
                      >
                        {tx("settings.channels.applySecretRemoval", "Confirm credential removal")}
                      </Button>
                    </div>
                  ) : null}
                </div>
                {visibleAdvancedFields.length ? (
                  <div>
                    <ChannelFieldGroups {...advancedFormProps} requirements={[]} sectionLabels={setup.sectionLabels} />
                  </div>
                ) : null}
              </div>
            </DisclosureContent>
          </div>
        ) : null}
        {credentialActions}
      </div>
      {mode === "credentials" && feature.setup?.verifies_connection
        && (validation || validating) ? (
        <div>
          <ChannelValidationProgress
            validation={validation}
            validating={validating}
            feature={feature}
          />
        </div>
      ) : null}
      <p
        role="status"
        aria-live="polite"
        className={cn(
          "text-[12px] leading-5 text-muted-foreground",
          !notice && (lastNotice.current ? "invisible" : "sr-only"),
        )}
      >
        {notice ?? lastNotice.current ?? ""}
      </p>
      <AlertDialog open={confirmRemoveOpen} onOpenChange={setConfirmRemoveOpen}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>
              {tx("settings.channels.confirmRemoveSecretTitle", "Remove saved credentials?")}
            </AlertDialogTitle>
            <AlertDialogDescription>
              {t("settings.channels.confirmRemoveSecretDescription", {
                fields: pendingClearedSecrets.map((field) => field.label).join(", "),
                defaultValue: "This will permanently delete the saved secret values for: {{fields}}.",
              })}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={actionPending}>
              {t("settings.actions.cancel", { defaultValue: "Cancel" })}
            </AlertDialogCancel>
            <Button
              type="button"
              variant="destructive"
              disabled={actionPending}
              onClick={() => {
                setConfirmRemoveOpen(false);
                void onConfirmClearSecrets?.();
              }}
            >
              {tx("settings.channels.confirmRemoveSecretAction", "Remove credentials")}
            </Button>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </form>
  );
}
