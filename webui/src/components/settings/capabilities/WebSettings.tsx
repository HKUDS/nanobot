import type { ReactNode, InputHTMLAttributes } from "react";
import { useTranslation } from "react-i18next";
import { limits, webSearchDraftState, webSearchNumbersValid } from "@/application/settings/editors/capabilities";
import { ProviderPicker } from "@/components/settings/shared/ModelControls";
import { SettingsAdvancedOptions } from "@/components/settings/shared/SettingsFeature";
import { CapabilityInstallNotice, NumberInput, SettingsInput, RestartSettingsFooter, SettingsGroup, SettingsRow, SettingsSectionTitle, StatusPill, type ValueField } from "@/components/settings/shared/SettingsControls";
import { AnimatedPresencePanel, BlurMorph, useMotionAllowed } from "@/components/ui/motion-primitives";
import { LocalToastViewport, PersistentToast } from "@/components/ui/toast";
import type { NanobotFeatureInfo, WebSearchSettingsUpdate } from "@/lib/types";
import { CapabilityToggle, useCapabilityForm, type ProviderCapability } from "./CapabilityForm";
import { Eye, EyeOff, Pencil } from "@/icons";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { cn } from "@/lib/utils";
function ApiKeyField({ value, hint, visible, onChange, onToggle, onEdit, className, ...inputProps }: ValueField & {
  hint?: string | null; visible: boolean; onToggle: () => void; onEdit?: () => void; className?: string;
} & Pick<InputHTMLAttributes<HTMLInputElement>, "aria-label" | "autoComplete" | "autoCapitalize" | "autoCorrect" | "spellCheck">) {
  const { t } = useTranslation();
  const motionAllowed = useMotionAllowed(), Icon = onEdit ? Pencil : visible ? EyeOff : Eye;
  const maskedClass = "flex h-9 items-center rounded-full glass-control border ps-4 pe-11 text-[13px] text-muted-foreground";
  const inputField = <Input type={visible ? "text" : "password"} value={value} onChange={e => onChange(e.target.value)}
    placeholder={t(hint ? "settings.byok.apiKeyConfiguredPlaceholder" : "settings.byok.apiKeyPlaceholder")}
    {...inputProps} className="h-9 rounded-full pr-11 text-[13px]" />;
  return <div className={cn("relative", className)}>
    {motionAllowed || onEdit ? <BlurMorph variant="block" contentKey={onEdit ? "masked" : "editing"} className={onEdit ? maskedClass : undefined}>
      {onEdit ? (hint ?? t("settings.byok.configuredKeyHint")) : inputField}
    </BlurMorph> : inputField}
    <Button type="button" variant="ghost" size="icon" onClick={onEdit ?? onToggle}
      aria-label={t(onEdit ? "settings.actions.edit" : visible ? "settings.byok.hideApiKey" : "settings.byok.showApiKey")}
      className="absolute right-1 top-1/2 h-7 w-7 -translate-y-1/2 rounded-full text-muted-foreground hover:text-foreground">
      <BlurMorph contentKey={onEdit ? "edit" : visible ? "visible" : "hidden"} variant="icon"><Icon className="h-3.5 w-3.5" aria-hidden /></BlurMorph>
    </Button>
  </div>;
}
export { webSearchDraftState, webSearchFormFromPayload } from "@/application/settings/editors/capabilities";
export function WebSettings(props: Omit<ProviderCapability<WebSearchSettingsUpdate>, "dirty"> & {
  enabled?: boolean; keyVisible: boolean; keyEditing: boolean; onChangeProvider: (provider: string) => void;
  onToggleKey: () => void; onToggleKeyEditing: () => void; onReset: () => void;
  olostepFeature?: NanobotFeatureInfo; olostepInstalling: boolean; capabilityError: string | null; children?: ReactNode;
}) {
  const { t } = useTranslation();
  const wt = (k: string) => t(`settings.byok.webSearch.${k}`);
  const { form, settings, keyEditing, olostepFeature, embedded, enabled = true, error } = props;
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
  const hidden = !embedded && !enabled, jinaLabel = t("settings.rows.jinaReader", "Jina reader");
  const message = missingCredential ? wt("missingCredential")
    : error || !valid ? (error || undefined)
    : footer.pendingRestart && !dirty ? t("settings.status.savedRestartApply", "Changes take effect after restart")
    : jinaReaderDirty ? t("settings.status.restartAfterSaving", "Save changes, then restart nanobot to apply them.")
    : dirty ? wt("saveHint") : undefined;
  return <div className="settings-stack" {...events}>
    <section>
      {enabled && !embedded && <SettingsSectionTitle>{t("settings.sections.webSearch", "Web search")}</SettingsSectionTitle>}
      <div hidden={hidden}>
        <AnimatedPresencePanel open={Boolean(form.provider === "olostep" && olostepFeature && !olostepFeature.installed)}>
          <div className="mb-3">
            <CapabilityInstallNotice title={t("settings.capabilities.searchSupport", "Search dependencies")}
              description={t("settings.capabilities.searchInstallOnSave", "Required Olostep packages will be installed automatically when you save.")}
              installing={props.olostepInstalling} />
          </div>
        </AnimatedPresencePanel>
        {props.capabilityError ? <LocalToastViewport surface="catalog"><PersistentToast tone="error" message={props.capabilityError} /></LocalToastViewport> : null}
      </div>
      <SettingsGroup>
        <div hidden={hidden} className="space-y-1">
          <SettingsRow targetId="web:provider" title={wt("provider")}>
            <ProviderPicker providers={search.providers} value={form.provider} emptyLabel={wt("selectProvider")} showProviderLogos
              onChange={provider => { complete(); props.onChangeProvider(provider); }} />
          </SettingsRow>
          <BlurMorph contentKey={credentialKind} variant="block">
            {credentialKind === "none" ? <SettingsRow targetId="web:credentials" title={wt("credentials")}>
              <StatusPill tone="success">{wt("noCredentialRequired")}</StatusPill>
            </SettingsRow> : credentialKind === "api_key" ? <SettingsRow targetId="web:credentials" title={t("settings.byok.apiKey")} description={wt("apiKeyHelp")}>
              <ApiKeyField aria-label={t("settings.byok.apiKey")} className="w-full" value={form.apiKey ?? ""} visible={props.keyVisible}
                hint={hasExistingSecret && (!keyEditing || credential !== "optional_api_key") ? search.api_key_hint : undefined}
                onChange={apiKey => change({ apiKey })} onToggle={props.onToggleKey}
                onEdit={hasExistingSecret && !keyEditing ? () => { hold(); props.onToggleKeyEditing(); } : undefined} />
            </SettingsRow> : credentialKind === "base_url" ? <SettingsRow targetId="web:credentials" title={wt("baseUrl")} description={wt("baseUrlHelp")}>
              <SettingsInput value={form.baseUrl ?? ""} onChange={e => change({ baseUrl: e.target.value })}
                placeholder={wt("baseUrlPlaceholder")} className="h-9 w-full rounded-full text-[13px]" />
            </SettingsRow> : null}
          </BlurMorph>
          <SettingsAdvancedOptions openSignal={props.advancedOpenSignal}>
            <SettingsRow targetId="web:max-results" title={t("settings.rows.maxResults", "Max results")}>
              <div className="w-28 sm:w-64"><NumberInput value={form.maxResults ?? search.max_results} min={1} max={limits.maxResults} onChange={maxResults => change({ maxResults })} /></div>
            </SettingsRow>
            <SettingsRow targetId="web:timeout" title={t("settings.rows.timeout", "Timeout")}>
              <div className="w-28 sm:w-64"><NumberInput value={form.timeout ?? search.timeout} min={1} max={limits.timeout} suffix="s" onChange={timeout => change({ timeout })} /></div>
            </SettingsRow>
            <SettingsRow targetId="web:jina-reader" title={jinaLabel} description={t("settings.help.jinaReader", "Use Jina Reader to read web pages when available.")}>
              <CapabilityToggle title={jinaLabel} checked={form.useJinaReader ?? web.fetch.use_jina_reader} onChange={useJinaReader => change({ useJinaReader })} />
            </SettingsRow>
            {props.children && <div className="border-t border-border/60 pt-4">{props.children}</div>}
          </SettingsAdvancedOptions>
        </div>
        <RestartSettingsFooter {...footer} error={missingCredential || !!error} message={message}
          saveLabel={t("settings.nanobotFeatures.installConfirmAction")} onReset={props.onReset} />
      </SettingsGroup>
    </section>
  </div>;
}
