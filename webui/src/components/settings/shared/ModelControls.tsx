import { useEffect, useId, useMemo, useRef, useState } from "react";
import { Check, CircleAlert, Hexagon, Pencil, Plus, type IconComponent } from "@/icons";
import { useTranslation } from "react-i18next";

import type { PickerTriggerProps, ValueField } from "./SettingsControls";
import { bar, SkeletonStatus } from "./SkeletonStatus";
import { ProviderValueLogo } from "./ProviderIcon";
import { Button } from "@/components/ui/button";
import { ControlChevron } from "@/components/ui/control-chevron";
import { ComboboxOption, useComboboxNavigation } from "@/components/ui/combobox";
import { Select, SelectContent, SelectItem, SelectSeparator, SelectTrigger, SelectValue } from "@/components/ui/select";
import { SearchInput } from "@/components/ui/input";
import { Popover, PopoverAnchor, PopoverContent } from "@/components/ui/popover";
import { Scrollbar } from "@/components/ui/scrollbar";
import { useProviderModelCatalog } from "@/hooks/useProviderModelCatalog";
import { formatContextWindow } from "@/lib/model-context-format";
import { providerBrand } from "@/lib/provider-brand";
import { PROVIDER_ICONS } from "@/lib/provider-icons";
import type { ProviderModelsPayload, SettingsPayload } from "@/lib/types";
import { cn } from "@/lib/utils";
import {
  DEFERRED_MODEL_LIST_PROVIDERS,
  DEFERRED_MODEL_LIST_QUERY_MIN_LENGTH,
} from "../../../../../packages/client-events/provider-catalog";

export { formatContextWindow, formatModelContextWindow } from "@/lib/model-context-format";

export function normalizeContextWindowTokens(value: number | null | undefined): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 200_000;
}

export function parseContextWindowTokens(value: string): number {
  const match = /^(\d+(?:\.\d+)?)\s*([km]?)$/i.exec(value.trim());
  if (!match) return NaN;
  const exponent = { k: 3, m: 6 }[match[2].toLowerCase()] ?? 0;
  const tokens = Number(`${match[1]}e${exponent}`);
  return Number.isSafeInteger(tokens) && tokens > 0 ? tokens : NaN;
}

export function formatContextWindowInput(tokens: number): string {
  if (!Number.isFinite(tokens)) return "";
  if (tokens % 1_000_000 === 0) return `${tokens / 1_000_000}m`;
  if (tokens % 1_000 === 0) return `${tokens / 1_000}k`;
  return String(tokens);
}

function settingsProviderRow(payload: SettingsPayload, provider: string | null | undefined) {
  return provider ? payload.providers.find(row => row.name === provider) : undefined;
}

export function settingsProviderConfigured(
  payload: SettingsPayload,
  provider: string | null | undefined,
  resolvedProvider?: string | null,
): boolean {
  const concreteProvider = provider === "auto"
    ? resolvedProvider ?? payload.agent.resolved_provider ?? payload.agent.provider
    : provider;
  return settingsProviderRow(payload, concreteProvider)?.configured ?? false;
}

type ProviderOption = { name: string; label: string };
type Model = ProviderModelsPayload["models"][number];
const modelOption = "flex cursor-default items-center gap-2 rounded-control px-2 py-1.5 text-[12px]";

