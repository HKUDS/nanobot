import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { ChevronLeft, Clipboard, ExternalLink, Plus, Trash2 } from "@/icons";
import { ProviderIcon } from "@/components/settings/shared/ProviderIcon";
import { CapabilityInstallNotice } from "@/components/settings/shared/SettingsControls";
import { SettingsSaveButton } from "@/components/settings/shared/SettingsSaveButton";
import { useUnsavedDialogGuard } from "@/components/settings/shared/useUnsavedDialogGuard";
import {
  AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription,
  AlertDialogFooter, AlertDialogHeader, AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Button, buttonVariants } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { FloatingPortalContext } from "@/components/ui/floating-portal";
import { HoverHint } from "@/components/ui/hover-hint";
import { Input } from "@/components/ui/input";
import { LoadingRing } from "@/components/ui/loading-ring";
import { AnimatedPresencePanel, BlurMorph, MorphCopyIcon, SlideSwap } from "@/components/ui/motion-primitives";
import { Scrollbar } from "@/components/ui/scrollbar";
import { SheetContent } from "@/components/ui/sheet";
import { Textarea } from "@/components/ui/textarea";
import { LocalToastViewport, PersistentToast, ToastProvider, useToast, type ToastNotice } from "@/components/ui/toast";
import { useMediaQuery } from "@/hooks/useMediaQuery";
import { copyTextToClipboard } from "@/lib/clipboard";
import { cn } from "@/lib/utils";
import type {
  NanobotFeaturesPayload, ProviderConnectionTestPayload, ProviderConnectionTestRequest,
  ProviderOAuthAuthorizationRequired, SettingsPayload,
} from "@/lib/types";
import { ProviderAdvancedOptions, ProviderEndpoints, ProviderKey, ProviderRequestOptions, ProviderText } from "./ProviderFields";
import { ProviderSearchList } from "./ProviderSearchList";
import {
  CUSTOM_PROVIDER_CREATION_KEY, destinationChanged, emptyCustomProviderDraft, providerEdits, providerFormFromRow,
  providerSetupChoices, providerSupport, selectedEndpoint, testConnectionFields,
  type CustomProviderDraft, type ProviderForm, type ProviderRow,
} from "./providerForm";
import { registerProviderModalToast } from "./providerToast";
import type { ProviderOperation } from "./useModelSettingsState";

