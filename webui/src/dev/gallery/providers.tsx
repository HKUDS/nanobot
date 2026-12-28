import { useRef, useState } from "react";
import { useTranslation } from "react-i18next";

import { ProvidersSettings, type ProviderSettingsEntry } from "@/components/settings/models/ProviderSettings";
import { parseProviderObject, providerFormFromRow, type CustomProviderDraft, type ProviderForm } from "@/components/settings/models/providerForm";
import { Button } from "@/components/ui/button";
import type { SettingsPayload } from "@/lib/types";
import type { ComponentExample } from "./example";
import { settings } from "./settings";
import { useGalleryTranslation } from "./i18n";

type ProviderRow = SettingsPayload["providers"][number];

const previewProviders: ProviderRow[] = [
  { name: "custom", label: "Custom", configured: true, auth_type: "api_key", api_key_hint: "••••••••", api_base: "https://api.example.com/v1", connection_test_supported: true },
  { name: "anthropic", label: "Anthropic", configured: true, auth_type: "api_key", api_key_hint: "••••••••", api_base: "https://api.anthropic.com", request_apis: ["anthropic_messages"], connection_test_supported: true },
  { name: "openai_codex", label: "OpenAI Codex", configured: true, auth_type: "oauth", api_key_required: false, oauth_login_supported: true, advanced_fields: ["use_proxy", "extra_body"] },
  { name: "xai_grok", label: "xAI Grok", configured: true, auth_type: "oauth", api_key_required: false, oauth_login_supported: true, advanced_fields: ["use_proxy", "extra_body"] },
  { name: "deepseek", label: "DeepSeek", configured: true, auth_type: "api_key", api_key_hint: "••••••••", api_base: "https://api.deepseek.com", connection_test_supported: true },
  { name: "zhipu", label: "Zhipu AI", configured: true, auth_type: "api_key", api_key_hint: "••••••••", api_base: "https://open.bigmodel.cn/api/paas/v4", connection_test_supported: true },
  {
    name: "minimax", label: "MiniMax (OpenAI)", configured: false, auth_type: "api_key", connection_test_supported: true,
    endpoint_presets: {
      family: "MiniMax", protocol: "OpenAI", recommended: false,
      require_selection: true,
      choices: [
        { region: "global", plan: "", api_base: "https://api.minimax.io/v1", aliases: [] },
        { region: "cn", plan: "", api_base: "https://api.minimax.cn/v1", aliases: ["https://api.minimaxi.com/v1"] },
      ],
    },
  },
  {
    name: "minimax_anthropic", label: "MiniMax (Anthropic)", configured: false, auth_type: "api_key", connection_test_supported: true,
    endpoint_presets: {
      family: "MiniMax", protocol: "Anthropic", recommended: true,
      require_selection: true,
      choices: [
        { region: "global", plan: "", api_base: "https://api.minimax.io/anthropic", aliases: [] },
        { region: "cn", plan: "", api_base: "https://api.minimax.cn/anthropic", aliases: ["https://api.minimaxi.com/anthropic"] },
      ],
    },
  },
  { name: "groq", label: "Groq", configured: false, auth_type: "api_key", is_inference_platform: true, default_api_base: "https://api.groq.com/openai/v1", connection_test_supported: true },
  { name: "openai", label: "OpenAI", configured: false, auth_type: "api_key", default_api_base: "https://api.openai.com/v1", request_apis: ["responses", "chat_completions"], provider_api_configurable: true, connection_test_supported: true },
  { name: "ollama", label: "Ollama", configured: false, auth_type: "api_key", api_key_required: false, default_api_base: "http://localhost:11434/v1", model_catalog: "local", connection_test_supported: true },
];

function stringParameters(value: string): Record<string, string> | null {
  const parsed = parseProviderObject(value);
  if (!parsed) return null;
  const result: Record<string, string> = {};
  for (const [key, entry] of Object.entries(parsed)) {
    if (typeof entry !== "string") return null;
    result[key] = entry;
  }
  return result;
}

function providerValues(form: ProviderForm) {
  const extraHeaders = stringParameters(form.extraHeaders);
  const extraQuery = stringParameters(form.extraQuery);
  const extraBody = parseProviderObject(form.extraBody);
  if (!extraHeaders || !extraQuery || !extraBody) return null;
  return {
    api_base: form.apiBase.trim() || null,
    api: form.api,
    api_key_hint: form.apiKey.trim() ? "••••••••" : undefined,
    use_proxy: form.useProxy,
    extra_headers: extraHeaders,
    extra_query: extraQuery,
    extra_body: extraBody,
    thinking_style: form.thinkingStyle.trim() || null,
    region: form.region.trim() || null,
    profile: form.profile.trim() || null,
  };
}

