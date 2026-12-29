import type { ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { limits, webSearchDraftState, webSearchNumbersValid } from "@/application/settings/editors/capabilities";
import { ApiKeyField } from "@/components/settings/shared/ApiKeyField";
import { activeRestartReasons } from "@/components/settings/restart-attribution";
import { ProviderPicker } from "@/components/settings/shared/ModelControls";
import { SettingsAdvancedOptions } from "@/components/settings/shared/SettingsFeature";
import {
  CapabilityInstallNotice, NumberInput, SettingsInput, RestartSettingsFooter,
  SettingsGroup, SettingsRow, SettingsSectionTitle, StatusPill,
} from "@/components/settings/shared/SettingsControls";
import { AnimatedPresencePanel, BlurMorph } from "@/components/ui/motion-primitives";
import { LocalToastViewport, PersistentToast } from "@/components/ui/toast";
import type { NanobotFeatureInfo, WebSearchSettingsUpdate } from "@/lib/types";
import { CapabilityToggle, useCapabilityForm, type ProviderCapability } from "./CapabilityForm";

export { webSearchDraftState, webSearchFormFromPayload } from "@/application/settings/editors/capabilities";

interface WebProps extends Omit<ProviderCapability<WebSearchSettingsUpdate>, "dirty"> {
  enabled?: boolean;
  keyVisible: boolean;
  keyEditing: boolean;
  onChangeProvider: (provider: string) => void;
  onToggleKey: () => void;
  onToggleKeyEditing: () => void;
  onReset: () => void;
  olostepFeature?: NanobotFeatureInfo;
  olostepInstalling: boolean;
  capabilityError: string | null;
  children?: ReactNode;
}

export function WebSettings(props: WebProps) {
  const { t } = useTranslation();
  const { form, settings, keyEditing, olostepFeature, embedded, enabled = true, error } = props;
  const restartReasons = activeRestartReasons(settings);
  const { web_search: search, web } = settings;
  const draft = webSearchDraftState(settings, form, keyEditing);
  const { hasExistingSecret, dirty, jinaReaderDirty, missingCredential } = draft;
  const credential = (draft.provider ?? search.providers[0])?.credential;
  const credentialKind = credential === "optional_api_key" ? "api_key" : credential ?? "other";
  const valid = webSearchNumbersValid(settings, form);
  const autoSave = form.provider !== "olostep" || olostepFeature?.installed === true;
  const { events, hold, complete, change, footer } = useCapabilityForm(
    { ...props, dirty }, !missingCredential && valid, autoSave, [form, keyEditing],
  );
  const hidden = !embedded && !enabled;
  const jinaLabel = t("settings.rows.jinaReader", "Jina reader");
  function message() {
    if (missingCredential) return t("settings.byok.webSearch.missingCredential");
    if (error || !valid) return error || undefined;
    if (footer.pendingRestart && !dirty) return t("settings.status.savedRestartApply", "Changes take effect after restart");
    if (jinaReaderDirty) return t("settings.status.restartAfterSaving", "Save changes, then restart nanobot to apply them.");
    if (dirty) return t("settings.byok.webSearch.saveHint");
  }

  return <div className="settings-stack" {...events}>
    <section>
      {enabled && !embedded && <SettingsSectionTitle>{t("settings.sections.webSearch", "Web search")}</SettingsSectionTitle>}
      <div hidden={hidden}>
        <AnimatedPresencePanel open={Boolean(form.provider === "olostep" && olostepFeature && !olostepFeature.installed)}>
          <div className="mb-3">
            <CapabilityInstallNotice
              title={t("settings.capabilities.searchSupport", "Search dependencies")}
              description={t("settings.capabilities.searchInstallOnSave", "Required Olostep packages will be installed automatically when you save.")}
              installing={props.olostepInstalling}
            />
          </div>
        </AnimatedPresencePanel>
        {props.capabilityError ? (
          <LocalToastViewport surface="catalog">
            <PersistentToast tone="error" message={props.capabilityError} />
          </LocalToastViewport>
        ) : null}
      </div>
      <SettingsGroup>
        <div hidden={hidden} className="space-y-1">
          <SettingsRow targetId="web:provider" title={t("settings.byok.webSearch.provider")}
            pendingRestart={restartReasons.includes("tools.web.search.provider")}>
            <ProviderPicker providers={search.providers} value={form.provider}
              emptyLabel={t("settings.byok.webSearch.selectProvider")} showProviderLogos
              onChange={(provider) => { complete(); props.onChangeProvider(provider); }} />
          </SettingsRow>
          <BlurMorph contentKey={credentialKind} variant="block">
            {credentialKind === "none" ? (
              <SettingsRow targetId="web:credentials" title={t("settings.byok.webSearch.credentials")}>
                <StatusPill tone="success">{t("settings.byok.webSearch.noCredentialRequired")}</StatusPill>
              </SettingsRow>
            ) : credentialKind === "api_key" ? (
              <SettingsRow targetId="web:credentials" title={t("settings.byok.apiKey")} description={t("settings.byok.webSearch.apiKeyHelp")}
                pendingRestart={restartReasons.includes("tools.web.search.api_key")}>
                <ApiKeyField aria-label={t("settings.byok.apiKey")} className="w-full" value={form.apiKey ?? ""} visible={props.keyVisible}
                  hint={hasExistingSecret && (!keyEditing || credential !== "optional_api_key") ? search.api_key_hint : undefined}
                  onChange={(apiKey) => change({ apiKey })}
                  onToggle={props.onToggleKey}
                  onEdit={hasExistingSecret && !keyEditing ? () => { hold(); props.onToggleKeyEditing(); } : undefined} />
              </SettingsRow>
            ) : credentialKind === "base_url" ? (
              <SettingsRow targetId="web:credentials" title={t("settings.byok.webSearch.baseUrl")} description={t("settings.byok.webSearch.baseUrlHelp")}
                pendingRestart={restartReasons.includes("tools.web.search.base_url")}>
                <SettingsInput value={form.baseUrl ?? ""} onChange={(event) => change({ baseUrl: event.target.value })}
                  placeholder={t("settings.byok.webSearch.baseUrlPlaceholder")} className="h-9 w-full rounded-full text-[13px]" />
              </SettingsRow>
            ) : null}
          </BlurMorph>
          <SettingsAdvancedOptions openSignal={props.advancedOpenSignal}>
            <SettingsRow targetId="web:max-results" title={t("settings.rows.maxResults", "Max results")}
              pendingRestart={restartReasons.includes("tools.web.search.max_results")}>
              <div className="w-28 sm:w-64">
                <NumberInput value={form.maxResults ?? search.max_results} min={1} max={limits.maxResults}
                  onChange={(maxResults) => change({ maxResults })} />
              </div>
            </SettingsRow>
            <SettingsRow targetId="web:timeout" title={t("settings.rows.timeout", "Timeout")}
              pendingRestart={restartReasons.includes("tools.web.search.timeout")}>
              <div className="w-28 sm:w-64">
                <NumberInput value={form.timeout ?? search.timeout} min={1} max={limits.timeout} suffix="s"
                  onChange={(timeout) => change({ timeout })} />
              </div>
            </SettingsRow>
            <SettingsRow targetId="web:jina-reader" title={jinaLabel}
              pendingRestart={restartReasons.includes("tools.web.fetch.use_jina_reader")}
              description={t("settings.help.jinaReader", "Use Jina Reader to read web pages when available.")}>
              <CapabilityToggle title={jinaLabel} checked={form.useJinaReader ?? web.fetch.use_jina_reader}
                onChange={(useJinaReader) => change({ useJinaReader })} />
            </SettingsRow>
            {props.children && <div className="border-t border-border/60 pt-4">{props.children}</div>}
          </SettingsAdvancedOptions>
        </div>
        <RestartSettingsFooter {...footer} error={missingCredential || !!error} message={message()}
          saveLabel={t("settings.nanobotFeatures.installConfirmAction")} onReset={props.onReset} />
      </SettingsGroup>
    </section>
  </div>;
}
