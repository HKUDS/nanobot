import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { AnimatePresence, m } from "motion/react";
import { ChevronDown, Eye, EyeOff, Globe2, Pencil, Zap } from "@/icons";
import { ProxySettingsControl } from "@/components/settings/shared/ProxySettingsControl";
import { SettingsHint } from "@/components/settings/shared/SettingsHint";
import { Button } from "@/components/ui/button";
import { DisclosureContent } from "@/components/ui/disclosure";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { Input } from "@/components/ui/input";
import { BLUR_MORPH_TRANSITION } from "@/components/ui/motion-presets";
import { BlurMorph, useMotionAllowed } from "@/components/ui/motion-primitives";
import { SegmentedControl } from "@/components/ui/segmented-control";
import { ToggleButton } from "@/components/ui/toggle-button";
import { cn } from "@/lib/utils";
import type { ModelAPIConfig } from "@/lib/types";
import { applyProviderRequestOption, isProviderRequestOptionEnabled, providerRequestOptions } from "../../../../../packages/client-events/provider-catalog";
import { ModelAPIControl } from "./ModelAPIControl";
import { ProviderAPIControl } from "./ProviderAPIControl";
import { ProviderEndpointPicker } from "./ProviderEndpointPicker";
import { ProviderParameterFields } from "./ProviderParameterFields";
import { parseProviderObject, providerJsonValue, selectedEndpoint, type ProviderForm, type ProviderRow, type ProviderAdvancedField } from "./providerForm";

interface Fields {
  form: ProviderForm;
  onChange: (patch: Partial<ProviderForm>) => void;
}

const literalInput = { autoCapitalize: "none", autoComplete: "off", autoCorrect: "off", spellCheck: false };
const labelClass = "block px-3 text-[12px] font-medium text-muted-foreground";

function FieldLabel({ title, children }: { title: string; children: ReactNode }) {
  return <label className="block space-y-1.5">
    <span className={labelClass}>{title}</span>
    {children}
  </label>;
}

export function ProviderText({ title, value, onChange, placeholder, literal, autoFocus }: {
  title: string;
  value: string;
  onChange: (value: string) => void;
  placeholder?: string;
  literal?: boolean;
  autoFocus?: boolean;
}) {
  return <FieldLabel title={title}>
    <Input value={value} onChange={(event) => onChange(event.target.value)} placeholder={placeholder}
      autoFocus={autoFocus} {...(literal && literalInput)} className="h-9 rounded-full text-[13px]" />
  </FieldLabel>;
}

interface ProviderKeyProps {
  value: string;
  hint?: string | null;
  visible: boolean;
  optional: boolean;
  custom: boolean;
  needsNewKey: boolean;
  onChange: (value: string) => void;
  onToggle: () => void;
  onEdit?: () => void;
  onCancel?: () => void;
}

export function ProviderKey(props: ProviderKeyProps) {
  const { t } = useTranslation();
  const { visible, hint, onEdit, onCancel } = props;
  const id = useId();
  const motion = useMotionAllowed();
  const inputRef = useRef<HTMLInputElement>(null);
  const wasMasked = useRef(!!onEdit);
  useEffect(() => {
    if (wasMasked.current && !onEdit) inputRef.current?.focus({ preventScroll: true });
    wasMasked.current = !!onEdit;
  }, [onEdit]);
  const Icon = onEdit ? Pencil : visible ? EyeOff : Eye;
  const maskedClass = "flex h-9 items-center rounded-full glass-control border ps-4 pe-11 text-[13px] text-muted-foreground";
  const content = onEdit ? hint ?? t("settings.byok.configuredKeyHint") : (
    <Input
      ref={inputRef}
      id={id}
      type={visible ? "text" : "password"}
      value={props.value}
      onChange={(event) => props.onChange(event.target.value)}
      placeholder={t(hint ? "settings.byok.apiKeyConfiguredPlaceholder" : "settings.byok.apiKeyPlaceholder")}
      {...(props.custom && literalInput)}
      className="h-9 rounded-full ps-4 pe-11 text-[13px]"
    />
  );
  return <div className="space-y-1.5">
    <div className="flex items-center justify-between gap-2 px-3 text-[12px] font-medium text-muted-foreground">
      <label htmlFor={id}>{t("settings.byok.apiKey")}</label>
      <div className="flex items-center gap-2">
        {onCancel && <button type="button" data-discard-edit="" onClick={onCancel}
          className="font-medium text-muted-foreground underline-offset-2 transition-colors hover:text-foreground hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring rounded-sm">
          {t("settings.byok.keepExistingKey", "Keep existing")}
        </button>}
        {props.optional && <span className="font-normal text-muted-foreground/80">
          {t("settings.providers.optional", "Optional")}
        </span>}
      </div>
    </div>
    <div className="relative">
      {motion ? (
        <AnimatePresence mode="popLayout" initial={false}>
          <m.div key={onEdit ? "masked" : "editing"} className={onEdit ? maskedClass : undefined}
            initial={{ opacity: 0, scale: 0.96, filter: "blur(3px)" }}
            animate={{ opacity: 1, scale: 1, filter: "blur(0px)" }}
            exit={{ opacity: 0, scale: 0.96, filter: "blur(3px)" }}
            transition={BLUR_MORPH_TRANSITION}>
            {content}
          </m.div>
        </AnimatePresence>
      ) : onEdit ? <div className={maskedClass}>{content}</div> : content}
      <Button type="button" variant="ghost" size="icon" onClick={onEdit ?? props.onToggle}
        aria-label={onEdit ? t("settings.byok.editApiKey", "Edit API key") : t(visible ? "settings.byok.hideApiKey" : "settings.byok.showApiKey")}
        className="absolute end-1 top-1/2 h-7 w-7 -translate-y-1/2 rounded-full text-muted-foreground hover:text-foreground">
        <BlurMorph contentKey={onEdit ? "edit" : visible ? "visible" : "hidden"} variant="icon">
          <Icon className="h-3.5 w-3.5" aria-hidden />
        </BlurMorph>
      </Button>
    </div>
    {props.needsNewKey && <span className="block px-3 text-[12px] text-muted-foreground">
      {t("settings.providers.connectionTest.reenter")}
    </span>}
  </div>;
}