function ProvidersPreview() {
  const { t } = useTranslation();
  const { t: g } = useGalleryTranslation();
  const [payload, setPayload] = useState<SettingsPayload>(() => ({
    ...settings, providers: previewProviders,
  }));
  const [drafts, setDrafts] = useState<Record<string, ProviderForm>>(() =>
    Object.fromEntries(previewProviders.map((provider) => [provider.name, providerFormFromRow(provider)])));
  const [visibleKeys, setVisibleKeys] = useState<Record<string, boolean>>({});
  const [editingKeys, setEditingKeys] = useState<Record<string, boolean>>({});
  const [entry, setEntry] = useState<ProviderSettingsEntry | null>(null);
  const [showBrandLogos, setShowBrandLogos] = useState(true);
  const [notice, setNotice] = useState<{ key: string; name?: string } | null>(null);
  const trigger = useRef<HTMLButtonElement | null>(null);
  const nextCustomId = useRef(1);
  const providerRows: Record<string, ProviderRow> = Object.fromEntries(payload.providers.map((provider) => [provider.name, provider]));

  const resetDraft = (name: string) => {
    setDrafts((current) => ({ ...current, [name]: providerFormFromRow(providerRows[name]) }));
    setVisibleKeys((current) => ({ ...current, [name]: false }));
    setEditingKeys((current) => ({ ...current, [name]: false }));
  };
  const saveProvider = async (name: string) => {
    const form = drafts[name];
    const values = providerValues(form);
    if (!values) {
      setNotice({ key: "invalidParameters" });
      return false;
    }
    setPayload((current) => ({ ...current, providers: current.providers.map((provider) => provider.name === name
      ? { ...provider, ...values, api_key_hint: values.api_key_hint ?? provider.api_key_hint,
        label: provider.is_custom ? form.displayName.trim() : provider.label, configured: true }
      : provider) }));
    setDrafts((current) => ({ ...current, [name]: { ...form, apiKey: "" } }));
    setEditingKeys((current) => ({ ...current, [name]: false }));
    setNotice({ key: "saved", name: providerRows[name].label });
    return true;
  };
  const createCustomProvider = async (form: CustomProviderDraft) => {
    const values = providerValues(form);
    if (!values) {
      setNotice({ key: "invalidParameters" });
      return null;
    }
    const name = `custom_preview_${nextCustomId.current++}`;
    const row: ProviderRow = { ...values, name, label: form.name.trim(), is_custom: true,
      configured: true, auth_type: "api_key", api_key_required: false, provider_api_configurable: true,
      advanced_fields: ["extra_headers", "extra_body", "extra_query", "use_proxy", "thinking_style"] };
    const next: SettingsPayload = { ...payload, providers: [...payload.providers, row], created_provider: name };
    setPayload(next);
    setDrafts((current) => ({ ...current, [name]: providerFormFromRow(row) }));
    setNotice({ key: "added", name: row.label });
    return next;
  };
  const changeOAuth = (name: string, configured: boolean) => {
    setPayload((current) => ({ ...current, providers: current.providers.map((provider) => provider.name === name
      ? { ...provider, configured } : provider) }));
    setNotice({ key: configured ? "signedIn" : "signedOut" });
  };

  return <div className="space-y-4">
    <div className="flex flex-wrap gap-3">
      <Button variant="outline" onClick={(event) => {
        trigger.current = event.currentTarget;
        setEntry({ kind: "manage" });
      }}>{t("settings.providers.manageProviders")}</Button>
      <Button variant="outline" onClick={(event) => {
        trigger.current = event.currentTarget;
        setEntry({ kind: "add" });
      }}>{t("settings.providers.addProvider")}</Button>
      <Button variant="ghost" aria-pressed={showBrandLogos} onClick={() => setShowBrandLogos((current) => !current)}>
        {g(showBrandLogos ? "controls.providers.builtInIcons" : "controls.providers.brandIcons")}
      </Button>
    </div>
    <p role="status" className="text-xs text-muted-foreground">
      {notice ? g(`controls.providers.${notice.key}`, { name: notice.name }) : g("controls.providers.configured", { count: payload.providers.filter((provider) => provider.configured).length })}
    </p>
    {entry ? <ProvidersSettings entry={entry} settings={payload} showBrandLogos={showBrandLogos}
      onClose={() => setEntry(null)} onCloseAutoFocus={(event) => { event.preventDefault(); trigger.current?.focus(); }}
      onProviderAdded={() => setNotice({ key: "providerAdded" })}
      nanobotFeatures={null} featureAction={null} capabilityError={null} providerForms={drafts}
      visibleProviderKeys={visibleKeys} editingProviderKeys={editingKeys} providerSaving={null} remoteBrowserAccess={false}
      onResetProviderDraft={resetDraft}
      onToggleProviderKey={(name) => setVisibleKeys((current) => ({ ...current, [name]: !current[name] }))}
      onToggleProviderKeyEditing={(name) => setEditingKeys((current) => ({ ...current, [name]: !current[name] }))}
      onChangeProviderForm={(name, values) => setDrafts((current) => ({ ...current, [name]: { ...current[name], ...values } }))}
      onSaveProvider={saveProvider} onCreateCustomProvider={createCustomProvider}
      onDeleteProvider={name => {
        setPayload(current => ({ ...current, providers: current.providers.flatMap(row => row.name !== name
          ? [row] : row.is_custom ? [] : [{ ...row, configured: false, api_base: null, api_key_hint: null }]) }));
        setNotice(null);
      }}
      onTestProvider={async (params) => ({
        ok: true,
        status: "ok",
        verification: "verified",
        provider: params.provider,
        model_count: 12,
      })}
      onProviderOAuthLogin={(name) => changeOAuth(name, true)} onProviderOAuthLogout={(name) => changeOAuth(name, false)} /> : null}
  </div>;
}

export const providerExamples: ComponentExample[] = [
  { title: "controls.providers.title", files: [
    "webui/src/components/settings/models/ProviderSettings.tsx",
    "webui/src/components/settings/models/ProviderEndpointPicker.tsx",
  ], Preview: ProvidersPreview,
    description: "controls.providers.description",
    options: "controls.providers.options",
    code: '<ProvidersSettings entry={{ kind: "manage" }} settings={settings} providerForms={drafts} showBrandLogos={true} onSaveProvider={save} onCreateCustomProvider={create} {...callbacks} />' },
];
