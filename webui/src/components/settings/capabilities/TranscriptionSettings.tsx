import { useId, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { DEFAULT_TRANSCRIPTION_SETTINGS, limits, transcriptionNumbersValid } from "@/application/settings/editors/capabilities";
import { SettingsAdvancedOptions } from "@/components/settings/shared/SettingsFeature";
import { NumberInput, SettingsInput, RestartSettingsFooter, SettingsRow } from "@/components/settings/shared/SettingsControls";
import type { TranscriptionSettingsUpdate } from "@/lib/types";
import { MediaGroup, useCapabilityForm, type MediaCapability } from "./CapabilityForm";

export { DEFAULT_TRANSCRIPTION_SETTINGS, transcriptionFormFromPayload, transcriptionNumbersValid } from "@/application/settings/editors/capabilities";

const inputClass = "h-9 w-full rounded-full text-end text-[13px]";

function TranscriptionLanguageInput({ value, onChange }: { value: string; onChange: (language: string) => void }) {
  const { t } = useTranslation();
  const errorId = useId();
  const beforeEdit = useRef(value);
  const [invalid, setInvalid] = useState<{ text: string; showError: boolean }>();
  const showError = invalid?.showError;

  return <div className="w-full">
    <SettingsInput
      value={invalid?.text ?? value}
      placeholder={t("settings.voice.languageAuto")}
      aria-invalid={showError || undefined}
      aria-errormessage={showError ? errorId : undefined}
      onFocus={() => { beforeEdit.current = value; }}
      onBlur={() => setInvalid((draft) => draft && { ...draft, showError: true })}
      onChange={(event) => {
        const text = event.target.value;
        const code = text.trim().toLowerCase();
        const valid = !code || /^[a-z]{2,3}$/.test(code);
        setInvalid(valid ? undefined : { text, showError: !!showError });
        const language = valid ? text : beforeEdit.current;
        if (language !== value) onChange(language);
      }}
      className={inputClass}
    />
    {showError && <p id={errorId} role="alert" className="mt-1 text-[13px] leading-5 text-destructive">
      {t("settings.voice.invalidLanguage")}
    </p>}
  </div>;
}

export function TranscriptionSettings(props: MediaCapability<TranscriptionSettingsUpdate>) {
  const { t } = useTranslation();
  const { form, settings } = props;
  const { select, change, events, footer } = useCapabilityForm(props, transcriptionNumbersValid(form));
  const { providers } = settings.transcription ?? DEFAULT_TRANSCRIPTION_SETTINGS;
  const selected = providers.find((provider) => provider.name === form.provider) ?? providers[0];

  return <section {...events}>
    <MediaGroup kind="voice" editor={props} providers={providers} selected={selected}
      onToggle={(enabled) => select({ enabled })} onSelect={(provider) => select({ provider })}
      footer={<RestartSettingsFooter {...footer} />}>
      <SettingsRow targetId="voice:model" title={t("settings.rows.transcriptionModel", "Model")}
        description={t("settings.help.transcriptionModel", "Keep the default model unless your provider requires a specific model ID.")}>
        <SettingsInput value={form.model} className={inputClass} onChange={(event) => change({ model: event.target.value })} />
      </SettingsRow>
      <SettingsRow targetId="voice:language" title={t("settings.rows.transcriptionLanguage", "Language")}
        description={t("settings.help.transcriptionLanguage", "Optional language code, such as en for English, zh for Chinese, ja for Japanese, or ko for Korean.")}>
        <TranscriptionLanguageInput value={form.language} onChange={(language) => change({ language })} />
      </SettingsRow>
      <SettingsAdvancedOptions openSignal={props.advancedOpenSignal}>
        <SettingsRow targetId="voice:duration" title={t("settings.rows.voiceDuration", "Maximum duration (seconds)")}>
          <NumberInput value={form.maxDurationSec} min={1} max={limits.maxDurationSec} suffix="s"
            onChange={(maxDurationSec) => change({ maxDurationSec })} />
        </SettingsRow>
        <SettingsRow targetId="voice:upload" title={t("settings.rows.voiceUpload", "Maximum upload size (MB)")}>
          <NumberInput value={form.maxUploadMb} min={1} max={limits.maxUploadMb} suffix="MB"
            onChange={(maxUploadMb) => change({ maxUploadMb })} />
        </SettingsRow>
      </SettingsAdvancedOptions>
    </MediaGroup>
  </section>;
}
