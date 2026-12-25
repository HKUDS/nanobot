import { useTranslation } from "react-i18next";

import { modelAPIConfigurable, preferredModelAPI, REQUEST_API_LABELS } from "@/components/settings/models/modelAPI";
import { AnimatedPresencePanel } from "@/components/ui/motion-primitives";
import { ToggleButton } from "@/components/ui/toggle-button";
import { SettingsRow } from "@/components/settings/shared/SettingsControls";
import { SettingsHint } from "@/components/settings/shared/SettingsHint";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import type { ModelAPIConfig, ProviderRequestAPI, SettingsPayload } from "@/lib/types";

export function ModelAPIControl({
  provider,
  automaticAPI,
  title,
  description,
  value,
  onChange,
}: {
  provider: SettingsPayload["providers"][number] | undefined;
  automaticAPI?: ProviderRequestAPI;
  title?: string;
  description?: string;
  value: ModelAPIConfig | null;
  onChange: (api: ModelAPIConfig | null) => void;
}) {
  const { t } = useTranslation();
  const controlTitle = title ?? t("settings.models.requestAPI");
  const requestAPIs = Array.isArray(provider?.request_apis) ? provider.request_apis : undefined;
  const configurable = modelAPIConfigurable(provider);
  const fixedAPI = requestAPIs?.length === 1 ? requestAPIs[0] : undefined;
  const labels = {
    ...REQUEST_API_LABELS,
    bedrock_converse: "Bedrock Converse",
    google_interactions: "Google Interactions",
    transcription: t("settings.models.apiTranscription"),
  };
  const fixedLabel = fixedAPI ? labels[fixedAPI] : undefined;
  const selectedAPI = preferredModelAPI(value);
  const allowChatFallback = selectedAPI === "responses" && value?.supported_apis.includes("chat_completions") === true;
  const options = [
    {
      value: "auto",
      label: automaticAPI
        ? `${t("settings.models.apiAuto")} (${labels[automaticAPI]})`
        : t("settings.models.apiAuto"),
    },
    ...(["responses", "chat_completions", "anthropic_messages"] as const)
      .filter((api) => requestAPIs ? requestAPIs.includes(api) : api !== "anthropic_messages")
      .map((api) => ({ value: api, label: labels[api] })),
  ];
  if (!configurable && !fixedLabel) return null;

  return (
    <div>
      <SettingsRow
        title={controlTitle}
        description={description ?? (configurable
          ? t("settings.models.requestAPIDescription")
          : t("settings.models.fixedAPIDescription", { api: fixedLabel }))}
      >
        {configurable ? (
          <Select value={selectedAPI} onValueChange={(api) => {
            if (api === selectedAPI) return;
            if (api === "auto") onChange(null);
            else if (api === "responses" || api === "chat_completions" || api === "anthropic_messages") {
              onChange({ supported_apis: [api], preferred_api: api });
            }
          }}>
            <SelectTrigger
              aria-label={controlTitle}
              className="w-full rounded-full"
            >
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {options.map((option) => (
                <SelectItem key={option.value} value={option.value}>{option.label}</SelectItem>
              ))}
            </SelectContent>
          </Select>
        ) : (
          <span className="control-layout w-full justify-start border-transparent text-[13px] text-muted-foreground sm:justify-end">{fixedLabel}</span>
        )}
      </SettingsRow>
      <AnimatedPresencePanel open={configurable && selectedAPI === "responses" && (!requestAPIs || requestAPIs.includes("chat_completions"))}>
        <div className="mx-4 mb-3 flex items-start justify-between gap-4 rounded-xl bg-muted/30 px-3 py-3 sm:mx-5">
          <div className="min-w-0">
            <p className="text-[13px] leading-5 text-foreground">
              <SettingsHint description={t("settings.models.apiFallbackDescription")}>
                {t("settings.models.apiFallback")}
              </SettingsHint>
            </p>
          </div>
          <div className="pt-0.5">
            <ToggleButton
              checked={allowChatFallback}
              label={t("settings.models.apiFallback")}
              onChange={(checked) => onChange({
                supported_apis: checked ? ["responses", "chat_completions"] : ["responses"],
                preferred_api: "responses",
              })}
            />
          </div>
        </div>
      </AnimatedPresencePanel>
    </div>
  );
}