export function ProviderPicker({
  providers, value, triggerProps, emptyLabel, showProviderLogos, unconfigured, onChange, onAddProvider, onConfigureProvider,
}: ValueField & {
  providers: ProviderOption[];
  triggerProps?: PickerTriggerProps;
  unconfigured?: boolean;
  emptyLabel: string;
  showProviderLogos?: boolean;
  onAddProvider?: (trigger: HTMLButtonElement | null) => void;
  onConfigureProvider?: (provider: string, trigger: HTMLButtonElement | null) => void;
}) {
  const { t } = useTranslation();
  const trigger = useRef<HTMLButtonElement>(null);
  const openingSetup = useRef(false);
  const selected = providers.find(row => row.name === value);
  const disabled = !!triggerProps?.disabled || (!providers.length && !onAddProvider);
  function choose(provider: string) {
    if (provider !== ":add-provider" && provider !== ":configure-provider") return onChange(provider);
    openingSetup.current = true;
    if (provider === ":add-provider") onAddProvider?.(trigger.current);
    else onConfigureProvider?.(value, trigger.current);
  }
  const label = (row?: ProviderOption, current = false) => (
    <span className="flex min-w-0 items-center gap-2">
      {current && unconfigured ? <ProviderPickerIcon provider={value} showBrandLogos={false} unconfigured />
        : row && showProviderLogos && <ProviderPickerIcon provider={row.name} showBrandLogos />}
      <span className={current ? "relative top-px truncate" : "truncate"}>{row?.label ?? emptyLabel}</span>
    </span>
  );
  const action = (id: string, Icon: IconComponent, text: string) => (
    <SelectItem value={id}>
      <span className="flex items-center gap-2">
        <Icon className="h-4 w-4 text-muted-foreground" aria-hidden />
        {text}
      </span>
    </SelectItem>
  );
  return (
    <Select value={value} onValueChange={choose} disabled={disabled}>
      <SelectTrigger ref={trigger} {...triggerProps} type="button" disabled={disabled}
        aria-label={triggerProps?.["aria-label"] ?? selected?.label ?? emptyLabel}
        className={cn("w-full rounded-full font-normal", disabled && "text-muted-foreground")}>
        <SelectValue placeholder={label(selected, true)}>{label(selected, true)}</SelectValue>
      </SelectTrigger>
      <SelectContent onCloseAutoFocus={event => {
        if (openingSetup.current) event.preventDefault();
        openingSetup.current = false;
      }}>
        {providers.map(row => <SelectItem key={row.name} value={row.name}>{label(row)}</SelectItem>)}
        {(onAddProvider || onConfigureProvider) && providers.length > 0 && <SelectSeparator className="my-1 h-px bg-border" />}
        {onConfigureProvider && selected && action(":configure-provider", Pencil,
          t("settings.providers.configureProvider", { provider: selected.label }))}
        {onAddProvider && action(":add-provider", Plus, t("settings.providers.addProvider", { defaultValue: "Add provider" }))}
      </SelectContent>
    </Select>
  );
}

