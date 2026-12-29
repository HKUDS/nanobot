import type { Dispatch, ReactNode, SetStateAction } from "react";
import { useTranslation } from "react-i18next";
import { ProviderPicker } from "@/components/settings/shared/ModelControls";
import { SettingsGroup, SettingsRow, SettingsSectionTitle, StatusPill } from "@/components/settings/shared/SettingsControls";
import { useEditCompletion, type EditCompletion } from "@/components/settings/shared/useEditCompletion";
import { Button } from "@/components/ui/button";
import { AnimatedPresencePanel } from "@/components/ui/motion-primitives";
import { ToggleButton } from "@/components/ui/toggle-button";
import type { SettingsPayload } from "@/lib/types";

export interface CapabilityForm<T> {
  form: T;
  onChangeForm: Dispatch<SetStateAction<T>>;
  editCompletion?: EditCompletion;
  dirty: boolean;
  saving: boolean;
  error?: string;
  onSave: () => void;
  onRestart?: () => void;
  isRestarting?: boolean;
  requiresRestartPending: boolean;
}

export interface ProviderCapability<T> extends CapabilityForm<T> {
  settings: SettingsPayload;
  embedded?: boolean;
  advancedOpenSignal?: number;
}

export function useCapabilityForm<T>(props: CapabilityForm<T> & { embedded?: boolean }, valid = true,
  autoSave = true, signature: unknown = props.form) {
  const { dirty, saving, error, onSave, onRestart, isRestarting, editCompletion } = props;
  const local = useEditCompletion(signature, dirty, onSave, !editCompletion && valid && autoSave);
  const { complete, hold, onChangeCapture, onFocusCapture, onBlurCapture } = editCompletion ?? local;
  const change = (patch: Partial<T>) => props.onChangeForm((prev) => ({ ...prev, ...patch }));
  function select(patch: Partial<T>) {
    complete();
    change(patch);
  }
  return {
    hold, complete, change, select,
    events: { onChangeCapture, onFocusCapture, onBlurCapture },
    footer: {
      dirty, saving, onSave, onRestart, isRestarting, autoSave,
      disabled: !valid,
      error: Boolean(error),
      message: error,
      pendingRestart: !props.embedded && props.requiresRestartPending,
    },
  };
}

export function CapabilityToggle({ title, checked, onChange }: {
  title: string;
  checked: boolean;
  onChange: (enabled: boolean) => void;
}) {
  const { t } = useTranslation();
  const label = checked ? t("settings.values.on", "On") : t("settings.values.off", "Off");
  return <ToggleButton checked={checked} onChange={onChange} ariaLabel={title} label={label} />;
}

export interface MediaCapability<T> extends ProviderCapability<T> {
  onOpenProviders: () => void;
}

type MediaProvider = SettingsPayload["image_generation"]["providers"][number];

export function MediaGroup<T extends { enabled: boolean; provider: string }>(props: {
  kind: "voice" | "image";
  editor: MediaCapability<T>;
  providers: MediaProvider[];
  selected?: MediaProvider;
  onToggle: (enabled: boolean) => void;
  onSelect: (name: string) => void;
  togglePendingRestart?: boolean;
  providerPendingRestart?: boolean;
  children: ReactNode;
  footer: ReactNode;
}) {
  const { t } = useTranslation();
  const { editor, selected, kind } = props;
  const { embedded, form } = editor;
  const image = kind === "image";
  const title = image ? t("settings.rows.imageGeneration", "Image generation") : t("settings.rows.transcription", "Transcription");
  return <>
    {!embedded && <SettingsSectionTitle>{image
      ? t("settings.sections.imageGeneration", "Image generation")
      : t("settings.sections.voiceInput", "Voice input")}</SettingsSectionTitle>}
    <SettingsGroup>
      {!embedded && <SettingsRow title={title} pendingRestart={props.togglePendingRestart} description={image ? undefined : t("settings.help.transcription",
        "Transcribe microphone input before sending it. Chat channel voice messages use the same settings.")}>
        <CapabilityToggle title={title} checked={form.enabled} onChange={props.onToggle} />
      </SettingsRow>}
      <AnimatedPresencePanel open={embedded || form.enabled}>
        <SettingsRow targetId={`${kind}:provider`}
          pendingRestart={props.providerPendingRestart}
          title={image ? t("settings.rows.imageProvider", "Image provider") : t("settings.rows.transcriptionProvider", "Provider")}
          description={image && selected?.uses_images_api ? t("settings.image.imagesApiHint") : undefined}>
          <ProviderPicker providers={props.providers} value={form.provider} onChange={props.onSelect}
            emptyLabel={t(`settings.${kind}.selectProvider`, "Select provider")} showProviderLogos />
        </SettingsRow>
        <SettingsRow
          title={t(image ? "settings.rows.imageProviderStatus" : "settings.rows.transcriptionProviderStatus", "Provider status")}
          description={image
            ? t("settings.help.imageProviderStatus", "Image generation reuses provider credentials from Providers.")
            : t("settings.help.transcriptionProviderStatus", "API keys stay under providers, not in transcription settings.")}>
          <div className="flex flex-wrap items-center justify-end gap-2">
            <StatusPill tone={selected?.configured ? "success" : "neutral"}>
              {selected?.configured ? t("settings.values.configured", "Configured") : t("settings.values.notConfigured", "Not configured")}
            </StatusPill>
            {!selected?.configured && <Button size="sm" variant="outline" onClick={editor.onOpenProviders} className="rounded-full">
              {t(`settings.${kind}.configureProvider`, "Configure provider")}
            </Button>}
          </div>
        </SettingsRow>
        {props.children}
      </AnimatedPresencePanel>
      {props.footer}
    </SettingsGroup>
  </>;
}