export function ProviderOAuthLoginDialog(props: {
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
  const { flow, authorizationResponse, completing, remoteBrowserAccess: remote } = props;
  const callback = flow?.completion_input === "callback_url";
  const device = flow?.completion_input === "device_code";
  const [copiedCode, setCopiedCode] = useState<string | null>(null);
  const [attemptedFlow, setAttemptedFlow] = useState<typeof flow>(null);
  const copied = copiedCode === flow?.flow_id;
  const missing = Boolean(flow && attemptedFlow === flow && !authorizationResponse.trim());
  const label = t(callback ? "settings.oauth.callbackUrl" : "settings.oauth.authorizationCode");
  const id = callback ? "provider-oauth-callback" : "provider-oauth-code";
  const input = {
    id,
    "aria-invalid": missing,
    "aria-describedby": missing ? `${id}-error` : undefined,
    "aria-label": label,
    value: authorizationResponse,
    autoComplete: "off",
    spellCheck: false,
    onChange: (event: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement>) => props.onAuthorizationResponseChange(event.target.value),
  };
  const remoteCallback = callback && remote;
  const help = device ? "settings.oauth.deviceCodeHelp" : callback
    ? remote ? "settings.oauth.remoteCallbackHelp" : "settings.oauth.localCallbackHelp"
    : remote ? "settings.oauth.remoteCodeHelp" : "settings.oauth.localCodeHelp";
  const oauthGuard = useUnsavedDialogGuard({
    dirty: Boolean(flow && !device && authorizationResponse.trim()),
    busy: completing,
    onDiscard: props.onClose,
  });
  return <>
  <Dialog open={Boolean(flow)} onOpenChange={(open) => { if (!open) oauthGuard.requestDismiss(); }}>
    <DialogContent className="w-[min(calc(100vw-2rem),28rem)]"
      onEscapeKeyDown={(event) => { oauthGuard.guardEvent(event); }}
      onPointerDownOutside={(event) => { oauthGuard.guardEvent(event); }}>
      <form className="space-y-4" onSubmit={(event) => {
        event.preventDefault();
        if (completing || device || !flow) return;
        if (authorizationResponse.trim()) props.onComplete();
        else {
          setAttemptedFlow(flow);
          document.getElementById(id)?.focus();
        }
      }}>
        <DialogHeader>
          <DialogTitle>{props.providerLabel}</DialogTitle>
          <DialogDescription>{t(help)}</DialogDescription>
        </DialogHeader>
        <div className="flex items-center gap-2 rounded-control border border-border/45 bg-muted/35 px-3 py-2.5 text-[12px] text-muted-foreground">
          {remoteCallback ? <Clipboard className="h-3.5 w-3.5 shrink-0" aria-hidden /> : <LoadingRing className="h-3.5 w-3.5 shrink-0" />}
          <span>{t(device ? "settings.oauth.waitingForDeviceApproval"
            : remoteCallback ? "settings.oauth.pasteCallbackToContinue" : "settings.oauth.waitingForCallback")}</span>
        </div>
        <div className="space-y-2">
          <label htmlFor={device ? "provider-device-code" : id} className="block text-xs font-medium text-foreground">
            {device ? t("settings.oauth.deviceCode") : label}
          </label>
          {device ? (
            <div className="flex items-center gap-2">
              <Input id="provider-device-code" value={flow?.user_code ?? ""} readOnly onFocus={(event) => event.target.select()}
                className="h-12 text-center font-mono text-xl tracking-widest" />
              <Button type="button" variant="outline" onClick={async () => {
                if (flow?.user_code && await copyTextToClipboard(flow.user_code)) setCopiedCode(flow.flow_id);
              }}>
                <MorphCopyIcon icon={Clipboard} copied={copied} className="mr-2 h-4 w-4" />
                <BlurMorph contentKey={copied ? "copied" : "copy"} inline>{t(copied ? "code.copied" : "code.copy")}</BlurMorph>
              </Button>
            </div>
          ) : callback ? (
            <Textarea {...input} placeholder={t("settings.oauth.callbackUrlPlaceholder")}
              className="min-h-[88px] resize-none break-all font-mono text-[12px] leading-5" />
          ) : <Input {...input} placeholder={label} />}
        </div>
        {missing && <p id={`${id}-error`} role="alert" className="text-xs leading-5 text-destructive">
          {t("common.enterField", { field: label, defaultValue: "Enter {{field}}." })}
        </p>}
        {props.error ? <p role="alert" className="text-xs leading-5 text-destructive">{props.error}</p> : null}
        <DialogFooter>
          <Button type="button" variant="outline" onClick={props.onOpenAuthorization}>
            <ExternalLink className="mr-2 h-4 w-4" aria-hidden />
            {t(device ? "settings.oauth.openGitHub" : callback ? "settings.oauth.openChatGPT" : "settings.oauth.signIn")}
          </Button>
          {!device && <Button type="submit" disabled={completing}>
            {t(completing ? "settings.oauth.signingIn" : "settings.oauth.finishSignIn")}
          </Button>}
        </DialogFooter>
      </form>
    </DialogContent>
  </Dialog>
  {oauthGuard.confirmation}
  </>;
}

export type ProviderSettingsEntry = { kind: "manage" | "add" } | { kind: "edit"; provider: string };
type View = { kind: "list" | "picker" | "custom" } | { kind: "provider"; name: string; adding: boolean };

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
  onDeleteProvider: (provider: string) => void;
  onCreateCustomProvider: (draft: CustomProviderDraft) => Promise<SettingsPayload | null>;
  onTestProvider?: (params: ProviderConnectionTestRequest) => Promise<ProviderConnectionTestPayload | null>;
  providerOperation?: ProviderOperation | null;
  onProviderOAuthLogin: (provider: string) => void;
  onProviderOAuthLogout: (provider: string) => void;
}

