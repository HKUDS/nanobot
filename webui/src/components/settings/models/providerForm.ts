import { changedFields, requestDraft } from "@/application/settings/editors/requests";
import type { ModelAPIConfig, ProviderSettingsUpdate, SettingsPayload } from "@/lib/types";

export { parseProviderObject, providerJsonValue } from "@/application/settings/editors/requests";
export type ProviderRow = SettingsPayload["providers"][number];
export type EndpointPresets = NonNullable<ProviderRow["endpoint_presets"]>;
export type ProviderAdvancedField = NonNullable<ProviderRow["advanced_fields"]>[number];

export function providerSetupChoices(providers: ProviderRow[]) {
  const families = new Map<string, ProviderRow[]>();
  for (const provider of providers) {
    if (provider.configured || provider.name === "custom") continue;
    const presets = provider.endpoint_presets;
    const key = presets?.family ?? provider.name;
    const variants = families.get(key) ?? [];
    if (presets?.recommended) variants.unshift(provider);
    else variants.push(provider);
    families.set(key, variants);
  }
  return Array.from(families, ([family, variants]) => ({
    ...variants[0],
    label: variants.length > 1 ? family : variants[0].label,
    variants,
  }));
}

const endpointUrl = (url: string) => url.replace(/\/+$/, "");

export function selectedEndpoint(presets: EndpointPresets, apiBase: string) {
  const url = endpointUrl(apiBase.trim());
  return presets.choices.find((choice) => url === choice.api_base || choice.aliases.includes(url));
}

export function providerSupport(name: string) {
  return name === "bedrock" ? "bedrock" : name === "azure_openai" ? "azure" : null;
}

export type ProviderForm = ReturnType<typeof providerFormFromRow>;
export type CustomProviderDraft = ProviderForm & { name: string };
export const CUSTOM_PROVIDER_CREATION_KEY = "__custom_provider__";

export function providerFormFromRow(provider?: ProviderRow) {
  const api: ModelAPIConfig | null = provider?.api ?? null;
  return {
    displayName: provider?.is_custom ? provider.label : "",
    apiKey: "",
    apiBase: provider?.api_base ?? (provider?.endpoint_presets?.require_selection && !provider.configured
      ? "" : provider?.default_api_base ?? ""),
    api,
    useProxy: provider?.use_proxy ?? false,
    ...requestDraft(provider),
    thinkingStyle: provider?.thinking_style ?? "",
    region: provider?.region ?? "",
    profile: provider?.profile ?? "",
  };
}

export function emptyCustomProviderDraft(): CustomProviderDraft {
  return {
    ...providerFormFromRow(),
    name: "",
    api: { supported_apis: ["chat_completions"], preferred_api: "chat_completions" },
  };
}

export function providerEdits(saved: ProviderForm, form: ProviderForm) {
  return changedFields(saved, form, (key) => key === "api"
    ? JSON.stringify(form.api) === JSON.stringify(saved.api) : form[key] === saved[key]);
}

export function destinationChanged(form: ProviderForm, provider?: ProviderRow, savedBase = provider?.api_base || provider?.default_api_base || "") {
  return !!provider?.api_key_hint && endpointUrl(form.apiBase.trim() || provider.default_api_base || "") !== endpointUrl(savedBase);
}

// Never reuse an optional stored key when testing or saving a different endpoint.
export function connectionFields(form: ProviderForm, provider?: ProviderRow) {
  const clear = provider?.api_key_required === false && destinationChanged(form, provider);
  return {
    apiKey: form.apiKey.trim() || (clear ? "" : undefined),
    apiBase: form.apiBase.trim(),
    api: !provider || provider.provider_api_configurable ? form.api : undefined,
  };
}

export function testConnectionFields(form: ProviderForm, provider?: ProviderRow) {
  return {
    ...connectionFields(form, provider),
    use_proxy: form.useProxy,
    extraHeaders: form.extraHeaders.trim(),
    extraQuery: form.extraQuery.trim(),
  };
}

export function providerUpdate(row: ProviderRow, form: ProviderForm): ProviderSettingsUpdate {
  const update: ProviderSettingsUpdate = { provider: row.name };
  if (row.auth_type !== "oauth") {
    const { apiKey, apiBase, api } = connectionFields(form, row);
    update.apiKey = apiKey;
    update.apiBase = apiBase;
    if (row.provider_api_configurable) update.api = api;
    if (row.is_custom) update.displayName = form.displayName.trim();
  }
  const fields = row.advanced_fields ?? [];
  if (fields.includes("use_proxy")) update.use_proxy = form.useProxy;
  if (fields.includes("extra_headers")) update.extraHeaders = form.extraHeaders.trim();
  if (fields.includes("extra_body")) update.extraBody = form.extraBody.trim();
  if (fields.includes("extra_query")) update.extraQuery = form.extraQuery.trim();
  if (fields.includes("thinking_style")) update.thinkingStyle = form.thinkingStyle.trim();
  if (fields.includes("region")) update.region = form.region.trim();
  if (fields.includes("profile")) update.profile = form.profile.trim();
  return update;
}
