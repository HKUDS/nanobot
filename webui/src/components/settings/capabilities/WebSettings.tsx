import { useEditCompletion, type EditCompletion } from "@/components/settings/shared/useEditCompletion";
import { SettingsAdvancedOptions } from "@/components/settings/shared/SettingsFeature";
import type { Dispatch, ReactNode, SetStateAction } from "react";
import { ApiKeyField } from "@/components/settings/shared/ApiKeyField";
import { useTranslation } from "react-i18next";

import { ProviderPicker } from "@/components/settings/shared/ModelControls";
import {
  CapabilityInstallNotice,
  NumberInput,
  SettingsInput,
  RestartSettingsFooter,
  SettingsGroup,
  SettingsRow,
  SettingsSectionTitle,
  StatusPill,
} from "@/components/settings/shared/SettingsControls";
import { AnimatedPresencePanel, BlurMorph } from "@/components/ui/motion-primitives";
import { LocalToastViewport, PersistentToast } from "@/components/ui/toast";
import { ToggleButton } from "@/components/ui/toggle-button";
import type {
  NanobotFeatureInfo,
  SettingsPayload,
  WebSearchSettingsUpdate,
} from "@/lib/types";

export const DEFAULT_WEB_SEARCH_FORM: WebSearchSettingsUpdate = {
  provider: "duckduckgo",
  apiKey: "",
  baseUrl: "",
  maxResults: 5,
  timeout: 30,
  useJinaReader: true,
};

export function webSearchFormFromPayload(
  payload: SettingsPayload,
  previous?: WebSearchSettingsUpdate,
): WebSearchSettingsUpdate {
  return {
    provider: payload.web_search.provider,
    apiKey: previous?.provider === payload.web_search.provider ? previous.apiKey ?? "" : "",
    baseUrl: payload.web_search.base_url ?? "",
    maxResults: payload.web_search.max_results,
    timeout: payload.web_search.timeout,
    useJinaReader: payload.web.fetch.use_jina_reader,
  };
}

type WebSearchProviderOption = SettingsPayload["web_search"]["providers"][number];

export function webSearchProviderAcceptsApiKey(provider?: WebSearchProviderOption): boolean {
  return provider?.credential === "api_key" || provider?.credential === "optional_api_key";
}

function webSearchProviderRequiresApiKey(provider?: WebSearchProviderOption): boolean {
  return provider?.credential === "api_key";
}

export function webSearchNumbersValid(settings: SettingsPayload, form: WebSearchSettingsUpdate): boolean {
  const maxResults = form.maxResults ?? settings.web_search.max_results;
  const timeout = form.timeout ?? settings.web_search.timeout;
  return Number.isFinite(maxResults) && maxResults >= 1 && maxResults <= 10 &&
    Number.isFinite(timeout) && timeout >= 1 && timeout <= 120;
}

export function webSearchDraftState(
  settings: SettingsPayload,
  form: WebSearchSettingsUpdate,
  keyEditing = false,
) {
  const provider = settings.web_search.providers.find((row) => row.name === form.provider);
  const apiKey = form.apiKey?.trim() ?? "";
  const baseUrl = form.baseUrl?.trim() ?? "";
  const hasExistingSecret = webSearchProviderAcceptsApiKey(provider) &&
    form.provider === settings.web_search.provider && Boolean(settings.web_search.api_key_hint);
  const clearingOptionalKey = keyEditing && provider?.credential === "optional_api_key" && hasExistingSecret && apiKey.length === 0;
  const jinaReaderDirty = (form.useJinaReader ?? settings.web.fetch.use_jina_reader) !== settings.web.fetch.use_jina_reader;
  return {
    hasExistingSecret,
    clearingOptionalKey,
    jinaReaderDirty,
    dirty: form.provider !== settings.web_search.provider || apiKey.length > 0 || clearingOptionalKey ||
      baseUrl !== (settings.web_search.base_url ?? "") || form.maxResults !== settings.web_search.max_results ||
      form.timeout !== settings.web_search.timeout || jinaReaderDirty,
    missingCredential: webSearchProviderRequiresApiKey(provider) ? !apiKey && !hasExistingSecret
      : provider?.credential === "base_url" ? !baseUrl : false,
  };
}