export function ProviderEndpoints({ provider, variants, apiBase, saving, changeVariant, onSelect }: {
  provider: ProviderRow;
  variants: ProviderRow[];
  apiBase: string;
  saving: boolean;
  changeVariant: (name: string) => void;
  onSelect: (url: string) => void;
}) {
  const { t } = useTranslation();
  const endpoints = provider.endpoint_presets;
  if (!endpoints) return null;
  const choices = endpoints.protocol ? endpoints.choices : variants.flatMap((row) => row.endpoint_presets?.choices ?? []);
  if (choices.length <= 1) return null;
  const label = t("settings.providers.apiProtocol");
  return <fieldset disabled={saving} className="min-w-0 space-y-4">
    <ProviderEndpointPicker choices={choices} selected={selectedEndpoint(endpoints, apiBase)} custom={!!apiBase} onChange={onSelect} />
    {endpoints.protocol && variants.length > 1 ? (
      <div className="space-y-1.5">
        <span className={labelClass}>{label}</span>
        <SegmentedControl mode="radio" ariaLabel={label} className="w-full" itemClassName="min-h-8 flex-1 text-[13px]"
          value={provider.name} options={variants.map((row) => ({ value: row.name, label: row.endpoint_presets?.protocol }))}
          onChange={changeVariant} />
      </div>
    ) : null}
  </fieldset>;
}

export function ProviderRequestOptions({ provider, form, onChange }: Fields & { provider: ProviderRow }) {
  const { t } = useTranslation();
  const options = providerRequestOptions(provider.name, provider.provider_api_configurable === true);
  if (!options.length) return null;
  const extraBody = parseProviderObject(form.extraBody);
  const copy = {
    codex_fast: {
      title: t("settings.providers.capabilityFastMode", "Fast"),
      help: t("settings.providers.capabilityFastModeHelp", "Faster responses, increased usage."),
    },
    openai_search: {
      title: t("settings.providers.capabilityOpenAISearch", "OpenAI web search"),
      help: t("settings.providers.capabilityOpenAISearchHelp", "Allow compatible Responses API models to search the web. Search activity appears in chat."),
    },
    grok_x_search: {
      title: t("settings.providers.capabilityXSearch", "X Search"),
      help: t("settings.providers.capabilityXSearchHelp", "Allow supported Grok models to use xAI-hosted X Search. Search activity appears in chat."),
    },
  };
  return <div className="overflow-hidden rounded-floating border border-border/45 bg-background/75">
    {options.map((option) => {
      const { title, help } = copy[option.id];
      const priority = option.kind === "priority";
      const Icon = priority ? Zap : Globe2;
      const checked = isProviderRequestOptionEnabled(option, extraBody ?? {});
      function toggle(enabled: boolean) {
        const applied = applyProviderRequestOption(option, extraBody, enabled);
        onChange({
          extraBody: providerJsonValue(applied.extraBody),
          ...(applied.forceResponses && { api: { supported_apis: ["responses"], preferred_api: "responses" } }),
        });
      }
      return <div key={option.id} className="flex items-center justify-between gap-4 px-4 py-3">
        <div className="flex min-w-0 items-center gap-3">
          <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-muted/70 text-muted-foreground">
            <Icon className="h-4 w-4" aria-hidden />
          </span>
          <div className="min-w-0">
            <div className="text-[13px] font-semibold text-foreground">
              {priority ? <SettingsHint description={help}>{title}</SettingsHint> : title}
            </div>
            {!priority && <p className="mt-0.5 text-[12px] leading-5 text-muted-foreground">{help}</p>}
          </div>
        </div>
        <ToggleButton checked={checked} onChange={toggle} ariaLabel={title}
          label={checked ? t("settings.values.on", "On") : t("settings.values.off", "Off")} />
      </div>;
    })}
  </div>;
}