export function ProvidersSettings(props: ProvidersSettingsProps) {
  return <ToastProvider scopeKey="providers"><ProvidersSettingsContent {...props} /></ToastProvider>;
}

function useConnectionTest({ providerSaving, onTestProvider }: ProvidersSettingsProps) {
  const { t } = useTranslation();
  const [result, setResult] = useState<"testing" | Pick<ToastNotice, "tone" | "message"> | null>(null);
  const revision = useRef(0);
  function clear() {
    revision.current++;
    setResult(null);
  }
  async function run(form: ProviderForm, provider?: ProviderRow) {
    if (!onTestProvider || result === "testing" || providerSaving) return;
    const request = ++revision.current;
    setResult("testing");
    try {
      const response = await onTestProvider({ provider: provider?.name ?? "custom", ...testConnectionFields(form, provider) });
      if (revision.current !== request) return;
      if (!response) return setResult(null);
      const { verification, ok, model_count } = response;
      const message = verification ? t(`settings.providers.connectionTest.${verification}`)
        : !ok ? t("settings.providers.connectionFailed")
        : model_count > 0 ? t("settings.providers.connectionSucceededModels", { count: model_count })
        : t("settings.providers.connectionSucceeded");
      setResult({ tone: verification === "reachable" ? "info" : ok ? "success" : "error", message });
    } catch {
      if (revision.current === request) setResult({ tone: "error", message: t("settings.providers.connectionTest.failed") });
    }
  }
  return { clear, run, testing: result === "testing", notice: result === "testing" ? null : result };
}

