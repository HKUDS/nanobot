import { SettingsSaveButton } from "@/components/settings/shared/SettingsSaveButton";
import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type InputHTMLAttributes, type ReactNode } from "react";
import { AnimatePresence, m } from "motion/react";
import { LoadingRing } from "@/components/ui/loading-ring";
import { DisclosureContent } from "@/components/ui/disclosure";
import {
  ChevronDown,
  ChevronLeft,
  Clipboard,
  ExternalLink,
  Eye,
  EyeOff,
  Globe2,
  Pencil,
  Plus,
  Zap,
} from "@/icons";
import { useTranslation } from "react-i18next";

import type { ProviderOperation } from "@/components/settings/models/useModelSettingsState";
import { registerProviderModalToast } from "@/components/settings/models/providerToast";
import { ProviderIcon } from "@/components/settings/shared/ProviderIcon";
import { ProviderEndpointPicker } from "@/components/settings/models/ProviderEndpointPicker";
import { ProviderSearchList } from "@/components/settings/models/ProviderSearchList";
import { CapabilityInstallNotice } from "@/components/settings/shared/SettingsControls";
import { ToggleButton } from "@/components/ui/toggle-button";
import { SegmentedControl } from "@/components/ui/segmented-control";
import { ModelAPIControl } from "@/components/settings/models/ModelAPIControl";
import { ProviderAPIControl } from "@/components/settings/models/ProviderAPIControl";
import { Button, buttonVariants } from "@/components/ui/button";
import { LocalToastViewport, PersistentToast, ToastProvider, useToast, type ToastNotice } from "@/components/ui/toast";
import { BLUR_MORPH_TRANSITION } from "@/components/ui/motion-presets";
import { AnimatedPresencePanel, BlurMorph, MorphCopyIcon, SlideSwap, useMotionAllowed } from "@/components/ui/motion-primitives";
import { SettingsHint } from "@/components/settings/shared/SettingsHint";
import { ProxySettingsControl } from "@/components/settings/shared/ProxySettingsControl";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Input } from "@/components/ui/input";
import { SheetContent } from "@/components/ui/sheet";
import { FloatingPortalContext } from "@/components/ui/floating-portal";
import { Textarea } from "@/components/ui/textarea";
import { ProviderParameterFields } from "@/components/settings/models/ProviderParameterFields";
import {
  CUSTOM_PROVIDER_CREATION_KEY,
  emptyCustomProviderDraft,
  selectedEndpoint,
  parseProviderObject,
  providerFormFromRow,
  providerJsonValue,
  providerSetupChoices,
  type CustomProviderDraft,
  type ProviderAdvancedField,
  type ProviderForm,
} from "@/components/settings/models/providerForm";
import { useMediaQuery } from "@/hooks/useMediaQuery";
import { Scrollbar } from "@/components/ui/scrollbar";
import { cn } from "@/lib/utils";
import { copyTextToClipboard } from "@/lib/clipboard";
import type {
  NanobotFeaturesPayload,
  ModelAPIConfig,
  ProviderConnectionTestPayload,
  ProviderConnectionTestRequest,
  ProviderOAuthAuthorizationRequired,
  SettingsPayload,
} from "@/lib/types";
import {
  applyProviderRequestOption,
  isProviderRequestOptionEnabled,
  providerRequestOptions,
  type ProviderRequestOptionId,
  type ProviderRequestOptionSpec,
} from "../../../../../packages/client-events/provider-catalog";

const OAUTH_PROXY_PROVIDERS = new Set(["openai_codex", "xai_grok"]);
const PROVIDER_REQUEST_OPTION_COPY: Record<ProviderRequestOptionId, {
  titleKey: string;
  title: string;
  helpKey: string;
  help: string;
}> = {
  codex_fast: {
    titleKey: "settings.providers.capabilityFastMode",
    title: "Fast",
    helpKey: "settings.providers.capabilityFastModeHelp",
    help: "Faster responses, increased usage.",
  },
  openai_search: {
    titleKey: "settings.providers.capabilityOpenAISearch",
    title: "OpenAI web search",
    helpKey: "settings.providers.capabilityOpenAISearchHelp",
    help: "Allow compatible Responses API models to search the web. Search activity appears in chat.",
  },
  grok_x_search: {
    titleKey: "settings.providers.capabilityXSearch",
    title: "X Search",
    helpKey: "settings.providers.capabilityXSearchHelp",
    help: "Allow supported Grok models to use xAI-hosted X Search. Search activity appears in chat.",
  },
};
const CUSTOM_PROVIDER_ADVANCED_FIELDS: ProviderAdvancedField[] = [
  "extra_headers",
  "extra_body",
  "extra_query",
  "use_proxy",
  "thinking_style",
];

function updateProviderRequestOption(
  option: ProviderRequestOptionSpec,
  enabled: boolean,
  form: ProviderForm,
): Partial<ProviderForm> {
  const applied = applyProviderRequestOption(option, parseProviderObject(form.extraBody), enabled);
  return {
    extraBody: providerJsonValue(applied.extraBody),
    ...(applied.forceResponses
      ? { api: { supported_apis: ["responses"], preferred_api: "responses" } satisfies ModelAPIConfig }
      : {}),
  };
}

function ProviderApiKeyLabel({
  htmlFor,
  optional,
  onCancelEdit,
}: {
  htmlFor?: string;
  optional: boolean;
  onCancelEdit?: () => void;
}) {
  const { t } = useTranslation();
  return (
    <div className="flex items-center justify-between gap-2 px-3 text-[12px] font-medium text-muted-foreground">
      <label htmlFor={htmlFor}>{t("settings.byok.apiKey")}</label>
      <div className="flex items-center gap-2">
        {onCancelEdit ? (
          <button
            type="button"
            onClick={onCancelEdit}
            className="font-medium text-muted-foreground underline-offset-2 transition-colors hover:text-foreground hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring rounded-sm"
          >
            {t("settings.byok.keepExistingKey", { defaultValue: "Keep existing" })}
          </button>
        ) : null}
        {optional ? (
          <span className="font-normal text-muted-foreground/80">
            {t("settings.providers.optional", { defaultValue: "Optional" })}
          </span>
        ) : null}
      </div>
    </div>
  );
}

