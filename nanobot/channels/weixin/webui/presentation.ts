import { channelFieldMessageKey } from "@/channel-plugins/i18n";
import { channelLocaleMessages } from "@/channel-plugins/locale-registry";
import { channelFieldInputType, type ChannelConfigField } from "@/channel-plugins/catalog";
import { normalizeLocale } from "@/i18n/config";
import type { ChannelConnectPayload, ChannelSetupContractField, NanobotFeatureInfo } from "@/lib/types";
export const WEIXIN_AUTH_EXPIRED_MESSAGE = "WeChat login expired. Scan again to reconnect.";
export type WeixinVerificationPayload = ChannelConnectPayload & { challenge: "verify_code"; verification_failed?: boolean };
export function isVerificationChallenge(payload: ChannelConnectPayload): payload is WeixinVerificationPayload {
  return "challenge" in payload && payload.challenge === "verify_code"
    && (!("verification_failed" in payload) || typeof payload.verification_failed === "boolean");
}
export const WEIXIN_PRIMARY_FIELD_KEYS = [] as const;
const WEIXIN_QR_TOKEN_FIELD_KEY = "channels.weixin.token";
export const WEIXIN_ADVANCED_FIELD_KEYS = [
  "channels.weixin.sendProgress", "channels.weixin.sendToolHints", "channels.weixin.streaming",
  "channels.weixin.allowFrom", "channels.weixin.replyProgressMessages", "channels.weixin.replyProgressMaxMessages",
  "channels.weixin.contextMessageBudget", "channels.weixin.blockStreaming", "channels.weixin.blockStreamingMinChars",
  "channels.weixin.blockStreamingMaxMessages", "channels.weixin.baseUrl", "channels.weixin.cdnBaseUrl",
  "channels.weixin.routeTag", "channels.weixin.stateDir", "channels.weixin.pollTimeout",
] as const;
const fieldLabel = (value: string) => {
  const spaced = value.replace(/([a-z0-9])([A-Z])/g, "$1 $2").replace(/[_-]+/g, " ").trim();
  return spaced ? spaced[0].toUpperCase() + spaced.slice(1) : value;
};
function weixinConfigField(
  field: ChannelSetupContractField,
  copy?: { label: string; placeholder?: string; description?: string; choices?: Record<string, string> },
): ChannelConfigField {
  const choices = field.kind === "bool" ? ["true", "false"] : field.choices;
  return {
    key: field.key, label: copy?.label ?? fieldLabel(field.field), placeholder: copy?.placeholder,
    description: copy?.description, kind: field.kind,
    control: field.kind === "bool" && !field.inheritable ? "switch" : undefined,
    secret: field.kind === "secret", optional: !field.required,
    inputType: channelFieldInputType(field.field, field.kind), defaultValue: field.default_value,
    options: field.kind === "enum" || field.kind === "bool"
      ? choices.map(choice => ({ value: choice, label: copy?.choices?.[choice] ?? fieldLabel(choice) })) : undefined,
  };
}
export function weixinSetupFields(feature: NanobotFeatureInfo, locale: string): { primary: ChannelConfigField[]; advanced: ChannelConfigField[] } {
  const fields = (feature.setup?.fields ?? []).filter(f => f.key !== WEIXIN_QR_TOKEN_FIELD_KEY);
  const byKey = new Map(fields.map(f => [f.key, f]));
  const messages = channelLocaleMessages("weixin", normalizeLocale(locale))?.setup;
  const known = new Set<string>([...WEIXIN_PRIMARY_FIELD_KEYS, ...WEIXIN_ADVANCED_FIELD_KEYS]);
  const extra = fields.map(f => f.key).filter(k => !known.has(k));
  const hydrate = (keys: readonly string[]) => keys.flatMap(key => {
    const field = byKey.get(key);
    return field ? [weixinConfigField(field, messages?.fields?.[channelFieldMessageKey("weixin", key)])] : [];
  });
  return { primary: hydrate(WEIXIN_PRIMARY_FIELD_KEYS), advanced: hydrate([...WEIXIN_ADVANCED_FIELD_KEYS, ...extra]) };
}
export function weixinRuntimeError(error: string | undefined, tx: (key: string, fallback: string) => string): string | undefined {
  return error === WEIXIN_AUTH_EXPIRED_MESSAGE ? tx("custom.expired", error) : error;
}
export function localizeBooleanFields(fields: ChannelConfigField[], onLabel: string, offLabel: string): ChannelConfigField[] {
  return fields.map(field => {
    const values = new Set(field.options?.map(o => o.value));
    if (values.size !== 2 || !values.has("true") || !values.has("false")) return field;
    return { ...field, options: field.options?.map(o => ({ ...o, label: o.value === "true" ? onLabel : offLabel })) };
  });
}