function ProvidersSettingsContent(props: ProvidersSettingsProps) {
  const { t } = useTranslation();
  const { settings, entry, providerSaving, onProviderAdded, onResetProviderDraft, onClose, showBrandLogos } = props;
  const showToast = useToast();
  useLayoutEffect(() => {
    if (showToast) return registerProviderModalToast(showToast);
  }, [showToast]);
  const [removing, confirmRemoval] = useState<ProviderRow | null>(null);
  const signOut = removing?.auth_type === "oauth";
  const values = { provider: removing?.label ?? "" };
  const removeLabel = t("settings.providers.remove");
  const [{ view, direction }, navigate] = useState<{ view: View; direction: number }>(() => ({
    view: entry.kind === "edit" ? { kind: "provider", name: entry.provider, adding: false }
      : { kind: entry.kind === "manage" ? "list" : "picker" },
    direction: 1,
  }));
  const [query, setQuery] = useState("");
  const [custom, setCustom] = useState(emptyCustomProviderDraft);
  const [keyVisible, setKeyVisible] = useState(false);
  const test = useConnectionTest(props);
  const lastProvider = useRef<string | null>(null);
  const lastChoice = useRef<string>();
  const listRef = useRef<HTMLDivElement>(null);
  const scrollTop = useRef({ list: 0, picker: 0 });
  useLayoutEffect(() => {
    if (listRef.current && (view.kind === "list" || view.kind === "picker")) {
      listRef.current.scrollTop = scrollTop.current[view.kind];
    }
  }, [view.kind]);
  const configured = settings.providers.filter((row) => row.configured);
  const choices = useMemo(() => providerSetupChoices(settings.providers), [settings.providers]);
  const provider = view.kind === "provider" ? settings.providers.find((row) => row.name === view.name) : undefined;
  const adding = view.kind === "provider" && view.adding;
  const choice = adding ? choices.find((item) => item.variants.some((row) => row.name === provider?.name)) : undefined;
  const creating = view.kind === "custom";
  const manage = entry.kind === "manage";
  const title = view.kind === "list" ? t("settings.providers.manageProviders") : creating
    ? t("settings.providers.customProvider") : choice?.label ?? provider?.label ?? t("settings.providers.addProvider");
  const origin = manage ? "list" : undefined;
  const previous = creating || adding ? "picker" : view.kind === "list" ? undefined : origin;
  useEffect(() => {
    if (adding && provider?.auth_type === "oauth" && provider.configured && !providerSaving && onProviderAdded) {
      onProviderAdded(provider.name);
      onResetProviderDraft(provider.name);
      onClose();
    }
  }, [adding, provider, providerSaving, onProviderAdded, onResetProviderDraft, onClose]);

  function leave(next?: "picker" | "list", saved = false) {
    test.clear();
    if (!saved && view.kind === "provider") onResetProviderDraft(view.name);
    if (next) navigate({ view: { kind: next }, direction: -1 });
    else onClose();
  }
  const goBack = () => leave(previous);
  const providerDirty = (() => {
    if (provider) {
      const saved = providerFormFromRow(provider);
      const form = props.providerForms[provider.name] ?? saved;
      const changes = providerEdits(saved, form);
      return provider.auth_type === "oauth"
        ? changes.useProxy !== undefined || form.extraBody.trim() !== saved.extraBody.trim()
        : Object.keys(changes).length > 0;
    }
    if (creating) {
      const empty = emptyCustomProviderDraft();
      return custom.name !== empty.name || Object.keys(providerEdits(empty, custom)).length > 0;
    }
    return false;
  })();
  const dismissGuard = useUnsavedDialogGuard({
    dirty: providerDirty,
    busy: Boolean(providerSaving),
    onDiscard: () => leave(),
  });
  function editProvider(name: string, adding: boolean) {
    test.clear();
    lastProvider.current = name;
    onResetProviderDraft(name);
    navigate({ view: { kind: "provider", name, adding }, direction: 1 });
  }
  async function save() {
    if (provider) {
      if (!await props.onSaveProvider(provider.name)) return;
      if (provider.auth_type === "oauth" && !provider.configured) return;
      if (adding) onProviderAdded?.(provider.name);
    } else {
      if (!creating || providerSaving === CUSTOM_PROVIDER_CREATION_KEY) return;
      const payload = await props.onCreateCustomProvider(custom);
      if (!payload) return;
      if (payload.created_provider) onProviderAdded?.(payload.created_provider);
      lastProvider.current = payload.created_provider ?? null;
    }
    leave(origin, true);
  }
  function editor() {
    if (!provider && !creating) return null;
    const name = provider?.name ?? CUSTOM_PROVIDER_CREATION_KEY;
    const saved = providerFormFromRow(provider);
    const form = provider ? props.providerForms[name] ?? saved : custom;
    const changes = providerEdits(saved, form);
    const saving = providerSaving === name;
    const operation = saving ? props.providerOperation?.action : undefined;
    const oauth = provider?.auth_type === "oauth";
    const advanced = !oauth || name === "openai_codex" || name === "xai_grok";
    const oauthDirty = oauth && (changes.useProxy !== undefined || form.extraBody.trim() !== saved.extraBody.trim());
    const support = providerSupport(name);
    const feature = support && props.nanobotFeatures?.features.find((item) => item.name === support);
    const base = form.apiBase.trim();
    const key = form.apiKey.trim();
    const hint = provider && !destinationChanged(form, provider, saved.apiBase) ? provider.api_key_hint : null;
    const required = !!provider && (provider.api_key_required ?? true);
    const missingKey = required && !key;
    const needsKey = !!provider?.api_key_hint && !hint && missingKey;
    const editing = !hint || !!key || !!props.editingProviderKeys[name];
    const endpoints = provider?.endpoint_presets;
    const variants = choice?.variants ?? (provider ? [provider] : []);
    const change = (patch: Partial<CustomProviderDraft>) => {
      if (provider) props.onChangeProviderForm(name, patch);
      else setCustom((prev) => ({ ...prev, ...patch }));
    };
    function changeConnection(patch: Partial<ProviderForm>) {
      test.clear();
      change(patch);
    }
    function changeVariant(nextName: string, url?: string) {
      const next = variants.find((row) => row.name === nextName);
      if (!next?.endpoint_presets || next.name === name || saving) return;
      const selected = endpoints && selectedEndpoint(endpoints, base);
      const apiBase = url ?? next.endpoint_presets.choices.find((item) =>
        item.region === selected?.region && item.plan === selected.plan)?.api_base;
      onResetProviderDraft(name);
      editProvider(next.name, true);
      props.onChangeProviderForm(next.name, { ...changes, ...(apiBase && { apiBase }) });
    }
    function changeEndpoint(apiBase: string) {
      const target = !endpoints?.protocol && variants.find((row) => row.endpoint_presets && selectedEndpoint(row.endpoint_presets, apiBase));
      if (target && target.name !== name) changeVariant(target.name, apiBase);
      else changeConnection({ apiBase });
    }
    function reason() {
      if (!provider) return !custom.name.trim() ? t("common.nameRequired") : !base && t("settings.providers.enterApiUrl");
      if (oauth) return !oauthDirty && t("common.noChanges");
      if (provider.configured && !Object.keys(changes).length) return t("common.noChanges");
      if (endpoints?.require_selection && !base) return t("settings.providers.chooseEndpoint");
      if (!provider.configured && missingKey) return t("settings.providers.enterApiKey");
      const { displayName, ...fields } = form;
      if (!provider.configured && !required && !Object.entries(fields).some(([name, value]) =>
        name !== "api" && (typeof value === "string" ? value.trim() : value))) {
        return t("settings.providers.enterConfiguration");
      }
      return provider.is_custom && !displayName.trim() && t("common.nameRequired");
    }
    const urlInput = <ProviderText title={t("settings.byok.apiBase")} value={form.apiBase} onChange={changeEndpoint} literal={creating}
      placeholder={creating ? "https://api.example.com/v1" : endpoints ? t("settings.providers.chooseEndpoint")
        : provider?.default_api_base ?? t("settings.byok.apiBasePlaceholder")} />;
    const toggleEditing = () => props.onToggleProviderKeyEditing(name);
    const savingFields = saving && (!oauth || operation === "save");
    const testDisabled = saving || test.testing || (missingKey && editing)
      || ((creating || !!endpoints?.require_selection || !!provider?.is_custom) && !base);
    const content = <>
      {feature && !feature.installed ? <CapabilityInstallNotice
        title={t("settings.capabilities.providerSupport", "Provider dependencies")}
        description={t("settings.capabilities.providerInstallOnSave", "Required packages will be installed automatically when you save this provider.")}
        installing={props.featureAction === `enable:${support}`} /> : null}
      {support && props.capabilityError ? <p role="alert" className="text-[12px] text-destructive">{props.capabilityError}</p> : null}
      {oauth && provider ? (
        <OAuthActions provider={provider} busy={saving} dirty={oauthDirty} operation={operation}
          remote={props.remoteBrowserAccess} signIn={() => props.onProviderOAuthLogin(name)} signOut={() => confirmRemoval(provider)} />
      ) : <>
        {provider && <ProviderEndpoints provider={provider} variants={variants} apiBase={base} saving={saving}
          changeVariant={changeVariant} onSelect={changeEndpoint} />}
        {(creating || provider?.is_custom) && <ProviderText title={t("settings.providers.customProviderName", "Provider name")}
          value={creating ? custom.name : form.displayName} autoFocus={creating}
          placeholder={creating ? t("settings.providers.customProviderNamePlaceholder", "My model provider") : undefined}
          onChange={(value) => change(creating ? { name: value } : { displayName: value })} />}
        {creating && urlInput}
        <ProviderKey value={form.apiKey} hint={hint} optional={!required} needsNewKey={needsKey} custom={creating}
          visible={creating ? keyVisible : !!props.visibleProviderKeys[name]}
          onChange={(apiKey) => changeConnection({ apiKey })}
          onToggle={() => creating ? setKeyVisible((visible) => !visible) : props.onToggleProviderKey(name)}
          onEdit={editing ? undefined : toggleEditing}
          onCancel={hint && editing ? () => {
            test.clear();
            if (props.editingProviderKeys[name]) toggleEditing();
            else change({ apiKey: "" });
          } : undefined} />
        {!creating && urlInput}
      </>}
      {provider && <ProviderRequestOptions provider={provider} form={form} onChange={change} />}
      {advanced && <ProviderAdvancedOptions provider={provider} form={form}
        onChange={oauth ? change : changeConnection} onConfigureProxy={props.onConfigureProxy} />}
      {!oauth && <AnimatedPresencePanel open={!!test.notice}>
        {test.notice && <div className="[&_[role=alert]]:whitespace-normal [&_[role=status]]:whitespace-normal">
          <PersistentToast {...test.notice} />
        </div>}
      </AnimatedPresencePanel>}
      <div className={cn("flex flex-wrap items-center justify-end gap-2", oauth && "py-3")}>
        {!oauth && props.onTestProvider && (creating || provider?.connection_test_supported) && (
          <Button type="button" size="sm" variant="outline" className="mr-auto rounded-full"
            disabled={testDisabled} onClick={() => void test.run(form, provider)}>
            {test.testing && <LoadingRing className="mr-1.5 h-3.5 w-3.5" />}
            {test.testing ? t("settings.providers.testingConnection", "Testing...") : t("settings.providers.testConnection", "Test connection")}
          </Button>
        )}
        <Button size="sm" variant="ghost" onClick={() => leave(origin)} disabled={saving} className="rounded-full">
          {t("settings.actions.cancel")}
        </Button>
        {advanced && <SettingsSaveButton size="sm" variant="outline" className="rounded-full"
          onSave={save} disabled={saving || (!oauth && needsKey)} reason={reason()}>
          {oauth && savingFields && <LoadingRing className="mr-1.5 h-3.5 w-3.5" />}
          {savingFields ? t("settings.actions.saving") : oauth || provider?.configured
            ? t("settings.providers.saveProvider", "Save provider") : t("settings.providers.addProvider", "Add provider")}
        </SettingsSaveButton>}
      </div>
    </>;
    return creating ? <div className="space-y-3">{content}</div> : content;
  }
  return <>
    <ProviderSetupPanel view={view.kind} direction={direction} title={title} busy={Boolean(providerSaving)}
      viewKey={view.kind === "provider" ? `provider:${choice?.name ?? view.name}` : view.kind}
      onClose={() => dismissGuard.requestDismiss(() => leave())}
      onEscapeDismiss={(event) => dismissGuard.guardEvent(event, previous ? goBack : () => leave())}
      onPointerDownOutside={(event) => { dismissGuard.guardEvent(event, () => leave()); }}
      onCloseAutoFocus={props.onCloseAutoFocus} onBack={previous ? goBack : undefined}>
      {view.kind === "list" ? (
        <div key="list" ref={listRef} onScroll={(event) => { scrollTop.current.list = event.currentTarget.scrollTop; }}
          className="min-h-0 overflow-y-auto overscroll-contain px-5 pb-5">
          <Scrollbar compact />
          <div className="space-y-1">
            {configured.map((row) => (
              <div key={row.name} className="-mx-3 grid grid-cols-[minmax(0,1fr)_3rem] items-center rounded-xl transition-colors settings-hover">
                <button type="button" aria-label={row.label} disabled={!!providerSaving}
                  data-provider-return-focus={lastProvider.current === row.name ? "" : undefined}
                  onClick={() => editProvider(row.name, false)}
                  className="flex min-h-14 min-w-0 items-center gap-3 rounded-xl py-2.5 ps-3 pe-1 text-start leading-5">
                  <ProviderIcon provider={row.name} showBrandLogos={showBrandLogos} />
                  <span className="flex-1 truncate text-[14px] font-medium text-foreground">{row.label}</span>
                  <span className="shrink-0 text-[13px] text-muted-foreground">{t("settings.configure")}</span>
                </button>
                {row.auth_type !== "oauth" && (
                  <HoverHint content={removeLabel}>
                    <Button type="button" variant="ghost" size="icon" disabled={!!providerSaving}
                      aria-label={`${removeLabel} ${row.label}`} onClick={() => confirmRemoval(row)}
                      className="mx-auto size-11 rounded-full text-muted-foreground hover:text-destructive sm:size-9">
                      {providerSaving === row.name ? <LoadingRing className="size-4" /> : <Trash2 className="size-4" aria-hidden />}
                    </Button>
                  </HoverHint>
                )}
              </div>
            ))}
            {!configured.length && <p className="px-4 py-5 text-sm text-muted-foreground">{t("settings.byok.noConfiguredProviders")}</p>}
          </div>
          <div className="flex justify-end pt-4">
            <Button type="button" variant="outline" size="sm" className="h-11 gap-2 text-[13px] font-normal sm:h-9"
              data-provider-add disabled={!!providerSaving} onClick={() => {
                scrollTop.current.picker = 0;
                lastChoice.current = undefined;
                setQuery("");
                navigate({ view: { kind: "picker" }, direction: 1 });
              }}>
              <Plus className="h-4 w-4 text-muted-foreground" aria-hidden />
              {t("settings.providers.addProvider")}
            </Button>
          </div>
        </div>
      ) : view.kind === "picker" ? (
        <ProviderSearchList providers={choices} showBrandLogos={showBrandLogos}
          listRef={listRef} onScroll={(top) => { scrollTop.current.picker = top; }} selectedValue={lastChoice.current}
          query={query} onQueryChange={setQuery} onClose={goBack}
          onSelect={(name) => { lastChoice.current = name; editProvider(name, true); }}
          onCustom={() => {
            test.clear();
            setCustom(emptyCustomProviderDraft());
            setKeyVisible(false);
            navigate({ view: { kind: "custom" }, direction: 1 });
          }} />
      ) : (
        <div className="min-h-0 overflow-y-auto overscroll-contain px-5 pb-5">
          <Scrollbar />
          <div className="space-y-4">{editor()}</div>
        </div>
      )}
    </ProviderSetupPanel>
    <AlertDialog open={!!removing} onOpenChange={(open) => { if (!open) confirmRemoval(null); }}>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle className="[overflow-wrap:anywhere]">
            {t(signOut ? "settings.oauth.signOutConfirmTitle" : "settings.providers.removeConfirmTitle", values)}
          </AlertDialogTitle>
          <AlertDialogDescription>
            {t(signOut ? "settings.oauth.signOutConfirmDescription" : "settings.providers.removeConfirmDescription", values)}
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel>{t("settings.actions.cancel")}</AlertDialogCancel>
          <AlertDialogAction className={buttonVariants({ variant: "destructive" })} onClick={() => {
            if (!removing) return;
            if (signOut) props.onProviderOAuthLogout(removing.name);
            else props.onDeleteProvider(removing.name);
          }}>
            {signOut ? t("settings.oauth.signOut") : removeLabel}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
    {dismissGuard.confirmation}
  </>;
}