export function WebSettings({
  embedded = false,
  advancedOpenSignal,
  editCompletion,
  error,
  enabled = true,
  settings,
  form,
  keyVisible,
  keyEditing,
  saving,
  onChangeForm,
  onChangeProvider,
  onToggleKey,
  onToggleKeyEditing,
  onReset,
  onSave,
  showBrandLogos,
  onRestart,
  isRestarting,
  requiresRestartPending,
  olostepFeature,
  olostepInstalling,
  capabilityError,
  children,
}: {
  embedded?: boolean;
  advancedOpenSignal?: number;
  editCompletion?: EditCompletion;
  error?: string;
  enabled?: boolean;
  settings: SettingsPayload;
  form: WebSearchSettingsUpdate;
  keyVisible: boolean;
  keyEditing: boolean;
  saving: boolean;
  onChangeForm: Dispatch<SetStateAction<WebSearchSettingsUpdate>>;
  onChangeProvider: (provider: string) => void;
  onToggleKey: () => void;
  onToggleKeyEditing: () => void;
  onReset: () => void;
  onSave: () => void;
  showBrandLogos: boolean;
  onRestart?: () => void;
  isRestarting?: boolean;
  requiresRestartPending: boolean;
  olostepFeature?: NanobotFeatureInfo;
  olostepInstalling: boolean;
  capabilityError: string | null;
  children?: ReactNode;
}) {
  const { t } = useTranslation();
  const tx = (key: string, fallback: string) => t(key, { defaultValue: fallback });
  const selectedProvider =
    settings.web_search.providers.find((provider) => provider.name === form.provider) ??
    settings.web_search.providers[0];
  const { hasExistingSecret, dirty, jinaReaderDirty, missingCredential } = webSearchDraftState(settings, form, keyEditing);
  const numbersValid = webSearchNumbersValid(settings, form);
  const effectiveJinaReader = form.useJinaReader ?? settings.web.fetch.use_jina_reader;

  const localEdits = useEditCompletion(
    [form, keyEditing],
    dirty,
    onSave,
    !editCompletion && !missingCredential && numbersValid && (form.provider !== "olostep" || olostepFeature?.installed === true),
  );
  const edits = editCompletion ?? localEdits;
  const credentialKind = selectedProvider?.credential === "none"
    ? "none"
    : webSearchProviderAcceptsApiKey(selectedProvider)
      ? "api_key"
      : selectedProvider?.credential === "base_url"
        ? "base_url"
        : "other";

  return (
    <div className="settings-stack" onChangeCapture={edits.onChangeCapture} onFocusCapture={edits.onFocusCapture} onBlurCapture={edits.onBlurCapture}>
      <section>
        {enabled && !embedded ? <SettingsSectionTitle>{tx("settings.sections.webSearch", "Web search")}</SettingsSectionTitle> : null}
        <div hidden={!embedded && !enabled}>
        <AnimatedPresencePanel open={Boolean(form.provider === "olostep" && olostepFeature && !olostepFeature.installed)}>
          <div className="mb-3">
            <CapabilityInstallNotice
              title={tx("settings.capabilities.searchSupport", "Search dependencies")}
              description={tx(
                "settings.capabilities.searchInstallOnSave",
                "Required Olostep packages will be installed automatically when you save.",
              )}
              installing={olostepInstalling}
            />
          </div>
        </AnimatedPresencePanel>
        {capabilityError ? (
          <LocalToastViewport surface="catalog">
            <PersistentToast tone="error" message={capabilityError} />
          </LocalToastViewport>
        ) : null}
        </div>
        <SettingsGroup>
          <div hidden={!embedded && !enabled} className="space-y-1">
          <SettingsRow targetId="web:provider" title={t("settings.byok.webSearch.provider")}>
            <ProviderPicker
              providers={settings.web_search.providers}
              value={form.provider}
              emptyLabel={t("settings.byok.webSearch.selectProvider")}
              showProviderLogos={showBrandLogos}
              onChange={(provider) => { edits.complete(); onChangeProvider(provider); }}
            />
          </SettingsRow>

          <BlurMorph contentKey={credentialKind} variant="block">
            {credentialKind === "none" ? (
              <SettingsRow targetId="web:credentials" title={t("settings.byok.webSearch.credentials")}>
                <StatusPill tone="success">{t("settings.byok.webSearch.noCredentialRequired")}</StatusPill>
              </SettingsRow>
            ) : credentialKind === "api_key" ? (
              <SettingsRow
                targetId="web:credentials"
                title={t("settings.byok.apiKey")}
                description={t("settings.byok.webSearch.apiKeyHelp")}
              >
                <ApiKeyField aria-label={t("settings.byok.apiKey")} className="w-full" value={form.apiKey ?? ""} visible={keyVisible}
                  hint={hasExistingSecret && (!keyEditing || selectedProvider?.credential !== "optional_api_key")
                    ? settings.web_search.api_key_hint : undefined}
                  onChange={(apiKey) => onChangeForm((prev) => ({ ...prev, apiKey }))}
                  onToggle={onToggleKey}
                  onEdit={hasExistingSecret && !keyEditing ? () => { edits.hold(); onToggleKeyEditing(); } : undefined} />
              </SettingsRow>
            ) : credentialKind === "base_url" ? (
              <SettingsRow
                targetId="web:credentials"
                title={t("settings.byok.webSearch.baseUrl")}
                description={t("settings.byok.webSearch.baseUrlHelp")}
              >
                <SettingsInput
                  value={form.baseUrl ?? ""}
                  onChange={(event) =>
                    onChangeForm((prev) => ({ ...prev, baseUrl: event.target.value }))
                  }
                  placeholder={t("settings.byok.webSearch.baseUrlPlaceholder")}
                  className="h-9 w-full rounded-full text-[13px]"
                />
              </SettingsRow>
            ) : null}
          </BlurMorph>
          <SettingsAdvancedOptions openSignal={advancedOpenSignal}>
          <SettingsRow targetId="web:max-results" title={tx("settings.rows.maxResults", "Max results")}>
            <NumberInput
              value={form.maxResults ?? settings.web_search.max_results}
              min={1}
              max={10}
              onChange={(maxResults) => onChangeForm((prev) => ({ ...prev, maxResults }))}
            />
          </SettingsRow>
          <SettingsRow targetId="web:timeout" title={tx("settings.rows.timeout", "Timeout")}>
            <NumberInput
              value={form.timeout ?? settings.web_search.timeout}
              min={1}
              max={120}
              onChange={(timeout) => onChangeForm((prev) => ({ ...prev, timeout }))}
              suffix="s"
            />
          </SettingsRow>
          <SettingsRow
            targetId="web:jina-reader"
            title={tx("settings.rows.jinaReader", "Jina reader")}
            description={tx("settings.help.jinaReader", "Use Jina Reader to read web pages when available.")}
          >
            <ToggleButton
              checked={effectiveJinaReader}
              onChange={(useJinaReader) => onChangeForm((prev) => ({ ...prev, useJinaReader }))}
              ariaLabel={tx("settings.rows.jinaReader", "Jina reader")}
              label={effectiveJinaReader ? tx("settings.values.on", "On") : tx("settings.values.off", "Off")}
            />
          </SettingsRow>
          {children}
          </SettingsAdvancedOptions>
          </div>
          <RestartSettingsFooter
            error={missingCredential || Boolean(error)}
            autoSave={form.provider !== "olostep" || olostepFeature?.installed === true}
            saveLabel={t("settings.nanobotFeatures.installConfirmAction")}
            dirty={dirty}
            saving={saving}
            pendingRestart={!embedded && requiresRestartPending}
            disabled={missingCredential || !numbersValid}
            message={
              missingCredential
                ? t("settings.byok.webSearch.missingCredential")
                : error || (!numbersValid
                  ? undefined
                  : !embedded && requiresRestartPending && !dirty
                    ? tx("settings.status.savedRestartApply", "Changes take effect after restart")
                    : jinaReaderDirty
                      ? tx("settings.status.restartAfterSaving", "Save changes, then restart nanobot to apply them.")
                      : dirty
                        ? t("settings.byok.webSearch.saveHint")
                        : undefined)
            }
            onSave={onSave}
            onRestart={onRestart}
            onReset={onReset}
            isRestarting={isRestarting}
          />
        </SettingsGroup>
      </section>
    </div>
  );
}