export function ModelIdPicker({
  token, settings, provider, models, value, showProviderLogos, emptyLabel, searchPlaceholder,
  emptyMessage, onProviderOAuthLogin, providerSigningIn = false, onChange,
}: {
  token: string;
  settings: SettingsPayload;
  provider: string;
  models?: string[];
  value: string;
  showProviderLogos: boolean;
  emptyLabel?: string;
  searchPlaceholder?: string;
  emptyMessage?: string;
  onProviderOAuthLogin?: (provider: string) => void;
  providerSigningIn?: boolean;
  onChange: (model: string, info?: Model) => void;
}) {
  const { t } = useTranslation();
  const tx = (key: string, fallback: string) => t(key, { defaultValue: fallback });
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const noticeId = useId();
  const signIn = useRef<HTMLButtonElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const content = useRef<HTMLDivElement>(null);
  const session = useRef({ restore: false, discard: false, committed: "" }).current;
  const effective = provider === "auto" ? settings.agent.resolved_provider ?? provider : provider;
  const row = settingsProviderRow(settings, effective);
  const concrete = !!effective && effective !== "auto";
  const configured = concrete ? !!row?.configured : settingsProviderConfigured(settings, effective);
  const managed = row?.model_catalog === "builtin" || row?.model_catalog === "hybrid";
  const source = models !== undefined ? "static"
    : !concrete ? "auto"
    : !configured ? "unconfigured"
    : row?.auth_type === "oauth" && !managed ? "manual" : "remote";
  const candidate = query.trim();
  const needle = candidate.toLowerCase();
  const deferred = row?.model_catalog !== "local" && DEFERRED_MODEL_LIST_PROVIDERS.has(effective)
    && needle.length < DEFERRED_MODEL_LIST_QUERY_MIN_LENGTH;
  const enabled = open && source === "remote" && !deferred;
  const { payload, loading, refreshing, failed, needsSignIn, retry } = useProviderModelCatalog({
    revision: row ?? settings, token, provider: effective, enabled,
  });
  const authRequired = source !== "static" && needsSignIn;
  const showNotice = authRequired || (enabled && !refreshing && failed);
  const status = payload?.status;
  const detail = payload?.message;
  const authError = status === "auth_error";
  const searchCatalog = payload?.catalog_kind === "catalog" && !needle;
  const showModels = source === "static" || (!authRequired && status === "available" && !searchCatalog);
  const entries = useMemo<Model[]>(() => models?.map(id => ({ id })) ?? payload?.models ?? [], [models, payload?.models]);
  const visible = useMemo(() => {
    if (!showModels) return [];
    const matches = ({ id, label, description, owned_by }: Model) =>
      [id, label, description, owned_by].some(field => field?.toLowerCase().includes(needle));
    return (needle ? entries.filter(matches) : entries).slice(0, 80);
  }, [entries, needle, showModels]);
  const pending = source !== "unconfigured" && !authRequired && !!candidate && candidate !== value;
  const custom = pending && !entries.some(model => model.id === candidate);
  const values = useMemo(() => {
    const ids = visible.map(model => model.id);
    if (custom) ids.push(candidate);
    return ids;
  }, [candidate, custom, visible]);

  useEffect(() => {
    if (open && !loading) (authRequired ? signIn : input).current?.focus();
  }, [open, authRequired, loading]);

  const prefill = !concrete || source === "manual";
  const initialQuery = prefill ? value : "";
  useEffect(() => setQuery(initialQuery), [effective, prefill, value, initialQuery]);

  // Blur and Radix dismissal can both run for the same edit. Only commit it once.
  function commit(id: string) {
    session.committed = id;
    const info = entries.find(model => model.id === id);
    if (info) onChange(id, info);
    else onChange(id);
  }
  function commitPending() {
    if (pending && !session.discard && session.committed !== candidate) commit(candidate);
  }
  function changeOpen(next: boolean) {
    if (next) session.committed = "";
    else commitPending();
    session.discard = false;
    setOpen(next);
  }
  function openPicker(text?: string) {
    if (text !== undefined || !open) setQuery(text ?? initialQuery);
    session.restore = false;
    changeOpen(true);
  }
  function closePicker(restore = false) {
    session.restore = restore;
    setOpen(false);
  }
  function finish(id?: string) {
    session.discard = true;
    if (id !== undefined) commit(id);
    closePicker(true);
  }
  const { inputProps, listProps, getOptionProps } = useComboboxNavigation({
    open, values, selectedValue: value, onSelect: finish, onClose: finish,
  });
  const selectLabel = tx("settings.models.selectModel", "Select model");
  const icon = (unconfigured = false) => (
    <ProviderPickerIcon provider={effective} showBrandLogos={showProviderLogos} unconfigured={unconfigured} />
  );

  function hint() {
    if (authRequired) return null;
    const manual = () => tx("settings.models.unsupportedModelList", "Type a model ID manually.");
    const configure = () => tx("settings.models.providerNotConfigured", "Configure this provider before loading models.");
    const search = () => tx("settings.models.searchCatalog", "Search this provider’s model catalog.");
    if (source === "unconfigured") return configure();
    if (source === "static" && !entries.length) return emptyMessage || manual();
    if (source === "manual") return manual();
    if (source !== "remote") {
      return tx("settings.models.autoProviderCustomOnly", "Enter a model ID manually when using automatic provider selection.");
    }
    if (open && deferred) return search();
    if (status === "not_configured") return configure();
    if (status === "unsupported" || status === "missing_api_base") return detail || manual();
    if (!searchCatalog) return null;
    const count = payload?.model_count ?? entries.length;
    return <>{search()}{count ? <> {t("settings.models.availableCount", {
      defaultValue: "Models available: {{count}}", count,
    })}</> : null}</>;
  }
  const message = loading ? null : hint();

  function renderModel({ id, label, description, context_window }: Model) {
    const selected = id === value;
    const showId = label && label !== id;
    return (
      <ComboboxOption key={id} {...getOptionProps(id)} className={cn(modelOption, "justify-between", selected && "text-foreground")}>
        <span className="flex min-w-0 items-center gap-2">
          {icon(!configured)}
          <span className="min-w-0">
            <span className="block truncate font-medium text-foreground">{label ?? id}</span>
            {description || showId ? (
              <span className="mt-0.5 flex min-w-0 flex-wrap gap-x-2 text-ui-label text-muted-foreground">
                {showId ? <span className="truncate font-mono">{id}</span> : null}{" "}
                {description ? <span className="truncate">{description}</span> : null}
              </span>
            ) : null}
          </span>
        </span>
        <span className="ml-2 flex shrink-0 items-center gap-2 text-[11px] text-muted-foreground">
          {context_window ? <span>{formatContextWindow(context_window)}</span> : null}
          {selected && <Check className="h-3.5 w-3.5 text-foreground" aria-hidden />}
        </span>
      </ComboboxOption>
    );
  }

  return (
    <Popover open={open} onOpenChange={changeOpen}>
      <PopoverAnchor asChild>
        <div className="group relative w-full">
          <span className="pointer-events-none absolute start-3 top-1/2 z-10 -translate-y-1/2">
            {icon(!value.trim() || !configured)}
          </span>
          <SearchInput
            ref={input}
            type="search"
            name="model-search"
            autoComplete="off"
            autoCapitalize="none"
            autoCorrect="off"
            spellCheck={false}
            value={open && !authRequired ? query : value}
            readOnly={authRequired}
            onClick={() => openPicker()}
            onChange={event => openPicker(event.target.value)}
            onBlur={event => {
              if (!open || content.current?.contains(event.relatedTarget)) return;
              commitPending();
              closePicker();
            }}
            {...inputProps}
            onKeyDown={event => {
              if (event.nativeEvent.isComposing) return;
              if (!open && ["ArrowDown", "ArrowUp", "Enter"].includes(event.key)) {
                event.preventDefault();
                openPicker();
              } else inputProps.onKeyDown(event);
            }}
            placeholder={open ? searchPlaceholder || tx("settings.models.searchModels", "Search or type model ID") : emptyLabel || selectLabel}
            aria-label={emptyLabel || selectLabel}
            aria-expanded={open}
            aria-describedby={showNotice ? noticeId : undefined}
            className="h-9 appearance-none ps-9 pe-9 text-[13px] font-medium"
          />
          <span className="pointer-events-none absolute end-3 top-1/2 -translate-y-1/2">
            <ControlChevron className={open ? "rotate-180" : undefined} />
          </span>
        </div>
      </PopoverAnchor>
      <PopoverContent
        ref={content}
        align="end"
        onOpenAutoFocus={event => event.preventDefault()}
        onCloseAutoFocus={event => {
          event.preventDefault();
          if (!session.restore) return;
          session.restore = false;
          input.current?.focus({ preventScroll: true });
        }}
        onEscapeKeyDown={() => {
          session.discard = true;
          session.restore = true;
        }}
        onInteractOutside={event => {
          if (event.target === input.current) event.preventDefault();
          else session.restore = false;
        }}
        className="flex w-[var(--radix-popover-trigger-width)] max-w-[calc(100vw-2rem)] flex-col p-1.5"
      >
        {showNotice && (
          <div className="mx-1 mb-1.5 flex items-start gap-2 rounded-control bg-muted/60 px-2.5 py-2 text-[11px] leading-4">
            {authRequired && icon()}
            <div className="min-w-0 flex-1">
              <div id={noticeId} role="status">
                {authRequired ? (
                  <p className="font-medium text-foreground">
                    {tx("settings.models.catalogAuthRequired", "Authorization expired. Please sign in again.")}
                  </p>
                ) : <>
                  {authError && <p className="break-words font-medium text-destructive">
                    {detail || tx("settings.models.catalogAuthError", "Authentication failed. Check your API key.")}
                  </p>}
                  <p className={authError ? "mt-1 text-muted-foreground" : "font-medium text-foreground"}>
                    <button type="button"
                      className="rounded-sm text-left underline decoration-current/30 underline-offset-2 hover:text-foreground hover:decoration-current focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                      onClick={() => {
                        void retry();
                        input.current?.focus();
                      }}>
                      {tx("settings.models.catalogUnavailable", "Refresh failed. Click to retry")}
                    </button>
                  </p>
                  {status === "error" && detail && <p className="mt-1 break-words text-muted-foreground">{detail}</p>}
                  {status === "available" && <p className="mt-1 text-muted-foreground">
                    {payload?.source !== "fallback"
                      ? tx("settings.models.catalogStale", "Cached list may be out of date.")
                      : tx("settings.models.catalogFallback", "Built-in list may be out of date.")}
                  </p>}
                </>}
              </div>
              {authRequired && onProviderOAuthLogin && row?.oauth_login_supported && (
                <Button ref={signIn} type="button" size="sm" variant="outline"
                  className="mt-2 h-7 rounded-full px-3 text-[11px]"
                  disabled={providerSigningIn}
                  aria-describedby={noticeId}
                  onClick={() => {
                    closePicker();
                    onProviderOAuthLogin(effective);
                  }}>
                  {providerSigningIn
                    ? tx("settings.oauth.signingIn", "Signing in...")
                    : tx("settings.oauth.signInAgain", "Sign in again")}
                </Button>
              )}
            </div>
          </div>
        )}
        {loading ? (
          <SkeletonStatus label={tx("settings.models.loadingModels", "Loading models...")} className="text-[12px]">
            {["w-3/5", "w-4/5", "w-1/2"].map(width => (
              <div key={width} className="flex items-center justify-between gap-2 px-2 py-1.5">
                <div className="h-5 w-5 shrink-0 rounded-md bg-muted-foreground/20" />
                <div className="min-w-0 flex-1">
                  {bar(`h-3 ${width}`, "flex h-[1.5em] items-center")}
                  {managed && bar("h-2.5 w-2/5 bg-muted-foreground/10", "mt-0.5 flex h-[1.5em] items-center text-ui-label")}
                </div>
                {bar("ml-2 h-2.5 w-7 shrink-0 bg-muted-foreground/10")}
              </div>
            ))}
          </SkeletonStatus>
        ) : message !== null && <div className="px-2 py-1.5 text-[11px] leading-4 text-muted-foreground">{message}</div>}
        {values.length ? (
          <div {...listProps} aria-label={searchPlaceholder || selectLabel} className="max-h-[16rem] overflow-y-auto">
            <Scrollbar compact />
            {visible.map(renderModel)}
            {custom && <>
              {visible.length > 0 && <div role="separator" className="-mx-1.5 my-1.5 h-px bg-border/50" />}
              <ComboboxOption {...getOptionProps(candidate)} className={modelOption}>
                <span className="grid h-5 w-5 shrink-0 place-items-center rounded-md bg-muted/80 text-muted-foreground">
                  <Pencil className="h-3 w-3" aria-hidden />
                </span>
                <span className="min-w-0 truncate">
                  {tx("settings.models.useCustomModel", "Use")}{" "}
                  <span className="font-medium text-foreground">“{candidate}”</span>
                </span>
              </ComboboxOption>
            </>}
          </div>
        ) : showModels && (
          <div className="px-2 py-4 text-center text-ui-label text-muted-foreground">
            {tx("settings.models.noModelResults", "No matching models")}
          </div>
        )}
      </PopoverContent>
    </Popover>
  );
}

export function ProviderPickerIcon({ provider, showBrandLogos, unconfigured = false }: {
  provider: string;
  showBrandLogos: boolean;
  unconfigured?: boolean;
}) {
  if (!unconfigured && showBrandLogos && providerBrand(provider)) {
    return <ProviderValueLogo provider={provider} surface="provider-picker" />;
  }
  const Icon = unconfigured ? CircleAlert : PROVIDER_ICONS[provider] ?? Hexagon;
  return (
    <span aria-hidden data-testid={unconfigured ? "provider-picker-unconfigured-icon" : undefined}
      className={cn("grid h-5 w-5 shrink-0 place-items-center",
        unconfigured ? "text-amber-700 dark:text-amber-200" : "rounded-md bg-muted text-muted-foreground")}>
      <Icon className={unconfigured ? "h-4 w-4" : "h-3 w-3"} />
    </span>
  );
}

export function optionRowsWithCurrent(options: ProviderOption[], value: string): ProviderOption[] {
  if (!value || options.some(option => option.name === value)) return options;
  return [{ name: value, label: value }, ...options];
}