const customFields: ProviderAdvancedField[] = ["extra_headers", "extra_body", "extra_query", "use_proxy", "thinking_style"];
const styles = ["", "thinking_type", "enable_thinking", "reasoning_split"];

export function ProviderAdvancedOptions({ provider, form, onChange, onConfigureProxy }: Fields & {
  provider?: ProviderRow;
  onConfigureProxy?: () => void;
}) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const contentId = useId();
  const fields = provider ? provider.advanced_fields ?? [] : customFields;
  const configureAPI = !provider || (provider.auth_type !== "oauth" && provider.provider_api_configurable);
  if (!fields.length && !configureAPI) return null;
  const changeAPI = (api: ModelAPIConfig | null) => onChange({ api });
  const styleLabel = (style: string) => style || t("settings.values.default", "Default");
  function awsField(key: "region" | "profile", title: string, placeholder: string) {
    return fields.includes(key) && <FieldLabel title={title}>
      <Input value={form[key]} onChange={(event) => onChange({ [key]: event.target.value })}
        placeholder={placeholder} {...literalInput} className="h-9 rounded-full font-mono text-[12px]" />
    </FieldLabel>;
  }
  return <div className="space-y-1">
    <button type="button" aria-expanded={open} aria-controls={contentId} onClick={() => setOpen((value) => !value)}
      className="flex min-h-[48px] w-full items-center justify-between gap-4 px-3 py-2.5 text-left transition-colors hover:text-foreground">
      <span className="text-[13px] font-medium text-foreground">{t("settings.providers.advancedOptions", "Advanced options")}</span>
      <ChevronDown aria-hidden className={cn(
        "h-4 w-4 shrink-0 text-muted-foreground transition-transform duration-200 motion-reduce:transition-none",
        open && "rotate-180",
      )} />
    </button>
    <DisclosureContent id={contentId} open={open}>
      <div className="space-y-3 py-3">
        {configureAPI && (provider?.name === "openai" ? (
          <ModelAPIControl provider={provider} title={t("settings.providers.defaultAPI")}
            description={t("settings.providers.openaiDefaultAPIDescription")} value={form.api} onChange={changeAPI} />
        ) : <ProviderAPIControl value={form.api} onChange={changeAPI} />)}
        <div className="grid gap-3 md:grid-cols-2">
          {fields.includes("thinking_style") && <FieldLabel title={t("settings.providers.thinkingStyle", "Reasoning parameter format")}>
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button type="button" variant="outline" className="h-9 w-full justify-between rounded-full ps-4 pe-3 text-[13px]">
                  <span className="font-mono text-[12px]">{styleLabel(form.thinkingStyle)}</span>
                  <ChevronDown className="h-3.5 w-3.5 text-muted-foreground" aria-hidden />
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="start" className="min-w-[220px]">
                {styles.map((thinkingStyle) => (
                  <DropdownMenuItem key={thinkingStyle || "default"} onSelect={() => onChange({ thinkingStyle })} className="font-mono text-[12px]">
                    {styleLabel(thinkingStyle)}
                  </DropdownMenuItem>
                ))}
              </DropdownMenuContent>
            </DropdownMenu>
          </FieldLabel>}
          {fields.includes("use_proxy") && <ProxySettingsControl className="px-3 py-2 md:col-span-2" checked={form.useProxy}
            onChange={(useProxy) => onChange({ useProxy })} onConfigure={onConfigureProxy} />}
          {awsField("region", t("settings.providers.region", "Region"), "us-east-1")}
          {awsField("profile", t("settings.providers.profile", "AWS profile"), "default")}
          <ProviderParameterFields fields={fields} form={form} onChange={onChange} />
        </div>
      </div>
    </DisclosureContent>
  </div>;
}
