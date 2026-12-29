import type { ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { imageGenerationNumbersValid, limits } from "@/application/settings/editors/capabilities";
import { ProviderParameterFields } from "@/components/settings/models/ProviderParameterFields";
import { ModelIdPicker, ProviderPicker, optionRowsWithCurrent } from "@/components/settings/shared/ModelControls";
import { activeRestartReasons } from "@/components/settings/restart-attribution";
import { NumberInput, ReadOnlyRow, RestartSettingsFooter, SettingsRow } from "@/components/settings/shared/SettingsControls";
import { SettingsAdvancedOptions } from "@/components/settings/shared/SettingsFeature";
import { BlurMorph } from "@/components/ui/motion-primitives";
import type { ImageGenerationSettingsUpdate } from "@/lib/types";
import { MediaGroup, useCapabilityForm, type MediaCapability } from "./CapabilityForm";

export { imageGenerationFormFromPayload } from "@/application/settings/editors/capabilities";

const imageOptions = {
  defaultAspectRatio: ["1:1", "3:4", "9:16", "4:3", "16:9", "3:2", "2:3", "21:9"],
  defaultImageSize: ["1K", "2K", "4K", "1024x1024", "1536x1024", "1024x1536"],
};

interface ImageProps extends MediaCapability<ImageGenerationSettingsUpdate> {
  token: string;
  children?: ReactNode;
  onSaveRequestSettings: (values: Pick<ImageGenerationSettingsUpdate, "extraHeaders" | "extraBody">) => Promise<void>;
}

export function ImageGenerationSettings(props: ImageProps) {
  const { t } = useTranslation();
  const { form, settings, saving, dirty } = props;
  const restartReasons = activeRestartReasons(settings);
  const image = settings.image_generation;
  const findProvider = (name: string) => image.providers.find((row) => row.name === name);
  const selected = findProvider(form.provider);
  const missing = form.enabled && !selected?.configured;
  const error = missing ? t("settings.image.missingCredential", "Configure this provider before enabling image generation.") : props.error;
  const { complete, select, change, events, footer } = useCapabilityForm({ ...props, error }, !missing && imageGenerationNumbersValid(form));
  const selectProvider = (provider: string) => {
    complete();
    const next = findProvider(provider);
    props.onChangeForm((prev) => ({
      ...prev,
      provider,
      model: next?.default_model || next?.models?.[0] || prev.model,
      ...(image.request_overrides_supported && provider !== prev.provider && { extraHeaders: "", extraBody: "" }),
    }));
  };
  const optionPicker = (key: keyof typeof imageOptions, emptyLabel: string) => {
    const rows = imageOptions[key].map((name) => ({ name, label: name }));
    return <ProviderPicker providers={optionRowsWithCurrent(rows, form[key])} value={form[key]}
      emptyLabel={emptyLabel} onChange={(value) => select({ [key]: value })} />;
  };

  return <div className="settings-stack" {...events}>
    <section>
      <MediaGroup kind="image" editor={props} providers={image.providers} selected={selected}
        togglePendingRestart={restartReasons.includes("tools.image_generation.enabled")}
        providerPendingRestart={restartReasons.includes("tools.image_generation.provider") || restartReasons.includes("tools.image_generation.connection")}
        onToggle={(enabled) => select({ enabled })} onSelect={selectProvider} footer={<RestartSettingsFooter {...footer} />}>
        <SettingsRow title={t("settings.rows.imageProviderBase", "Provider URL")}>
          <BlurMorph contentKey={selected?.name ?? "none"} inline className="max-w-[320px]">
            <span className="max-w-[320px] truncate text-right text-[13px] text-muted-foreground">
              {selected?.api_base || selected?.default_api_base || selected?.name || t("settings.values.notAvailable", "Not available")}
            </span>
          </BlurMorph>
        </SettingsRow>
        <SettingsRow targetId="image:model" title={t("settings.rows.imageModel", "Image model")}
          pendingRestart={restartReasons.includes("tools.image_generation.model")}>
          <ModelIdPicker
            token={props.token}
            settings={settings}
            provider={form.provider}
            models={selected?.models ?? []}
            value={form.model}
            emptyLabel={t("settings.image.selectModel", "Select image model")}
            searchPlaceholder={t("settings.image.searchOrTypeModel", "Search or type model ID")}
            emptyMessage={t("settings.image.typeModelId", "Type the model ID supported by this provider.")}
            onChange={(model) => select({ model })}
          />
        </SettingsRow>
        <SettingsRow targetId="image:aspect-ratio" title={t("settings.rows.defaultAspectRatio", "Default aspect ratio")}
          pendingRestart={restartReasons.includes("tools.image_generation.default_aspect_ratio")}>
          {optionPicker("defaultAspectRatio", t("settings.image.selectAspect", "Select aspect"))}
        </SettingsRow>
        <SettingsRow targetId="image:size" title={t("settings.rows.defaultImageSize", "Default size")}
          pendingRestart={restartReasons.includes("tools.image_generation.default_image_size")}>
          {optionPicker("defaultImageSize", t("settings.image.selectSize", "Select size"))}
        </SettingsRow>
        <SettingsAdvancedOptions openSignal={props.advancedOpenSignal}>
          {image.request_overrides_supported && (
            <div className="settings-list-inset space-y-3 py-3">
              <p className="text-[13px] text-muted-foreground">{t("settings.image.requestOverridesHint")}</p>
              <ProviderParameterFields fields={["extra_headers", "extra_body"]}
                inherit disabled={saving || dirty || missing}
                onSave={props.onSaveRequestSettings}
                form={{ extraHeaders: form.extraHeaders ?? "", extraBody: form.extraBody ?? "", extraQuery: "" }}
                onChange={change}
              />
            </div>
          )}
          <SettingsRow targetId="image:max-images" title={t("settings.rows.maxImagesPerTurn", "Max images per request")}
            pendingRestart={restartReasons.includes("tools.image_generation.max_images_per_turn")}>
            <NumberInput value={form.maxImagesPerTurn} min={1} max={limits.maxImagesPerTurn}
              onChange={(maxImagesPerTurn) => change({ maxImagesPerTurn })} />
          </SettingsRow>
          {!settings.runtime_config && <ReadOnlyRow title={t("settings.rows.imageSaveDir", "Save directory")} value={image.save_dir} />}
          {props.children}
        </SettingsAdvancedOptions>
      </MediaGroup>
    </section>
  </div>;
}
