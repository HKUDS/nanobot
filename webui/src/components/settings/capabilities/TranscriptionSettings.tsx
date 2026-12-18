import { useEditCompletion, type EditCompletion } from "@/components/settings/shared/useEditCompletion";
import { SettingsAdvancedOptions } from "@/components/settings/shared/SettingsFeature";
import { useId, useRef, useState, type Dispatch, type SetStateAction } from "react";
import { useTranslation } from "react-i18next";

import { ProviderPicker } from "@/components/settings/shared/ModelControls";
import {
  NumberInput,
  SettingsInput,
  RestartSettingsFooter,
  SettingsGroup,
  SettingsRow,
  SettingsSectionTitle,
  StatusPill,
} from "@/components/settings/shared/SettingsControls";
import { ToggleButton } from "@/components/ui/toggle-button";
import { Button } from "@/components/ui/button";
import { AnimatedPresencePanel } from "@/components/ui/motion-primitives";
import type { SettingsPayload, TranscriptionSettingsUpdate } from "@/lib/types";

export const DEFAULT_TRANSCRIPTION_FORM: TranscriptionSettingsUpdate = {
  enabled: true,
  provider: "groq",
  model: "",
  language: "",
  maxDurationSec: 120,
  maxUploadMb: 25,
};

export const DEFAULT_TRANSCRIPTION_SETTINGS: NonNullable<SettingsPayload["transcription"]> = {
  enabled: true,
  provider: "groq",
  provider_configured: false,
  model: "whisper-large-v3",
  language: null,
  max_duration_sec: 120,
  max_upload_mb: 25,
  providers: [],
};

export function transcriptionFormFromPayload(payload: SettingsPayload): TranscriptionSettingsUpdate {
  const transcription = payload.transcription ?? DEFAULT_TRANSCRIPTION_SETTINGS;
  return {
    enabled: transcription.enabled,
    provider: transcription.provider,
    model: transcription.model,
    language: transcription.language ?? "",
    maxDurationSec: transcription.max_duration_sec,
    maxUploadMb: transcription.max_upload_mb,
  };
}

export function transcriptionNumbersValid(form: TranscriptionSettingsUpdate): boolean {
  return Number.isFinite(form.maxDurationSec) && form.maxDurationSec >= 1 && form.maxDurationSec <= 600 &&
    Number.isFinite(form.maxUploadMb) && form.maxUploadMb >= 1 && form.maxUploadMb <= 100;
}

function TranscriptionLanguageInput({ value, onChange }: { value: string; onChange: (language: string) => void }) {
  const { t } = useTranslation();
  const errorId = useId();
  const beforeEdit = useRef(value);
  const [invalidDraft, setInvalidDraft] = useState<string | null>(null);
  const [showError, setShowError] = useState(false);
  const invalid = invalidDraft !== null && showError;

  return <div className="w-full">
    <SettingsInput
      value={invalidDraft ?? value}
      placeholder={t("settings.voice.languageAuto")}
      aria-invalid={invalid || undefined}
      aria-errormessage={invalid ? errorId : undefined}
      onFocus={() => { beforeEdit.current = value; }}
      onBlur={() => setShowError(invalidDraft !== null)}
      onChange={(event) => {
        const text = event.target.value;
        const code = text.trim().toLowerCase();
        const valid = !code || /^[a-z]{2,3}$/.test(code);
        setInvalidDraft(valid ? null : text);
        if (valid) setShowError(false);
        // Keep invalid text in the dialog, not in autosave. Don't save a partial prefix ("zh" in "zh-CN") either.
        const language = valid ? text : beforeEdit.current;
        if (language !== value) onChange(language);
      }}
      className="h-9 w-full rounded-full text-end text-[13px]"
    />
    {invalid && <p id={errorId} role="alert" className="mt-1 text-[13px] leading-5 text-destructive">
      {t("settings.voice.invalidLanguage")}
    </p>}
  </div>;
}