function ProviderApiKeyInput({
  id,
  value,
  hint,
  visible,
  onChange,
  onToggle,
  onEdit,
  className,
  ...inputProps
}: {
  id?: string;
  value: string;
  hint?: string | null;
  visible: boolean;
  onChange: (value: string) => void;
  onToggle: () => void;
  onEdit?: () => void;
  className?: string;
} & Pick<InputHTMLAttributes<HTMLInputElement>, "aria-label" | "autoComplete" | "autoCapitalize" | "autoCorrect" | "spellCheck">) {
  const { t } = useTranslation();
  const motionAllowed = useMotionAllowed();
  const inputRef = useRef<HTMLInputElement>(null);
  const wasMaskedRef = useRef(Boolean(onEdit));
  useEffect(() => {
    const masked = Boolean(onEdit);
    if (wasMaskedRef.current && !masked) {
      inputRef.current?.focus({ preventScroll: true });
    }
    wasMaskedRef.current = masked;
  }, [onEdit]);
  const Icon = onEdit ? Pencil : visible ? EyeOff : Eye;
  const iconKey = onEdit ? "edit" : visible ? "visible" : "hidden";
  const maskedClass = "flex h-9 items-center rounded-full glass-control border ps-4 pe-11 text-[13px] text-muted-foreground";
  const maskedText = hint ?? t("settings.byok.configuredKeyHint");
  const inputField = (
    <Input
      ref={inputRef}
      id={id}
      type={visible ? "text" : "password"}
      value={value}
      onChange={(event) => onChange(event.target.value)}
      placeholder={t(hint ? "settings.byok.apiKeyConfiguredPlaceholder" : "settings.byok.apiKeyPlaceholder")}
      {...inputProps}
      className="h-9 rounded-full ps-4 pe-11 text-[13px]"
    />
  );
  return (
    <div className={cn("relative", className)}>
      {motionAllowed ? (
        <AnimatePresence mode="popLayout" initial={false}>
          {onEdit ? (
            <m.div
              key="masked"
              initial={{ opacity: 0, scale: 0.96, filter: "blur(3px)" }}
              animate={{ opacity: 1, scale: 1, filter: "blur(0px)" }}
              exit={{ opacity: 0, scale: 0.96, filter: "blur(3px)" }}
              transition={BLUR_MORPH_TRANSITION}
              className={maskedClass}
            >
              {maskedText}
            </m.div>
          ) : (
            <m.div
              key="editing"
              initial={{ opacity: 0, scale: 0.96, filter: "blur(3px)" }}
              animate={{ opacity: 1, scale: 1, filter: "blur(0px)" }}
              exit={{ opacity: 0, scale: 0.96, filter: "blur(3px)" }}
              transition={BLUR_MORPH_TRANSITION}
            >
              {inputField}
            </m.div>
          )}
        </AnimatePresence>
      ) : onEdit ? (
        <div className={maskedClass}>{maskedText}</div>
      ) : inputField}
      <Button
        type="button"
        variant="ghost"
        size="icon"
        onClick={onEdit ?? onToggle}
        aria-label={onEdit
          ? t("settings.byok.editApiKey", { defaultValue: "Edit API key" })
          : t(visible ? "settings.byok.hideApiKey" : "settings.byok.showApiKey")}
        className="absolute end-1 top-1/2 h-7 w-7 -translate-y-1/2 rounded-full text-muted-foreground hover:text-foreground"
      >
        <BlurMorph contentKey={iconKey} variant="icon">
          <Icon className="h-3.5 w-3.5" aria-hidden />
        </BlurMorph>
      </Button>
    </div>
  );
}

function ProviderTestConnectionButton({
  testing,
  disabled,
  onClick,
}: {
  testing: boolean;
  disabled: boolean;
  onClick: () => void;
}) {
  const { t } = useTranslation();
  return (
    <Button
      type="button"
      size="sm"
      variant="outline"
      onClick={onClick}
      disabled={disabled || testing}
      className="mr-auto rounded-full"
    >
      {testing ? <LoadingRing className="mr-1.5 h-3.5 w-3.5" /> : null}
      {testing
        ? t("settings.providers.testingConnection", { defaultValue: "Testing..." })
        : t("settings.providers.testConnection", { defaultValue: "Test connection" })}
    </Button>
  );
}