function OAuthActions({ provider, busy, dirty, remote, operation, signIn, signOut }: {
  provider: ProviderRow;
  busy: boolean;
  dirty: boolean;
  remote: boolean;
  operation?: ProviderOperation["action"];
  signIn: () => void;
  signOut: () => void;
}) {
  const { t } = useTranslation();
  const { configured, name } = provider;
  const signingOut = operation === "logout";
  const signingIn = operation === "login";
  const help = configured ? t("settings.oauth.signedIn")
    : remote && name === "openai_codex" ? t("settings.oauth.codexRemoteSignInHelp")
    : remote && name === "xai_grok" ? t("settings.oauth.remoteSignInHelp")
    : t("settings.oauth.signInHelp");
  return <div className="flex flex-col gap-3 rounded-floating border border-border/45 bg-background/75 px-4 py-3 sm:flex-row sm:items-center sm:justify-between">
    <div className="min-w-0">
      {!configured && <p className="text-[13px] font-semibold text-foreground">{t("settings.oauth.authentication", "OAuth authentication")}</p>}
      <p className={configured ? "text-[13px] text-foreground" : "mt-1 text-[12px] text-muted-foreground"}>{help}</p>
    </div>
    <div className="flex shrink-0 justify-end gap-2">
      {configured && <Button size="sm" variant="ghost" onClick={signOut} disabled={busy} className="rounded-full">
        {signingOut && <LoadingRing className="mr-1.5 h-3.5 w-3.5" />}
        {signingOut ? t("settings.oauth.signingOut", "Signing out...") : t("settings.oauth.signOut", "Sign out")}
      </Button>}
      <Button size="sm" variant="outline" onClick={signIn} className="rounded-full"
        disabled={busy || dirty || !provider.oauth_login_supported}
        title={dirty ? t("settings.providers.saveAdvancedBeforeSignIn", "Save advanced changes before signing in.") : undefined}>
        {signingIn && <LoadingRing className="mr-1.5 h-3.5 w-3.5" />}
        {signingIn ? t("settings.oauth.signingIn", "Signing in...") : configured
          ? t("settings.oauth.signInAgain", "Sign in again") : t("settings.oauth.signIn", "Sign in")}
      </Button>
    </div>
  </div>;
}