export function TranscriptionSettings({
  embedded = false,
  advancedOpenSignal,
  editCompletion,
  error,
  settings,
  form,
  dirty,
  saving,
  onChangeForm,
  onSave,
  onOpenProviders,
  showBrandLogos,
  onRestart,
  isRestarting,
  requiresRestartPending,
}: {
  embedded?: boolean;
  advancedOpenSignal?: number;
  editCompletion?: EditCompletion;
  error?: string;
  settings: SettingsPayload;
  form: TranscriptionSettingsUpdate;
  dirty: boolean;
  saving: boolean;
  onChangeForm: Dispatch<SetStateAction<TranscriptionSettingsUpdate>>;
  onSave: () => void;
  onOpenProviders: () => void;
  showBrandLogos: boolean;
  onRestart?: () => void;
  isRestarting?: boolean;
  requiresRestartPending: boolean;
}) {
  const { t } = useTranslation();
  const numbersValid = transcriptionNumbersValid(form);
  const localEdits = useEditCompletion(form, dirty, onSave, !editCompletion && numbersValid);
  const edits = editCompletion ?? localEdits;
  const tx = (key: string, fallback: string) => t(key, { defaultValue: fallback });
  const transcription = settings.transcription ?? DEFAULT_TRANSCRIPTION_SETTINGS;
  const selectedProvider =
    transcription.providers.find((provider) => provider.name === form.provider) ??
    transcription.providers[0];
  const providerConfigured = !!selectedProvider?.configured;

  return (
    <section onChangeCapture={edits.onChangeCapture} onFocusCapture={edits.onFocusCapture} onBlurCapture={edits.onBlurCapture}>
      {!embedded ? <SettingsSectionTitle>{tx("settings.sections.voiceInput", "Voice input")}</SettingsSectionTitle> : null}
      <SettingsGroup>
        {!embedded ? (
        <SettingsRow
          title={tx("settings.rows.transcription", "Transcription")}
          description={tx("settings.help.transcription", "Transcribe microphone input before sending it. Chat channel voice messages use the same settings.")}
        >
          <ToggleButton
            checked={form.enabled}
            onChange={(enabled) => { edits.complete(); onChangeForm((prev) => ({ ...prev, enabled })); }}
            ariaLabel={tx("settings.rows.transcription", "Transcription")}
            label={form.enabled ? tx("settings.values.on", "On") : tx("settings.values.off", "Off")}
          />
        </SettingsRow>
        ) : null}
        <AnimatedPresencePanel open={embedded || form.enabled}>
        <SettingsRow targetId="voice:provider" title={tx("settings.rows.transcriptionProvider", "Provider")}>
          <ProviderPicker
            providers={transcription.providers}
            value={form.provider}
            emptyLabel={tx("settings.voice.selectProvider", "Select provider")}
            showProviderLogos={showBrandLogos}
            onChange={(provider) => { edits.complete(); onChangeForm((prev) => ({ ...prev, provider })); }}
          />
        </SettingsRow>
        <SettingsRow
          title={tx("settings.rows.transcriptionProviderStatus", "Provider status")}
          description={tx("settings.help.transcriptionProviderStatus", "API keys stay under providers, not in transcription settings.")}
        >
          <div className="flex flex-wrap items-center justify-end gap-2">
            <StatusPill tone={providerConfigured ? "success" : "neutral"}>
              {providerConfigured
                ? tx("settings.values.configured", "Configured")
                : tx("settings.values.notConfigured", "Not configured")}
            </StatusPill>
            {!providerConfigured ? (
              <Button size="sm" variant="outline" onClick={onOpenProviders} className="rounded-full">
                {tx("settings.voice.configureProvider", "Configure provider")}
              </Button>
            ) : null}
          </div>
        </SettingsRow>
        <SettingsRow
          targetId="voice:model"
          title={tx("settings.rows.transcriptionModel", "Model")}
          description={tx("settings.help.transcriptionModel", "Keep the default model unless your provider requires a specific model ID.")}
        >
          <SettingsInput
            value={form.model}
            onChange={(event) => onChangeForm((prev) => ({ ...prev, model: event.target.value }))}
            className="h-9 w-full rounded-full text-end text-[13px]"
          />
        </SettingsRow>
        <SettingsRow
          targetId="voice:language"
          title={tx("settings.rows.transcriptionLanguage", "Language")}
          description={tx("settings.help.transcriptionLanguage", "Optional language code, such as en for English, zh for Chinese, ja for Japanese, or ko for Korean.")}
        >
          <TranscriptionLanguageInput value={form.language}
            onChange={(language) => onChangeForm((prev) => ({ ...prev, language }))} />
        </SettingsRow>
        <SettingsAdvancedOptions openSignal={advancedOpenSignal}>
        <SettingsRow targetId="voice:duration" title={tx("settings.rows.voiceDuration", "Maximum duration (seconds)")}>
            <NumberInput
              value={form.maxDurationSec}
              min={1}
              max={600}
              suffix="s"
              onChange={(maxDurationSec) => onChangeForm((prev) => ({ ...prev, maxDurationSec }))}
            />
        </SettingsRow>
        <SettingsRow targetId="voice:upload" title={tx("settings.rows.voiceUpload", "Maximum upload size (MB)")}>
            <NumberInput
              value={form.maxUploadMb}
              min={1}
              max={100}
              suffix="MB"
              onChange={(maxUploadMb) => onChangeForm((prev) => ({ ...prev, maxUploadMb }))}
            />
        </SettingsRow>
        </SettingsAdvancedOptions>
        </AnimatedPresencePanel>
        <RestartSettingsFooter
          error={Boolean(error)}
          message={error}
          autoSave
          dirty={dirty}
          saving={saving}
          disabled={!numbersValid}
          pendingRestart={!embedded && requiresRestartPending}
          onSave={onSave}
          onRestart={onRestart}
          isRestarting={isRestarting}
        />
      </SettingsGroup>
    </section>
  );
}