export function ProviderOAuthLoginDialog({
  flow,
  providerLabel,
  authorizationResponse,
  completing,
  error,
  remoteBrowserAccess,
  onAuthorizationResponseChange,
  onOpenAuthorization,
  onComplete,
  onClose,
}: {
  flow: ProviderOAuthAuthorizationRequired | null;
  providerLabel: string;
  authorizationResponse: string;
  completing: boolean;
  error: string | null;
  remoteBrowserAccess: boolean;
  onAuthorizationResponseChange: (value: string) => void;
  onOpenAuthorization: () => void;
  onComplete: () => void;
  onClose: () => void;
}) {
  const { t } = useTranslation();
  const expectsCallbackUrl = flow?.completion_input === "callback_url";
  const isDeviceCode = flow?.completion_input === "device_code";
  const [copiedCode, setCopiedCode] = useState<string | null>(null);
  const [attemptedFlow, setAttemptedFlow] = useState<typeof flow>(null);
  const missingResponse = Boolean(flow && attemptedFlow === flow && !authorizationResponse.trim());
  const inputId = expectsCallbackUrl ? "provider-oauth-callback" : "provider-oauth-code";
  const inputLabel = expectsCallbackUrl
    ? t("settings.oauth.callbackUrl")
    : t("settings.oauth.authorizationCode");

  return (
    <Dialog
      open={Boolean(flow)}
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <DialogContent className="w-[min(calc(100vw-2rem),28rem)]">
        <form
          className="space-y-4"
          onSubmit={(event) => {
            event.preventDefault();
            if (completing || isDeviceCode || !flow) return;
            if (!authorizationResponse.trim()) { setAttemptedFlow(flow); document.getElementById(inputId)?.focus(); return; }
            onComplete();
          }}
        >
          <DialogHeader>
            <DialogTitle>{providerLabel}</DialogTitle>
            <DialogDescription>
              {isDeviceCode
                ? t("settings.oauth.deviceCodeHelp")
                : expectsCallbackUrl
                ? remoteBrowserAccess
                  ? t("settings.oauth.remoteCallbackHelp")
                  : t("settings.oauth.localCallbackHelp")
                : remoteBrowserAccess
                  ? t("settings.oauth.remoteCodeHelp")
                  : t("settings.oauth.localCodeHelp")}
            </DialogDescription>
          </DialogHeader>
          <div className="flex items-center gap-2 rounded-control border border-border/45 bg-muted/35 px-3 py-2.5 text-[12px] text-muted-foreground">
            {expectsCallbackUrl && remoteBrowserAccess ? (
              <Clipboard className="h-3.5 w-3.5 shrink-0" aria-hidden />
            ) : (
              <LoadingRing className="h-3.5 w-3.5 shrink-0" />
            )}
            <span>
              {isDeviceCode
                ? t("settings.oauth.waitingForDeviceApproval")
                : expectsCallbackUrl && remoteBrowserAccess
                ? t("settings.oauth.pasteCallbackToContinue")
                : t("settings.oauth.waitingForCallback")}
            </span>
          </div>
          {isDeviceCode ? (
            <div className="space-y-2">
              <label htmlFor="provider-device-code" className="block text-xs font-medium text-foreground">
                {t("settings.oauth.deviceCode")}
              </label>
              <div className="flex items-center gap-2">
                <Input
                  id="provider-device-code"
                  value={flow?.user_code ?? ""}
                  readOnly
                  onFocus={(event) => event.target.select()}
                  className="h-12 text-center font-mono text-xl tracking-widest"
                />
                <Button type="button" variant="outline" onClick={async () => {
                  if (flow?.user_code && await copyTextToClipboard(flow.user_code)) {
                    setCopiedCode(flow.flow_id);
                  }
                }}>
                  <MorphCopyIcon icon={Clipboard} copied={copiedCode === flow?.flow_id} className="mr-2 h-4 w-4" />
                  <BlurMorph contentKey={copiedCode === flow?.flow_id ? "copied" : "copy"} inline>
                    {copiedCode === flow?.flow_id ? t("code.copied") : t("code.copy")}
                  </BlurMorph>
                </Button>
              </div>
            </div>
          ) : <div className="space-y-2">
            <label
              htmlFor={inputId}
              className="block text-xs font-medium text-foreground"
            >
              {inputLabel}
            </label>
            {expectsCallbackUrl ? (
              <Textarea
                id={inputId} aria-invalid={missingResponse} aria-describedby={missingResponse ? `${inputId}-error` : undefined}
                value={authorizationResponse}
                onChange={(event) => onAuthorizationResponseChange(event.target.value)}
                placeholder={t("settings.oauth.callbackUrlPlaceholder")}
                aria-label={inputLabel}
                autoComplete="off"
                spellCheck={false}
                className="min-h-[88px] resize-none break-all font-mono text-[12px] leading-5"
              />
            ) : (
              <Input
                id={inputId} aria-invalid={missingResponse} aria-describedby={missingResponse ? `${inputId}-error` : undefined}
                value={authorizationResponse}
                onChange={(event) => onAuthorizationResponseChange(event.target.value)}
                placeholder={inputLabel}
                aria-label={inputLabel}
                autoComplete="off"
                spellCheck={false}
              />
            )}
          </div>}
          {missingResponse && <p id={`${inputId}-error`} role="alert" className="text-xs leading-5 text-destructive">{t("common.enterField", { field: inputLabel, defaultValue: "Enter {{field}}." })}</p>}
          {error ? (
            <p
              role="alert"
              className="text-xs leading-5 text-destructive"
            >
              {error}
            </p>
          ) : null}
          <DialogFooter>
            <Button type="button" variant="outline" onClick={onOpenAuthorization}>
              <ExternalLink className="mr-2 h-4 w-4" aria-hidden />
              {isDeviceCode
                ? t("settings.oauth.openGitHub")
                : expectsCallbackUrl
                ? t("settings.oauth.openChatGPT")
                : t("settings.oauth.signIn")}
            </Button>
            {!isDeviceCode ? <Button type="submit" disabled={completing}>
              {completing ? t("settings.oauth.signingIn") : t("settings.oauth.finishSignIn")}
            </Button> : null}
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

function ProviderRequestOptions({
  providerName,
  form,
  apiConfigurable,
  onChange,
}: {
  providerName: string;
  form: ProviderForm;
  apiConfigurable: boolean;
  onChange: (value: Partial<ProviderForm>) => void;
}) {
  const { t } = useTranslation();
  const options = providerRequestOptions(providerName, apiConfigurable);
  if (options.length === 0) return null;
  const extraBody = parseProviderObject(form.extraBody) ?? {};

  const tx = (key: string, fallback: string) => t(key, { defaultValue: fallback });

  return (
    <div className="overflow-hidden rounded-floating border border-border/45 bg-background/75">
      {options.map((option) => {
        const copy = PROVIDER_REQUEST_OPTION_COPY[option.id];
        const title = tx(copy.titleKey, copy.title);
        const Icon = option.kind === "priority" ? Zap : Globe2;
        const checked = isProviderRequestOptionEnabled(option, extraBody);
        return (
          <div
            key={copy.titleKey}
            className="flex items-center justify-between gap-4 px-4 py-3"
          >
            <div className="flex min-w-0 items-center gap-3">
              <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-muted/70 text-muted-foreground">
                <Icon className="h-4 w-4" aria-hidden />
              </span>
              <div className="min-w-0">
                <div className="text-[13px] font-semibold text-foreground">
                  {option.kind === "priority"
                    ? <SettingsHint description={tx(copy.helpKey, copy.help)}>{title}</SettingsHint>
                    : title}
                </div>
                {option.kind !== "priority" ? (
                  <p className="mt-0.5 text-[12px] leading-5 text-muted-foreground">
                    {tx(copy.helpKey, copy.help)}
                  </p>
                ) : null}
              </div>
            </div>
            <ToggleButton
              checked={checked}
              onChange={(enabled) => onChange(
                updateProviderRequestOption(option, enabled, form),
              )}
              ariaLabel={title}
              label={checked ? tx("settings.values.on", "On") : tx("settings.values.off", "Off")}
            />
          </div>
        );
      })}
    </div>
  );
}

function ProviderAdvancedOptions({
  onConfigureProxy,
  fields,
  form,
  onChange,
  children,
}: {
  onConfigureProxy?: () => void;
  fields: ProviderAdvancedField[];
  form: ProviderForm;
  onChange: (value: Partial<ProviderForm>) => void;
  children?: ReactNode;
}) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const enabled = new Set(fields);
  const contentId = useId();
  if (enabled.size === 0 && !children) return null;

  const tx = (key: string, fallback: string) => t(key, { defaultValue: fallback });
  const thinkingStyleOptions = [
    { value: "", label: tx("settings.values.default", "Default") },
    { value: "thinking_type", label: "thinking_type" },
    { value: "enable_thinking", label: "enable_thinking" },
    { value: "reasoning_split", label: "reasoning_split" },
  ];

  return (
    <div className="space-y-1">
      <button
        type="button"
        aria-expanded={open}
        aria-controls={contentId}
        onClick={() => setOpen((value) => !value)}
        className="flex min-h-[48px] w-full items-center justify-between gap-4 px-3 py-2.5 text-left transition-colors hover:text-foreground"
      >
        <span className="text-[13px] font-medium text-foreground">
          {tx("settings.providers.advancedOptions", "Advanced options")}
        </span>
        <ChevronDown
          className={cn(
            "h-4 w-4 shrink-0 text-muted-foreground transition-transform duration-200 motion-reduce:transition-none",
            open && "rotate-180",
          )}
          aria-hidden
        />
      </button>
      <DisclosureContent id={contentId} open={open}>
        <div className="space-y-3 py-3">
          {children}
          <div className="grid gap-3 md:grid-cols-2">
            {enabled.has("thinking_style") ? (
              <label className="block space-y-1.5">
                <span className="block px-3 text-[12px] font-medium text-muted-foreground">
                  {tx("settings.providers.thinkingStyle", "Reasoning parameter format")}
                </span>
                <DropdownMenu>
                  <DropdownMenuTrigger asChild>
                    <Button
                      type="button"
                      variant="outline"
                      className="h-9 w-full justify-between rounded-full ps-4 pe-3 text-[13px]"
                    >
                      <span className="font-mono text-[12px]">
                        {thinkingStyleOptions.find(
                          (option) => option.value === form.thinkingStyle,
                        )?.label ?? form.thinkingStyle}
                      </span>
                      <ChevronDown
                        className="h-3.5 w-3.5 text-muted-foreground"
                        aria-hidden
                      />
                    </Button>
                  </DropdownMenuTrigger>
                  <DropdownMenuContent align="start" className="min-w-[220px]">
                    {thinkingStyleOptions.map((option) => (
                      <DropdownMenuItem
                        key={option.value || "default"}
                        onSelect={() => onChange({ thinkingStyle: option.value })}
                        className="font-mono text-[12px]"
                      >
                        {option.label}
                      </DropdownMenuItem>
                    ))}
                  </DropdownMenuContent>
                </DropdownMenu>
              </label>
            ) : null}
            {enabled.has("use_proxy") ? (
              <ProxySettingsControl
                className="px-3 py-2 md:col-span-2"
                checked={form.useProxy}
                onChange={(useProxy) => onChange({ useProxy })}
                onConfigure={onConfigureProxy}
              />
            ) : null}
            {enabled.has("region") ? (
              <label className="block space-y-1.5">
                <span className="block px-3 text-[12px] font-medium text-muted-foreground">
                  {tx("settings.providers.region", "Region")}
                </span>
                <Input
                  value={form.region}
                  onChange={(event) => onChange({ region: event.target.value })}
                  placeholder="us-east-1"
                  autoCapitalize="none"
                  autoComplete="off"
                  autoCorrect="off"
                  spellCheck={false}
                  className="h-9 rounded-full font-mono text-[12px]"
                />
              </label>
            ) : null}
            {enabled.has("profile") ? (
              <label className="block space-y-1.5">
                <span className="block px-3 text-[12px] font-medium text-muted-foreground">
                  {tx("settings.providers.profile", "AWS profile")}
                </span>
                <Input
                  value={form.profile}
                  onChange={(event) => onChange({ profile: event.target.value })}
                  placeholder="default"
                  autoCapitalize="none"
                  autoComplete="off"
                  autoCorrect="off"
                  spellCheck={false}
                  className="h-9 rounded-full font-mono text-[12px]"
                />
              </label>
            ) : null}
            <ProviderParameterFields fields={fields} form={form} onChange={onChange} />
          </div>
        </div>
      </DisclosureContent>

    </div>
  );
}

export type ProviderSettingsEntry =
  | { kind: "manage" | "add" }
  | { kind: "edit"; provider: string };

type ProviderSettingsView =
  | { kind: "list" | "picker" | "custom" }
  | { kind: "provider"; name: string; adding: boolean };

interface ProvidersSettingsProps {
  entry: ProviderSettingsEntry;
  onConfigureProxy?: () => void;
  onClose: () => void;
  onCloseAutoFocus: (event: Event) => void;
  onProviderAdded?: (provider: string) => void;
  settings: SettingsPayload;
  nanobotFeatures: NanobotFeaturesPayload | null;
  featureAction: string | null;
  capabilityError: string | null;
  providerForms: Record<string, ProviderForm>;
  visibleProviderKeys: Record<string, boolean>;
  editingProviderKeys: Record<string, boolean>;
  providerSaving: string | null;
  showBrandLogos: boolean;
  remoteBrowserAccess: boolean;
  onResetProviderDraft: (provider: string) => void;
  onToggleProviderKey: (provider: string) => void;
  onToggleProviderKeyEditing: (provider: string) => void;
  onChangeProviderForm: (provider: string, value: Partial<ProviderForm>) => void;
  onSaveProvider: (provider: string) => Promise<boolean>;
  onCreateCustomProvider: (draft: CustomProviderDraft) => Promise<SettingsPayload | null>;
  onTestProvider?: (params: ProviderConnectionTestRequest) => Promise<ProviderConnectionTestPayload | null>;
  providerOperation?: ProviderOperation | null;
  onProviderOAuthLogin: (provider: string) => void;
  onProviderOAuthLogout: (provider: string) => void;
}

export function ProvidersSettings(props: ProvidersSettingsProps) {
  return (
    <ToastProvider scopeKey="providers">
      <ProvidersSettingsContent {...props} />
    </ToastProvider>
  );
}

function ProvidersSettingsContent({
  onConfigureProxy,
  entry,
  onClose,
  onCloseAutoFocus,
  onProviderAdded,
  settings,
  nanobotFeatures,
  featureAction,
  capabilityError,
  providerForms,
  visibleProviderKeys,
  editingProviderKeys,
  providerSaving,
  showBrandLogos,
  remoteBrowserAccess,
  onResetProviderDraft,
  onToggleProviderKey,
  onToggleProviderKeyEditing,
  onChangeProviderForm,
  onSaveProvider,
  onCreateCustomProvider,
  onTestProvider,
  providerOperation,
  onProviderOAuthLogin,
  onProviderOAuthLogout,
}: ProvidersSettingsProps) {
  const { t } = useTranslation();
  const tx = (key: string, fallback: string) => t(key, { defaultValue: fallback });
  const showModalToast = useToast();
  useLayoutEffect(() => {
    if (!showModalToast) return;
    return registerProviderModalToast(showModalToast);
  }, [showModalToast]);
  const apiKeyInputId = useId();
  const customApiKeyInputId = useId();
  const [signOutConfirmProvider, setSignOutConfirmProvider] =
    useState<SettingsPayload["providers"][number] | null>(null);
  const [view, setView] = useState<ProviderSettingsView>(() => entry.kind === "edit"
    ? { kind: "provider", name: entry.provider, adding: false }
    : { kind: entry.kind === "manage" ? "list" : "picker" });
  const [stepDirection, setStepDirection] = useState(1);
  const navigateView = (next: ProviderSettingsView, direction: number) => {
    setStepDirection(direction);
    setView(next);
  };
  const lastProvider = useRef<string | null>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const scrollTop = useRef({ list: 0, picker: 0 });
  const lastChoice = useRef<string>();
  useLayoutEffect(() => {
    if (listRef.current && (view.kind === "list" || view.kind === "picker")) {
      listRef.current.scrollTop = scrollTop.current[view.kind];
    }
  }, [view.kind]);
  const [providerSearch, setProviderSearch] = useState("");
  const [customProviderKeyVisible, setCustomProviderKeyVisible] = useState(false);
  const [customProviderDraft, setCustomProviderDraft] = useState<CustomProviderDraft>(
    emptyCustomProviderDraft,
  );
  const [providerTesting, setProviderTesting] = useState(false);
  const [providerTestResult, setProviderTestResult] = useState<Pick<ToastNotice, "tone" | "message"> | null>(null);
  const testRequestIdRef = useRef(0);
  const clearTestResult = () => {
    testRequestIdRef.current += 1;
    setProviderTesting(false);
    setProviderTestResult(null);
  };
  const runConnectionTest = async (form: ProviderForm, provider?: SettingsPayload["providers"][number]) => {
    if (!onTestProvider || providerTesting || providerSaving) return;
    const requestId = ++testRequestIdRef.current;
    setProviderTestResult(null);
    setProviderTesting(true);
    try {
      const savedBase = (provider?.api_base || provider?.default_api_base || "").replace(/\/+$/, "");
      const nextBase = (form.apiBase.trim() || provider?.default_api_base || "").replace(/\/+$/, "");
      const clearOptionalKey = !!provider?.api_key_hint
        && !(provider.api_key_required ?? true)
        && nextBase !== savedBase
        && !form.apiKey.trim();
      const result = await onTestProvider({
        provider: provider?.name ?? "custom",
        apiKey: form.apiKey.trim() || (clearOptionalKey ? "" : undefined),
        apiBase: form.apiBase.trim(),
        api: !provider || provider.provider_api_configurable ? form.api : undefined,
        use_proxy: form.useProxy,
        extraHeaders: form.extraHeaders.trim(),
        extraQuery: form.extraQuery.trim(),
      });
      if (testRequestIdRef.current !== requestId || !result) return;
      const message = result.verification ? t(`settings.providers.connectionTest.${result.verification}`)
        : result.ok ? (result.model_count > 0
          ? t("settings.providers.connectionSucceededModels", { count: result.model_count })
          : t("settings.providers.connectionSucceeded"))
        : t("settings.providers.connectionFailed");
      setProviderTestResult({
        tone: result.verification === "reachable" ? "info" : result.ok ? "success" : "error",
        message,
      });
    } catch {
      if (testRequestIdRef.current !== requestId) return;
      setProviderTestResult({ tone: "error", message: t("settings.providers.connectionTest.failed") });
    } finally {
      if (testRequestIdRef.current === requestId) setProviderTesting(false);
    }
  };
  const connectionNotice = (
    <AnimatedPresencePanel open={!!providerTestResult}>
      {providerTestResult ? (
        <div className="[&_[role=alert]]:whitespace-normal [&_[role=status]]:whitespace-normal">
          <PersistentToast {...providerTestResult} />
        </div>
      ) : null}
    </AnimatedPresencePanel>
  );
  const configuredProviders = settings.providers.filter((provider) => provider.configured);
  const unconfiguredProviders = useMemo(() => providerSetupChoices(settings.providers), [settings.providers]);
  const customProviderSaving = providerSaving === CUSTOM_PROVIDER_CREATION_KEY;
  const selectedProvider = view.kind === "provider"
    ? settings.providers.find((provider) => provider.name === view.name)
    : null;
  const setupChoice = view.kind === "provider" && view.adding
    ? unconfiguredProviders.find((choice) => choice.variants.some((row) => row.name === view.name))
    : undefined;
  useEffect(() => {
    if (view.kind === "provider" && view.adding && selectedProvider?.auth_type === "oauth"
      && selectedProvider.configured && !providerSaving && onProviderAdded) {
      onProviderAdded(view.name);
      onResetProviderDraft(view.name);
      onClose();
    }
  }, [view, selectedProvider?.auth_type, selectedProvider?.configured, providerSaving, onProviderAdded, onResetProviderDraft, onClose]);
  const closePanel = () => {
    clearTestResult();
    if (view.kind === "provider") onResetProviderDraft(view.name);
    onClose();
  };
  const returnToOrigin = () => {
    clearTestResult();
    if (entry.kind === "manage") navigateView({ kind: "list" }, -1);
    else onClose();
  };
  const returnFromEditor = () => {
    clearTestResult();
    if (view.kind === "provider") onResetProviderDraft(view.name);
    returnToOrigin();
  };
  const goBack = () => {
    clearTestResult();
    if (view.kind === "provider") onResetProviderDraft(view.name);
    navigateView({ kind: view.kind === "custom" || (view.kind === "provider" && view.adding)
      ? "picker" : "list" }, -1);
  };
  const editProvider = (provider: string, adding: boolean) => {
    clearTestResult();
    lastProvider.current = provider;
    onResetProviderDraft(provider);
    navigateView({ kind: "provider", name: provider, adding }, 1);
  };
  const saveProvider = async (provider: string) => {
    if (await onSaveProvider(provider)) {
      if (selectedProvider?.auth_type === "oauth" && !selectedProvider.configured) return;
      if (view.kind === "provider" && view.adding) onProviderAdded?.(provider);
      returnToOrigin();
    }
  };
  const beginCustomProviderCreation = () => {
    clearTestResult();
    setCustomProviderDraft(emptyCustomProviderDraft());
    setCustomProviderKeyVisible(false);
    navigateView({ kind: "custom" }, 1);
  };
  const saveCustomProvider = async () => {
    if (customProviderSaving) return;
    const payload = await onCreateCustomProvider(customProviderDraft);
    if (payload) {
      if (payload.created_provider) onProviderAdded?.(payload.created_provider);
      lastProvider.current = payload.created_provider ?? null;
      returnToOrigin();
    }
  };
  const renderProviderForm = (provider: SettingsPayload["providers"][number]) => {
    const form = providerForms[provider.name] ?? providerFormFromRow(provider);
    const savedForm = providerFormFromRow(provider);
    const changedFields = (Object.keys(savedForm) as Array<keyof ProviderForm>).filter(key =>
      key === "api" ? JSON.stringify(form.api) !== JSON.stringify(savedForm.api) : form[key] !== savedForm[key]);
    const unchanged = provider.configured && !changedFields.length;
    const saving = providerSaving === provider.name;
    const isOauthProvider = provider.auth_type === "oauth";
    const oauthAuthenticated = provider.configured;
    const supportsOauthAdvancedSettings =
      isOauthProvider && OAUTH_PROXY_PROVIDERS.has(provider.name);
    const keyVisible = !!visibleProviderKeys[provider.name];
    const apiKeyRequired = provider.api_key_required ?? true;
    const apiKey = form.apiKey.trim();
    const apiBase = form.apiBase.trim();
    const destinationChanged = !!provider.api_key_hint &&
      (apiBase || provider.default_api_base || "").replace(/\/+$/, "") !== savedForm.apiBase.replace(/\/+$/, "");
    const needsNewKey = destinationChanged && apiKeyRequired && !apiKey;
    const editingKey = destinationChanged || !!apiKey || !provider.api_key_hint || !!editingProviderKeys[provider.name];
    const endpoints = provider.endpoint_presets;
    const endpoint = endpoints && selectedEndpoint(endpoints, apiBase);
    const variants = setupChoice?.variants ?? [provider];
    const choices = endpoints?.protocol ? endpoints.choices
      : variants.flatMap((row) => row.endpoint_presets?.choices ?? []);
    const changeVariant = (name: string, apiBase?: string) => {
      const next = setupChoice?.variants.find((row) => row.name === name);
      if (!next?.endpoint_presets || next.name === provider.name || saving) return;
      const mappedBase = apiBase ?? next.endpoint_presets.choices.find((choice) =>
        choice.region === endpoint?.region && choice.plan === endpoint.plan)?.api_base;
      const edits = Object.fromEntries(changedFields.map((key) => [key, form[key]]));
      onResetProviderDraft(provider.name);
      editProvider(next.name, true);
      onChangeProviderForm(next.name, {
        ...edits,
        ...(mappedBase && { apiBase: mappedBase }),
      });
    };
    const changeEndpoint = (apiBase: string) => {
      clearTestResult();
      const target = !endpoints?.protocol && variants.find((row) =>
        row.endpoint_presets && selectedEndpoint(row.endpoint_presets, apiBase));
      if (target && target.name !== provider.name) changeVariant(target.name, apiBase);
      else onChangeProviderForm(provider.name, { apiBase });
    };
    const advancedFields = provider.advanced_fields ?? [];
    const oauthSettingsDirty = isOauthProvider && (
      form.useProxy !== (provider.use_proxy ?? false)
      || form.extraBody.trim() !== providerJsonValue(provider.extra_body).trim()
    );
    const oauthSettingsSaving = saving && providerOperation?.action === "save";
    const oauthSigningIn = saving && providerOperation?.action === "login";
    const oauthSigningOut = saving && providerOperation?.action === "logout";
    const missingRequiredApiKey = !isOauthProvider && apiKeyRequired && !provider.configured && !apiKey;
    const hasOptionalProviderSetting = Boolean(
      apiKey
      || apiBase
      || form.useProxy
      || form.extraHeaders.trim()
      || form.extraBody.trim()
      || form.extraQuery.trim()
      || form.thinkingStyle.trim()
      || form.region.trim()
      || form.profile.trim(),
    );
    const missingOptionalCredential =
      !isOauthProvider
      && !apiKeyRequired
      && !provider.configured
      && !hasOptionalProviderSetting;
    const supportName = provider.name === "bedrock"
      ? "bedrock"
      : provider.name === "azure_openai"
        ? "azure"
        : null;
    const supportFeature = supportName
      ? (nanobotFeatures?.features ?? []).find((feature) => feature.name === supportName)
      : null;
    return (
      <>
            {supportFeature && !supportFeature.installed ? (
              <CapabilityInstallNotice
                title={tx("settings.capabilities.providerSupport", "Provider dependencies")}
                description={tx(
                  "settings.capabilities.providerInstallOnSave",
                  "Required packages will be installed automatically when you save this provider.",
                )}
                installing={featureAction === `enable:${supportName}`}
              />
            ) : null}
            {supportName && capabilityError ? (
              <p role="alert" className="text-[12px] text-destructive">{capabilityError}</p>
            ) : null}
            {provider.name === "google_ai_plan" ? (
              <code>nanobot provider {oauthAuthenticated ? "logout" : "login"} google-ai-plan</code>
            ) : isOauthProvider ? (
              <>
                <div className="flex flex-col gap-3 rounded-floating border border-border/45 bg-background/75 px-4 py-3 sm:flex-row sm:items-center sm:justify-between">
                  <div className="min-w-0">
                    {!oauthAuthenticated ? (
                      <p className="text-[13px] font-semibold text-foreground">
                        {tx("settings.oauth.authentication", "OAuth authentication")}
                      </p>
                    ) : null}
                    <p className={oauthAuthenticated ? "text-[13px] text-foreground" : "mt-1 text-[12px] text-muted-foreground"}>
                      {oauthAuthenticated
                        ? t("settings.oauth.signedIn")
                        : provider.name === "openai_codex" && remoteBrowserAccess
                          ? tx(
                              "settings.oauth.codexRemoteSignInHelp",
                              "Sign in through this browser, then paste the full localhost callback URL back into nanobot.",
                            )
                          : provider.name === "xai_grok" && remoteBrowserAccess
                          ? tx(
                              "settings.oauth.remoteSignInHelp",
                              "Select Sign in to open xAI on your computer, then paste the authorization code shown after login.",
                            )
                          : tx("settings.oauth.signInHelp", "Sign in from this device; no API key is stored in config.")}
                    </p>
                  </div>
                  <div className="flex shrink-0 justify-end gap-2">
                    {oauthAuthenticated ? (
                      <Button
                        size="sm"
                        variant="ghost"
                        onClick={() => setSignOutConfirmProvider(provider)}
                        disabled={saving}
                        className="rounded-full"
                      >
                        {oauthSigningOut ? (
                          <LoadingRing className="mr-1.5 h-3.5 w-3.5" />
                        ) : null}
                        {oauthSigningOut
                          ? tx("settings.oauth.signingOut", "Signing out...")
                          : tx("settings.oauth.signOut", "Sign out")}
                      </Button>
                    ) : null}
                    <Button
                      size="sm"
                      variant="outline"
                      onClick={() => onProviderOAuthLogin(provider.name)}
                      disabled={saving || oauthSettingsDirty || !provider.oauth_login_supported}
                      title={
                        oauthSettingsDirty
                          ? tx(
                              "settings.providers.saveAdvancedBeforeSignIn",
                              "Save advanced changes before signing in.",
                            )
                          : undefined
                      }
                      className="rounded-full"
                    >
                      {oauthSigningIn ? (
                        <LoadingRing className="mr-1.5 h-3.5 w-3.5" />
                      ) : null}
                      {oauthSigningIn
                        ? tx("settings.oauth.signingIn", "Signing in...")
                        : oauthAuthenticated
                          ? tx("settings.oauth.signInAgain", "Sign in again")
                          : tx("settings.oauth.signIn", "Sign in")}
                    </Button>
                  </div>
                </div>
                <ProviderRequestOptions
                  providerName={provider.name}
                  apiConfigurable={provider.provider_api_configurable === true}
                  form={form}
                  onChange={(value) => onChangeProviderForm(provider.name, value)}
                />
                {supportsOauthAdvancedSettings ? (
                  <ProviderAdvancedOptions
                    onConfigureProxy={onConfigureProxy}
                    fields={advancedFields}
                    form={form}
                    onChange={(value) => onChangeProviderForm(provider.name, value)}
                  />
                ) : null}
                <div className="flex flex-wrap items-center justify-end gap-2 py-3">
                  <Button size="sm" variant="ghost" onClick={returnFromEditor}
                    disabled={saving} className="rounded-full">
                    {t("settings.actions.cancel")}
                  </Button>
                  {supportsOauthAdvancedSettings ? (
                    <SettingsSaveButton size="sm" variant="outline" onSave={() => saveProvider(provider.name)}
                      disabled={saving} reason={!oauthSettingsDirty && t("common.noChanges", "No changes to save.")} className="rounded-full">
                      {oauthSettingsSaving ? <LoadingRing className="mr-1.5 h-3.5 w-3.5" /> : null}
                      {oauthSettingsSaving
                        ? t("settings.actions.saving")
                        : tx("settings.providers.saveProvider", "Save provider")}
                    </SettingsSaveButton>
                  ) : null}
                </div>
              </>
            ) : (
              <>
                {endpoints && choices.length > 1 ? (
                  <fieldset disabled={saving} className="min-w-0 space-y-4">
                    <ProviderEndpointPicker choices={choices} selected={endpoint} custom={!!apiBase}
                      onChange={changeEndpoint} />
                    {endpoints.protocol && variants.length > 1 ? (
                      <div className="space-y-1.5">
                        <span className="block px-3 text-[12px] font-medium text-muted-foreground">
                          {t("settings.providers.apiProtocol")}
                        </span>
                        <SegmentedControl mode="radio" ariaLabel={t("settings.providers.apiProtocol")}
                          className="w-full" itemClassName="min-h-8 flex-1 text-[13px]"
                          value={provider.name}
                          options={variants.map((row) => ({
                            value: row.name, label: row.endpoint_presets?.protocol,
                          }))}
                          onChange={changeVariant} />
                      </div>
                    ) : null}
                  </fieldset>
                ) : null}
                {provider.is_custom ? (
                  <label className="block space-y-1.5">
                    <span className="block px-3 text-[12px] font-medium text-muted-foreground">
                      {tx("settings.providers.customProviderName", "Provider name")}
                    </span>
                    <Input
                      value={form.displayName}
                      onChange={(event) =>
                        onChangeProviderForm(provider.name, { displayName: event.target.value })
                      }
                      className="h-9 rounded-full text-[13px]"
                    />
                  </label>
                ) : null}
                <div className="space-y-1.5">
                  <ProviderApiKeyLabel
                    htmlFor={apiKeyInputId}
                    optional={!apiKeyRequired}
                    onCancelEdit={provider.api_key_hint && !destinationChanged && editingKey ? () => {
                      clearTestResult();
                      if (editingProviderKeys[provider.name]) {
                        onToggleProviderKeyEditing(provider.name);
                      } else {
                        onChangeProviderForm(provider.name, { apiKey: "" });
                      }
                    } : undefined}
                  />
                  <ProviderApiKeyInput
                    id={apiKeyInputId}
                    value={form.apiKey}
                    hint={destinationChanged ? null : provider.api_key_hint}
                    visible={keyVisible}
                    onChange={(apiKey) => {
                      clearTestResult();
                      onChangeProviderForm(provider.name, { apiKey });
                    }}
                    onToggle={() => onToggleProviderKey(provider.name)}
                    onEdit={editingKey ? undefined : () => onToggleProviderKeyEditing(provider.name)}
                  />
                  {needsNewKey ? (
                    <span className="block px-3 text-[12px] text-muted-foreground">
                      {t("settings.providers.connectionTest.reenter")}
                    </span>
                  ) : null}
                </div>
                <label className="block space-y-1.5">
                  <span className="block px-3 text-[12px] font-medium text-muted-foreground">
                    {t("settings.byok.apiBase")}
                  </span>
                  <Input
                    value={form.apiBase}
                    onChange={(event) => changeEndpoint(event.target.value)}
                    placeholder={endpoints ? t("settings.providers.chooseEndpoint")
                      : provider.default_api_base ?? t("settings.byok.apiBasePlaceholder")}
                    className="h-9 rounded-full text-[13px]"
                  />
                </label>
                <ProviderRequestOptions
                  providerName={provider.name}
                  apiConfigurable={provider.provider_api_configurable === true}
                  form={form}
                  onChange={(value) => onChangeProviderForm(provider.name, value)}
                />
                <ProviderAdvancedOptions
                  onConfigureProxy={onConfigureProxy}
                  fields={advancedFields}
                  form={form}
                  onChange={(value) => {
                    clearTestResult();
                    onChangeProviderForm(provider.name, value);
                  }}
                >
                  {provider.provider_api_configurable && (provider.name === "openai" ? (
                    <ModelAPIControl
                      provider={provider}
                      title={t("settings.providers.defaultAPI")}
                      description={t("settings.providers.openaiDefaultAPIDescription")}
                      value={form.api}
                      onChange={(api) => { clearTestResult(); onChangeProviderForm(provider.name, { api }); }}
                    />
                  ) : (
                    <ProviderAPIControl
                      value={form.api}
                      onChange={(api) => { clearTestResult(); onChangeProviderForm(provider.name, { api }); }}
                    />
                  ))}
                </ProviderAdvancedOptions>
                {connectionNotice}
                <div className="flex flex-wrap items-center justify-end gap-2">
                  {onTestProvider && provider.connection_test_supported ? (
                    <ProviderTestConnectionButton
                      testing={providerTesting}
                      disabled={saving || needsNewKey || (apiKeyRequired && editingKey && !apiKey)
                        || (!!endpoints?.require_selection && !apiBase) || (!!provider.is_custom && !apiBase)}
                      onClick={() => void runConnectionTest(form, provider)}
                    />
                  ) : null}
                  <Button
                    size="sm"
                    variant="ghost"
                    onClick={returnFromEditor}
                    disabled={saving}
                    className="rounded-full"
                  >
                    {t("settings.actions.cancel")}
                  </Button>
                  <SettingsSaveButton
                    size="sm"
                    variant="outline"
                    onSave={() => saveProvider(provider.name)} disabled={saving || needsNewKey}
                    reason={unchanged ? t("common.noChanges", "No changes to save.")
                      : endpoints?.require_selection && !apiBase ? t("settings.providers.chooseEndpoint")
                      : missingRequiredApiKey ? t("settings.providers.enterApiKey", "Enter an API key.")
                      : missingOptionalCredential ? t("settings.providers.enterConfiguration", "Enter a credential or configure a provider setting.")
                      : provider.is_custom && !form.displayName.trim() && t("common.nameRequired", "Enter a name.")}
                    className="rounded-full"
                  >
                    {saving
                      ? t("settings.actions.saving")
                      : provider.configured
                        ? tx("settings.providers.saveProvider", "Save provider")
                        : tx("settings.providers.addProvider", "Add provider")}
                  </SettingsSaveButton>
                </div>
              </>
            )}
      </>
    );
  };
  const customProviderForm = view.kind === "custom" ? (
      <div className="space-y-3">
        <label className="block space-y-1.5">
          <span className="block px-3 text-[12px] font-medium text-muted-foreground">
            {tx("settings.providers.customProviderName", "Provider name")}
          </span>
          <Input
            autoFocus
            value={customProviderDraft.name}
            onChange={(event) =>
              setCustomProviderDraft((current) => ({
                ...current,
                name: event.target.value,
              }))
            }
            placeholder={tx(
              "settings.providers.customProviderNamePlaceholder",
              "My model provider",
            )}
            className="h-9 rounded-full text-[13px]"
          />
        </label>
        <label className="block space-y-1.5">
          <span className="block px-3 text-[12px] font-medium text-muted-foreground">
            {t("settings.byok.apiBase")}
          </span>
          <Input
            value={customProviderDraft.apiBase}
            onChange={(event) => {
              clearTestResult();
              setCustomProviderDraft((current) => ({
                ...current,
                apiBase: event.target.value,
              }));
            }}
            placeholder="https://api.example.com/v1"
            autoCapitalize="none"
            autoComplete="off"
            autoCorrect="off"
            spellCheck={false}
            className="h-9 rounded-full text-[13px]"
          />
        </label>
        <div className="space-y-1.5">
          <ProviderApiKeyLabel htmlFor={customApiKeyInputId} optional />
          <ProviderApiKeyInput id={customApiKeyInputId} value={customProviderDraft.apiKey} visible={customProviderKeyVisible}
            autoCapitalize="none" autoComplete="off" autoCorrect="off" spellCheck={false}
            onChange={(apiKey) => {
              clearTestResult();
              setCustomProviderDraft((current) => ({ ...current, apiKey }));
            }}
            onToggle={() => setCustomProviderKeyVisible((visible) => !visible)} />
        </div>
        <ProviderAdvancedOptions
          onConfigureProxy={onConfigureProxy}
          fields={CUSTOM_PROVIDER_ADVANCED_FIELDS}
          form={customProviderDraft}
          onChange={(value) => {
            clearTestResult();
            setCustomProviderDraft((current) => ({ ...current, ...value }));
          }}
        >
          <ProviderAPIControl
            value={customProviderDraft.api}
            onChange={(api) => { clearTestResult(); setCustomProviderDraft((current) => ({ ...current, api })); }}
          />
        </ProviderAdvancedOptions>
        {connectionNotice}
        <div className="flex flex-wrap items-center justify-end gap-2">
          {onTestProvider ? (
            <ProviderTestConnectionButton
              testing={providerTesting}
              disabled={customProviderSaving || !customProviderDraft.apiBase.trim()}
              onClick={() => void runConnectionTest(customProviderDraft)}
            />
          ) : null}
          <Button
            size="sm"
            variant="ghost"
            onClick={returnFromEditor}
            disabled={customProviderSaving}
            className="rounded-full"
          >
            {t("settings.actions.cancel")}
          </Button>
          <SettingsSaveButton
            size="sm"
            variant="outline"
            onSave={saveCustomProvider} disabled={customProviderSaving}
            reason={!customProviderDraft.name.trim() ? t("common.nameRequired", "Enter a name.")
              : !customProviderDraft.apiBase.trim() && t("settings.providers.enterApiUrl", "Enter the provider API URL.")}
            className="rounded-full"
          >
            {customProviderSaving
              ? t("settings.actions.saving")
              : tx("settings.providers.addProvider", "Add provider")}
          </SettingsSaveButton>
        </div>
      </div>
  ) : null;
  const title = view.kind === "list"
    ? t("settings.providers.manageProviders")
    : view.kind === "custom"
      ? t("settings.providers.customProvider")
      : setupChoice?.label ?? selectedProvider?.label ?? t("settings.providers.addProvider");
  const canGoBack = view.kind === "custom"
    || (view.kind === "provider" && (view.adding || entry.kind === "manage"))
    || (view.kind === "picker" && entry.kind === "manage");
  const viewKey = view.kind === "provider" ? `provider:${setupChoice?.name ?? view.name}` : view.kind;
  return (
    <>
    <ProviderSetupPanel
      view={view.kind}
      viewKey={viewKey}
      direction={stepDirection}
      title={title}
      busy={Boolean(providerSaving)}
      onClose={closePanel}
      onCloseAutoFocus={onCloseAutoFocus}
      onBack={canGoBack ? goBack : undefined}
    >
      {view.kind === "list" ? (
        <div key="list" ref={listRef} onScroll={(event) => { scrollTop.current.list = event.currentTarget.scrollTop; }}
          className="min-h-0 overflow-y-auto overscroll-contain px-5 pb-5">
          <Scrollbar compact />
          <div className="space-y-1">
            {configuredProviders.map((provider) => (
              <button key={provider.name} type="button" aria-label={provider.label}
                data-provider-return-focus={lastProvider.current === provider.name ? "" : undefined}
                onClick={() => editProvider(provider.name, false)}
                className="flex min-h-14 w-full rounded-xl px-3 items-center justify-between gap-4 py-2.5 text-left transition-colors settings-hover">
                <span className="flex min-w-0 items-center gap-3">
                  <ProviderIcon provider={provider.name} showBrandLogos={showBrandLogos} />
                  <span className="truncate text-[14px] font-medium leading-5 text-foreground">{provider.label}</span>
                </span>
                <span className="shrink-0 px-2 py-1 text-[13px] text-muted-foreground">{t("settings.configure")}</span>
              </button>
            ))}
            {configuredProviders.length === 0 ? (
              <p className="px-4 py-5 text-sm text-muted-foreground">{t("settings.byok.noConfiguredProviders")}</p>
            ) : null}
          </div>
          <div className="flex justify-end pt-4">
            <Button type="button" variant="outline" size="sm"
              className="h-11 gap-2 text-[13px] font-normal sm:h-9"
              data-provider-add onClick={() => {
                scrollTop.current.picker = 0;
                lastChoice.current = undefined;
                setProviderSearch("");
                navigateView({ kind: "picker" }, 1);
              }}>
              <Plus className="h-4 w-4 text-muted-foreground" aria-hidden />
              {t("settings.providers.addProvider")}
            </Button>
          </div>
        </div>
      ) : view.kind === "picker" ? (
        <ProviderSearchList providers={unconfiguredProviders} showBrandLogos={showBrandLogos}
          listRef={listRef} onScroll={(top) => { scrollTop.current.picker = top; }} selectedValue={lastChoice.current}
          query={providerSearch} onQueryChange={setProviderSearch}
          onSelect={(name) => { lastChoice.current = name; editProvider(name, true); }}
          onCustom={beginCustomProviderCreation} onClose={entry.kind === "manage" ? goBack : closePanel} />
      ) : (
        <div className="min-h-0 overflow-y-auto overscroll-contain px-5 pb-5">
          <Scrollbar />
          <div className="space-y-4">
            {view.kind === "custom" ? customProviderForm : selectedProvider ? renderProviderForm(selectedProvider) : null}
          </div>
        </div>
      )}
    </ProviderSetupPanel>
    <AlertDialog
      open={signOutConfirmProvider !== null}
      onOpenChange={(open) => {
        if (!open) setSignOutConfirmProvider(null);
      }}
    >
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>
            {t("settings.oauth.signOutConfirmTitle", {
              provider: signOutConfirmProvider?.label ?? "",
              defaultValue: "Sign out of {{provider}}?",
            })}
          </AlertDialogTitle>
          <AlertDialogDescription>
            {t("settings.oauth.signOutConfirmDescription", {
              provider: signOutConfirmProvider?.label ?? "",
              defaultValue: "Stored OAuth credentials for {{provider}} will be revoked. You will need to sign in again to use models from this provider.",
            })}
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel>{t("settings.actions.cancel")}</AlertDialogCancel>
          <AlertDialogAction
            className={buttonVariants({ variant: "destructive" })}
            onClick={() => {
              const target = signOutConfirmProvider;
              setSignOutConfirmProvider(null);
              if (target) onProviderOAuthLogout(target.name);
            }}
          >
            {tx("settings.oauth.signOut", "Sign out")}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
    </>
  );
}

function ProviderSetupPanel({ view, viewKey, direction, onClose, onCloseAutoFocus, title, busy, onBack, children }: {
  view: ProviderSettingsView["kind"];
  viewKey: string;
  direction: number;
  onClose: () => void;
  onCloseAutoFocus: (event: Event) => void;
  title: string;
  busy: boolean;
  onBack?: () => void;
  children: ReactNode;
}) {
  const { t } = useTranslation();
  const mobile = useMediaQuery("(max-width: 639px)");
  const [container, setContainer] = useState<HTMLDivElement | null>(null);
  useEffect(() => {
    const scope = Array.from(container?.querySelectorAll<HTMLElement>("[data-provider-view]") ?? [])
      .find((element) => element.dataset.providerView === viewKey) ?? container;
    const target = view === "list"
      ? scope?.querySelector<HTMLElement>("[data-provider-return-focus]")
        ?? scope?.querySelector<HTMLElement>("[data-provider-add]")
      : (view === "picker" && !mobile) || view === "custom"
        ? scope?.querySelector<HTMLInputElement>("input")
        : null;
    (target ?? container)?.focus({ preventScroll: true });
  }, [view, viewKey, title, container, mobile]);
  const content = <>
    <LocalToastViewport surface="catalog" />
    <div className="flex h-16 shrink-0 items-center gap-2 px-5 pe-14">
      {onBack ? <Button type="button" variant="ghost" size="icon" onClick={onBack} disabled={busy}
        aria-label={t("settings.providers.backToProviders")}
        className="-ms-2 h-8 w-8 shrink-0 rounded-full">
        <ChevronLeft className="h-4 w-4" aria-hidden />
      </Button> : null}
      <DialogTitle className="truncate text-base font-semibold">
        <BlurMorph contentKey={title} inline>{title}</BlurMorph>
      </DialogTitle>
    </div>
    <div className="flex min-h-0 flex-1 flex-col overflow-hidden [&>div]:flex [&>div]:min-h-0 [&>div]:flex-1 [&>div]:flex-col">
      <SlideSwap contentKey={viewKey} direction={direction} className="flex min-h-0 flex-1 flex-col">
        <div data-provider-view={viewKey} className="flex min-h-0 flex-1 flex-col">
          {children}
        </div>
      </SlideSwap>
    </div>
  </>;
  const onEscapeKeyDown = (event: KeyboardEvent) => {
    if (onBack) {
      event.preventDefault();
      if (!busy) onBack();
    }
  };
  return <Dialog open onOpenChange={(open) => { if (!open && !busy) onClose(); }}>
    {mobile ? <SheetContent side="bottom" ref={setContainer} aria-describedby={undefined}
      onOpenAutoFocus={(event) => event.preventDefault()}
      onCloseAutoFocus={onCloseAutoFocus}
      onEscapeKeyDown={onEscapeKeyDown}
      className={cn("mx-auto max-h-[85dvh] max-w-md gap-0 overflow-hidden rounded-t-3xl pb-[env(safe-area-inset-bottom)] outline-none", view === "picker" && "h-[min(36rem,85dvh)]")}
      closeButtonClassName="grid h-8 w-8 place-items-center end-4 top-4 rounded-full">
      <FloatingPortalContext.Provider value={container}>{content}</FloatingPortalContext.Provider>
    </SheetContent> : <DialogContent ref={setContainer} aria-describedby={undefined}
      onOpenAutoFocus={(event) => event.preventDefault()}
      onCloseAutoFocus={onCloseAutoFocus}
      onEscapeKeyDown={onEscapeKeyDown}
      className={cn("flex max-h-[85dvh] w-[min(28rem,calc(100vw-2rem))] max-w-none flex-col gap-0 overflow-hidden p-0 outline-none", view === "picker" && "h-[min(32rem,85dvh)]", view === "list" && "w-[min(26rem,calc(100vw-2rem))]")}>
      {content}
    </DialogContent>}
  </Dialog>;
}