function ProviderSetupPanel({ view, viewKey, direction, onClose, onEscapeDismiss, onPointerDownOutside, onCloseAutoFocus, title, busy, onBack, children }: {
  view: View["kind"];
  viewKey: string;
  direction: number;
  onClose: () => void;
  onEscapeDismiss: (event: KeyboardEvent) => boolean;
  onPointerDownOutside: (event: Event) => void;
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
    if (busy) return;
    const scope = Array.from(container?.querySelectorAll<HTMLElement>("[data-provider-view]") ?? [])
      .find((element) => element.dataset.providerView === viewKey) ?? container;
    const target = view === "list"
      ? scope?.querySelector<HTMLElement>("[data-provider-return-focus]")
        ?? scope?.querySelector<HTMLElement>("[data-provider-add]")
      : (view === "picker" && !mobile) || view === "custom"
        ? scope?.querySelector<HTMLInputElement>("input")
        : null;
    (target ?? container)?.focus({ preventScroll: true });
  }, [view, viewKey, title, container, mobile, busy]);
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
  const panel = {
    ref: setContainer,
    "aria-describedby": undefined,
    onOpenAutoFocus: (event: Event) => event.preventDefault(),
    onCloseAutoFocus,
    onPointerDownOutside,
    onEscapeKeyDown(event: KeyboardEvent) {
      if (onEscapeDismiss(event)) return;
      if (!onBack) return;
      event.preventDefault();
      if (!busy) onBack();
    },
  };
  return <Dialog open onOpenChange={(open) => { if (!open && !busy) onClose(); }}>
    {mobile ? <SheetContent side="bottom" {...panel}
      className={cn("mx-auto max-h-[85dvh] max-w-md gap-0 overflow-hidden rounded-t-3xl pb-[env(safe-area-inset-bottom)] outline-none", view === "picker" && "h-[min(36rem,85dvh)]")}
      closeButtonClassName="grid h-8 w-8 place-items-center end-4 top-4 rounded-full">
      <FloatingPortalContext.Provider value={container}>{content}</FloatingPortalContext.Provider>
    </SheetContent> : <DialogContent {...panel}
      className={cn("flex max-h-[85dvh] w-[min(28rem,calc(100vw-2rem))] max-w-none flex-col gap-0 overflow-hidden p-0 outline-none", view === "picker" && "h-[min(32rem,85dvh)]", view === "list" && "w-[min(26rem,calc(100vw-2rem))]")}>
      {content}
    </DialogContent>}
  </Dialog>;
}
