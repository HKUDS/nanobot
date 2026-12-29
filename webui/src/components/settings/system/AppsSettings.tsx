import {
  forwardRef, useEffect, useId, useMemo, useRef, useState,
  type ComponentPropsWithoutRef, type Dispatch, type SetStateAction,
} from "react";
import type { TFunction } from "i18next";
import { useTranslation } from "react-i18next";
import {
  AppActionsIcon, Check, ChevronDown, ChevronRight, Clipboard, ExternalLink, ImportIcon,
  McpIcon, PauseCircle, PlayCircle, Plus, RotateCcw, Trash2, TriangleAlert, UpdateIcon, X,
  type IconComponent,
} from "@/icons";
import { CatalogSkeleton } from "@/components/settings/shared/CatalogSkeleton";
import { CatalogAnimatedBody, CatalogControls, CatalogFilter, CatalogToggle, CatalogToolbar } from "@/components/settings/shared/CatalogToolbar";
import { ProxySettingsControl } from "@/components/settings/shared/ProxySettingsControl";
import { RestartRequiredNotice, SettingsSectionTitle } from "@/components/settings/shared/SettingsControls";
import { SettingsSaveButton } from "@/components/settings/shared/SettingsSaveButton";
import { SettingsTextEditor } from "@/components/settings/shared/SettingsTextEditor";
import {
  AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent,
  AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle, compactAlert,
} from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { Input } from "@/components/ui/input";
import { LoadingRing } from "@/components/ui/loading-ring";
import { AnimatedPresencePanel, BlurMorph, MorphCopyIcon, RollingNumber } from "@/components/ui/motion-primitives";
import { ClearSearch, SearchMark, SearchSummary, useSettledSearch } from "@/components/ui/search";
import { SegmentedControl } from "@/components/ui/segmented-control";
import { Textarea } from "@/components/ui/textarea";
import { LocalToastViewport, ToastProvider, useToast } from "@/components/ui/toast";
import { useCopyFeedback } from "@/hooks/useCopyFeedback";
import { useLogoFallback } from "@/hooks/useLogoFallback";
import { isGenericRepositoryLogoUrl, logoFallbackUrls } from "@/lib/provider-brand";
import type { CliAppInfo, CliAppsPayload, McpOAuthFlowPayload, McpPresetInfo, McpPresetsPayload } from "@/lib/types";
import { cn } from "@/lib/utils";
import { AgentPluginDialog } from "./AgentPluginDialog";
import { CatalogLogoImage } from "./CatalogLogoImage";
import { McpManagementDialog, type McpManagementTab } from "./McpManagementDialog";
import { ActionIcon, ConfirmAppRemoval } from "./apps-dialog-primitives";
import { appInitials, hasActionKey, hasActionPrefix, mcpActivity, mcpDescription, retryActiveAppsCatalog } from "./systemSettingsHelpers";
import "./apps-settings.css";

type AppsCatalogFilter = {
  kind: "all" | "cli" | "plugins" | "mcp";
  status: "all" | "ready";
};
type CatalogItem =
  | { kind: "cli"; app: CliAppInfo; plugin?: McpPresetInfo }
  | { kind: "mcp"; app: McpPresetInfo };
const EMPTY_MCP_FIELDS: Record<string, string> = {};
const INITIAL_CATALOG_LOGOS = 32;
export const CLI_APPS_REFRESH_RETRY_MS = 2_000;
export const CLI_APPS_REFRESH_MAX_RETRIES = 30;

export interface CustomMcpForm {
  name: string;
  transport: "stdio" | "streamableHttp" | "sse";
  auth: "none" | "oauth" | "headers";
  command: string;
  args: string;
  url: string;
  env: string;
  headers: string;
  toolTimeout: string;
  useProxy: boolean;
}

export const DEFAULT_CUSTOM_MCP_FORM: CustomMcpForm = {
  name: "",
  transport: "stdio",
  auth: "none",
  command: "",
  args: "",
  url: "",
  env: "",
  headers: "",
  toolTimeout: "30",
  useProxy: false,
};

type Management = ComponentPropsWithoutRef<typeof McpManagementDialog>;
type CatalogProps = {
  setupName?: string | null;
  onSetupOpened?: () => void;
  onConfigureProxy?: () => void;
  cliApps: CliAppsPayload | null;
  mcpPresets: McpPresetsPayload | null;
  cliAppsLoading: boolean;
  mcpPresetsLoading: boolean;
  query: string;
  showSearch?: boolean;
  searchPending?: boolean;
  searchRef?: React.RefObject<HTMLInputElement>;
  filter: AppsCatalogFilter;
  cliActionKey: string | null;
  mcpActionKey: string | null;
  mcpOAuthFlow: McpOAuthFlowPayload | null;
  mcpOAuthPopupBlocked: boolean;
  mcpOAuthCallbackUrl: string;
  mcpOAuthCompleting: boolean;
  mcpOAuthCallbackError: string | null;
  cliMessage: string | null;
  cliError: string | null;
  cliFocusName: string | null;
  mcpMessage: string | null;
  mcpError: string | null;
  mcpFieldValues: Record<string, Record<string, string>>;
  customMcpForm: CustomMcpForm;
  mcpConfigImport: string;
  requiresRestartPending: boolean;
  onQueryChange: (value: string) => void;
  onFilterChange: (value: AppsCatalogFilter) => void;
  onCliAction: (action: "install" | "update" | "uninstall" | "test", name: string) => void;
  onMcpAction: Management["onAction"];
  onMcpOAuthConnect: Management["onOAuthConnect"];
  onMcpOAuthCancel: () => void;
  onMcpOAuthOpen: () => void;
  onMcpOAuthCallbackUrlChange: (value: string) => void;
  onMcpOAuthComplete: () => void;
  onDismissStatus: () => void;
  onBackToChat: () => void;
  onMcpFieldChange: Management["onFieldChange"];
  onCustomMcpFormChange: Dispatch<SetStateAction<CustomMcpForm>>;
  onMcpConfigImportChange: (value: string) => void;
  onSaveCustomMcp: () => void;
  onImportMcpConfig: () => void;
  onMcpToolsChange: Management["onToolsChange"];
  onRestart?: () => void;
  isRestarting?: boolean;
};

function mcpConnectionStatus(preset: McpPresetInfo) {
  if (preset.proxy_apply_status === "applying") return "connecting";
  if (preset.proxy_apply_status === "failed") return "failed";
  return preset.runtime_status;
}

function mcpPresetReady(preset: McpPresetInfo) {
  return preset.enabled ?? (preset.installed && preset.configured && mcpConnectionStatus(preset) === "connected");
}

function catalogMatches(item: CatalogItem, term: string) {
  const { display_name, name, category, description, requires, source } = item.app;
  const extra = item.kind === "cli" ? [item.app.entry_point] : [
    ...(item.app.permissions ?? []),
    ...(item.app.plugin_skills ?? []).flatMap(skill => [skill.name, skill.description]),
    ...(item.app.plugin_servers ?? []),
    item.app.note,
    item.app.transport,
  ];
  return [display_name, name, category, description, requires, ...extra, source].join(" ").toLowerCase().includes(term);
}

function catalogRows({ cliApps, mcpPresets, filter }: CatalogProps, term: string, managed: string | null) {
  const apps = cliApps?.apps ?? [];
  const presets = mcpPresets?.presets ?? [];
  const installed = new Set(apps.filter(app => app.installed).map(app => app.name));
  const plugins = new Map<string, McpPresetInfo>();
  for (const preset of presets) {
    if (preset.source === "agent-plugin" && preset.managed_by_cli) plugins.set(preset.managed_by_cli, preset);
  }
  const rows: (CatalogItem & { ready: boolean })[] = [];
  let hidden = false;
  const add = (item: CatalogItem) => {
    const kind = item.kind === "mcp" && item.app.source === "agent-plugin" ? "plugins" : item.kind;
    if (filter.kind !== "all" && filter.kind !== kind) return;
    if (term && !catalogMatches(item, term)) return;
    const ready = item.kind === "cli" ? item.app.installed : mcpPresetReady(item.app);
    if (filter.status === "ready" && !ready && !(item.kind === "mcp" && managed === item.app.name)) hidden = true;
    else rows.push({ ...item, ready });
  };
  for (const app of apps) add({ kind: "cli", app, plugin: app.installed ? plugins.get(app.name) : undefined });
  for (const app of presets) {
    if (!app.managed_by_cli || !installed.has(app.managed_by_cli)) add({ kind: "mcp", app });
  }
  rows.sort((a, b) => Number(b.ready) - Number(a.ready) || a.app.display_name.localeCompare(b.app.display_name));
  return { rows, hidden };
}

export function AppsCatalogPage(props: Omit<CatalogProps, "filter" | "onFilterChange"> & { mcpFilterSignal?: number }) {
  const { mcpFilterSignal, ...catalogProps } = props;
  const [selection, setSelection] = useState<AppsCatalogFilter | null>(() =>
    catalogProps.setupName || mcpFilterSignal ? { kind: "mcp", status: "all" } : null,
  );
  const hasReady = Boolean(
    catalogProps.cliApps?.apps.some(app => app.installed) || catalogProps.mcpPresets?.presets.some(mcpPresetReady),
  );
  const waiting = (catalogProps.cliAppsLoading && !catalogProps.cliApps) || (catalogProps.mcpPresetsLoading && !catalogProps.mcpPresets);
  const filter: AppsCatalogFilter = selection ?? { kind: "all", status: hasReady || waiting ? "ready" : "all" };
  useEffect(() => {
    if (mcpFilterSignal) setSelection({ kind: "mcp", status: "all" });
  }, [mcpFilterSignal]);
  useEffect(() => {
    if (selection === null && (hasReady || (catalogProps.cliApps && catalogProps.mcpPresets))) {
      setSelection({ kind: "all", status: hasReady ? "ready" : "all" });
    }
  }, [selection, hasReady, catalogProps.cliApps, catalogProps.mcpPresets]);

  return (
    <ToastProvider scopeKey="apps">
      <AppsCatalogSettings {...catalogProps} filter={filter} onFilterChange={setSelection} showSearch={false} />
    </ToastProvider>
  );
}

export function AppsCatalogSettings(props: CatalogProps) {
  const { t } = useTranslation();
  const { filter, query, showSearch = true, onQueryChange, onFilterChange, onDismissStatus, cliApps, mcpPresets, cliFocusName } = props;
  const [managed, setManaged] = useState<string | null>(null);
  const [removing, setRemoving] = useState<CatalogItem | null>(null);
  const [dismissed, setDismissed] = useState<string | null>(null);
  useEffect(() => setDismissed(null), [cliFocusName]);
  const focused = cliFocusName && cliFocusName !== dismissed
    ? cliApps?.apps.find(app => app.name === cliFocusName && app.installed) : null;
  const local = useSettledSearch(showSearch ? query : "");
  const localInput = useRef<HTMLInputElement>(null);
  const input = props.searchRef ?? localInput;
  const term = (showSearch ? local.query : query).trim().toLowerCase();
  const { rows, hidden } = catalogRows(props, term, managed);
  const needsCli = filter.kind !== "mcp" && !cliApps;
  const loading = (props.mcpPresetsLoading && !mcpPresets) || (props.cliAppsLoading && needsCli);
  const failed = !loading && (!mcpPresets || needsCli);
  const retry = retryActiveAppsCatalog;
  const status = props.cliMessage || props.mcpMessage;
  const error = props.mcpError || props.cliError;
  const showToast = useToast();
  useEffect(() => {
    if (!showToast || (!error && !status)) return;
    if (error) showToast({
      tone: "error",
      message: error,
      dedupeKey: "settings:apps:error",
      ...(failed ? { action: { label: t("common.retry"), run: retry } } : {}),
    });
    if (status) showToast({
      tone: "success",
      message: status,
      dedupeKey: "settings:apps:status",
      secondaryAction: { label: t("common.dismiss") },
    });
    onDismissStatus();
  }, [error, failed, onDismissStatus, retry, showToast, status, t]);

  const pluginLabel = t("settings.apps.filterPlugins", "Plugins");
  const pluginOnly = filter.kind === "plugins";
  const mcpOnly = filter.kind === "mcp";
  const emptyTitle = hidden ? t("settings.apps.emptyReady", "No tools are ready yet")
    : term ? t("settings.apps.empty", "No tools match your search")
    : pluginOnly ? t("settings.apps.emptyPlugins", "No Agent Plugins installed")
    : mcpOnly ? t("settings.apps.emptyIntegrations", "No MCP tools available")
    : t("settings.apps.emptyApps", "No tools available");
  const oauthStatus = mcpOAuthStatus(props, t);
  return (
    <div className="catalog-section">
      <SearchSummary query={term} pending={loading || props.searchPending || local.pending} count={rows.length} />
      <CatalogToolbar search={showSearch ? {
        ...local.inputProps,
        inputRef: input,
        value: query,
        onChange: event => onQueryChange(event.target.value),
        onClear: () => { onQueryChange(""); input.current?.focus(); },
        placeholder: t("settings.apps.searchPlaceholder"),
      } : undefined}>
        <CatalogControls>
          <CatalogFilter<AppsCatalogFilter["kind"]>
            label={t("settings.apps.typeFilter")}
            value={filter.kind}
            options={[
              { value: "all", label: t("settings.apps.allTypes") },
              { value: "cli", label: t("settings.apps.filterCli", "CLI Apps") },
              { value: "plugins", label: pluginLabel },
              { value: "mcp", label: t("settings.apps.filterMcp", "MCP"), targetId: "apps:mcp" },
            ]}
            onChange={kind => onFilterChange({ ...filter, kind })}
          />
          <CatalogToggle label={t("settings.apps.readyOnly")} checked={filter.status === "ready"}
            onChange={ready => onFilterChange({ ...filter, status: ready ? "ready" : "all" })} />
        </CatalogControls>
      </CatalogToolbar>
      <LocalToastViewport surface="catalog" />
      <div role="status" aria-label={t("settings.oauth.authentication")} className="sr-only">{oauthStatus}</div>
      <CatalogAnimatedBody className="space-y-5">
        <AnimatedPresencePanel open={Boolean(focused)}>
          {focused && (
            <CliAppReadyPanel app={focused} catalog={props} onDismiss={() => setDismissed(focused.name)} />
          )}
        </AnimatedPresencePanel>
        <AnimatedPresencePanel open={props.requiresRestartPending}>
          <RestartRequiredNotice
            message={t("settings.apps.restartRequired", "Restart nanobot to apply updated apps and MCP tools.")}
            onRestart={props.onRestart}
            isRestarting={props.isRestarting}
          />
        </AnimatedPresencePanel>
        <section className="rounded-panel bg-settings-surface px-3 py-3 sm:px-4">
          <div className="settings-section-heading border-b border-border/45 pb-2">
            <SettingsSectionTitle>
              {mcpOnly ? t("settings.apps.mcpTools", "MCP tools") : pluginOnly ? pluginLabel : t("settings.apps.featured", "Tools")}
            </SettingsSectionTitle>
            <span className="text-[12px] tabular-nums text-muted-foreground">
              {loading || failed ? "-" : <RollingNumber value={rows.length} />}
            </span>
          </div>
          {rows.length ? (
            <div className="grid grid-cols-1 gap-x-10 gap-y-1 py-3 xl:grid-cols-2">
              {rows.map((item, index) => {
                const row = {
                  catalog: props, t, term,
                  defer: index >= INITIAL_CATALOG_LOGOS,
                  remove: () => setRemoving(item),
                };
                const key = `${item.kind}:${item.app.name}`;
                return item.kind === "cli" ? (
                  <CliRow key={key} {...row} app={item.app} plugin={item.plugin} />
                ) : (
                  <McpRow key={key} {...row} preset={item.app} oauthStatus={oauthStatus}
                    managed={item.app.name === managed} onManage={setManaged} />
                );
              })}
            </div>
          ) : loading ? (
            <CatalogSkeleton label={t("settings.apps.loading", "Loading apps…")} layout="apps"
              appActionLabel={filter.kind === "cli" ? undefined : t("settings.mcp.manage", "Manage")} />
          ) : failed ? (
            <div className="flex flex-col items-center gap-3 px-3 py-12 text-center text-sm text-muted-foreground">
              <p>{t("settings.apps.loadFailed", "Could not load tools.")}</p>
              <Button type="button" size="sm" variant="outline" onClick={() => retry()}
                className="h-8 rounded-full px-3.5 text-[12.5px] font-medium">
                <RotateCcw className="mr-1.5 h-3.5 w-3.5" aria-hidden />
                {t("common.retry")}
              </Button>
            </div>
          ) : (
            <div className="px-3 py-12 text-center text-sm text-muted-foreground">
              <p>{emptyTitle}</p>
              {hidden ? (
                <ClearSearch label={t("common.clearFilter")} onClick={() => onFilterChange({ ...filter, status: "all" })} />
              ) : !term && (mcpOnly || pluginOnly) ? (
                <p className="mx-auto mt-2 max-w-[28rem] text-[12px] leading-5">
                  {mcpOnly ? t("settings.apps.emptyIntegrationsHint", "Add a custom MCP server below")
                    : t("settings.apps.emptyPluginsHint", "Add a plugin to the workspace plugins directory to enable it here")}
                </p>
              ) : null}
            </div>
          )}
        </section>
        <AnimatedPresencePanel open={mcpOnly}>
          <McpCustomServerPanel {...props} />
        </AnimatedPresencePanel>
      </CatalogAnimatedBody>
      <ConfirmAppRemoval
        open={!!removing}
        cli={removing?.kind === "cli"}
        name={removing?.app.display_name ?? ""}
        onCancel={() => setRemoving(null)}
        onConfirm={() => {
          setRemoving(null);
          if (removing?.kind === "cli") props.onCliAction("uninstall", removing.app.name);
          else if (removing) props.onMcpAction("remove", removing.app.name);
        }}
      />
    </div>
  );
}

type RowProps = {
  catalog: CatalogProps;
  t: TFunction;
  term: string;
  defer: boolean;
  remove: () => void;
};

function AppHeading({ title, term, badge, stack }: {
  title: string;
  term: string;
  badge?: string;
  stack?: boolean;
}) {
  return (
    <div className={cn("flex min-w-0", stack
      ? "flex-col items-start gap-0.5 sm:flex-row sm:items-baseline sm:gap-2" : "items-baseline gap-2")}>
      <h3 className={cn("truncate text-[14px] font-semibold leading-5 text-foreground", stack && "max-w-full")}>
        <SearchMark text={title} query={term} />
      </h3>
      {badge !== undefined && (
        <span className="shrink-0 rounded-full bg-muted px-2 py-0.5 text-ui-label font-medium leading-none text-muted-foreground">
          {badge}
        </span>
      )}
    </div>
  );
}

type ActionButtonProps = ComponentPropsWithoutRef<typeof Button> & {
  label: string;
  icon?: IconComponent;
  iconOnly?: boolean;
  busy?: boolean;
  tone?: "default" | "installed" | "danger";
};

const ActionButton = forwardRef<HTMLButtonElement, ActionButtonProps>(function ActionButton({
  label, icon: Icon, iconOnly, busy, disabled, tone = "default", className, ...props
}, ref) {
  return (
    <Button
      aria-label={label}
      {...props}
      ref={ref}
      type="button"
      size={iconOnly ? "icon" : "sm"}
      variant={iconOnly ? "icon" : "ghost"}
      title={iconOnly ? label : undefined}
      disabled={disabled || busy}
      className={cn(
        "rounded-full text-muted-foreground transition-colors",
        iconOnly ? "h-9 w-9" : "h-8 w-auto gap-1.5 ps-3 pe-3.5 text-[12px] font-semibold",
        tone === "installed" && "bg-transparent hover:text-foreground",
        tone === "danger" && "bg-transparent hover:text-destructive",
        tone === "default" && "bg-muted/70 hover:text-foreground",
        className,
      )}
    >
      {busy ? <LoadingRing className="h-4 w-4" /> : Icon && <Icon className="h-4 w-4" aria-hidden />}
      {!iconOnly && <span>{label}</span>}
    </Button>
  );
});

type MenuAction = { key: string; label: string; icon: IconComponent; run: () => void };

function ActionMenu({ items, ...trigger }: ActionButtonProps & { items: MenuAction[] }) {
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <ActionButton {...trigger} icon={AppActionsIcon} tone="installed" />
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end">
        {items.map(({ key, label, icon: Icon, run }) => (
          <DropdownMenuItem key={key} disabled={trigger.disabled} onClick={run}
            tone={key === "uninstall" ? "destructive" : undefined}>
            <Icon aria-hidden />
            {label}
          </DropdownMenuItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

function dialogProps(catalog: CatalogProps, app: McpPresetInfo, onOpenChange: Management["onOpenChange"]) {
  return {
    icon: <AppLogo app={app} compact />,
    actionKey: catalog.mcpActionKey,
    onAction: catalog.onMcpAction,
    onOpenChange,
  };
}

function CliRow({ t, catalog, term, defer, remove, app, plugin }: RowProps & {
  app: CliAppInfo;
  plugin?: McpPresetInfo;
}) {
  const [pluginOpen, setPluginOpen] = useState(false);
  const openPlugin = () => setPluginOpen(true);
  const pending = (action: string) => hasActionKey(catalog.cliActionKey, `${action}:${app.name}`);
  const install = pending("install");
  const uninstall = pending("uninstall");
  const updating = pending("test") || pending("update");
  const busy = install || uninstall || updating;
  const description = app.description || app.requires || app.entry_point || app.name;
  const uninstallLabel = t("settings.cliApps.uninstall", "Uninstall CLI");
  const cliAction = (key: "test" | "update", label: string, icon: IconComponent): MenuAction => ({
    key, label, icon, run: () => catalog.onCliAction(key, app.name),
  });
  const menu = [
    cliAction("test", t("settings.cliApps.test", "Test CLI"), PlayCircle),
    cliAction("update", t("settings.cliApps.update", "Update CLI"), UpdateIcon),
    { key: "uninstall", label: uninstallLabel, icon: Trash2, run: remove },
  ];
  if (plugin) menu.unshift({ key: "plugin", label: t("settings.apps.pluginDetails", "Agent Plugin"), icon: AppActionsIcon, run: openPlugin });

  return (
    <article className="apps-catalog-row flex min-w-0 items-center gap-3 px-3 py-3">
      <AppLogo cli app={app} defer={defer} />
      <div className="min-w-0 flex-1">
        <AppHeading title={app.display_name} term={term} badge={t("settings.apps.cliLabel", "App")} />
        <p className="mt-0.5 truncate text-[12.5px] leading-5 text-muted-foreground">
          <SearchMark text={description} query={term} />
        </p>
        {plugin?.enabled === false && (
          <button type="button" onClick={openPlugin} className="text-left text-[12px] font-medium text-destructive underline">
            {t("settings.apps.pluginDisabled", "Agent Plugin disabled")}
          </button>
        )}
      </div>
      <div className="flex shrink-0 items-center gap-1">
        {app.installed ? <>
          <ActionMenu label={t("settings.cliApps.statusInstalled", "CLI installed")} iconOnly
            busy={updating} disabled={busy} items={menu} />
          <ActionButton label={uninstallLabel} iconOnly icon={Trash2} tone="danger"
            busy={uninstall} disabled={busy} onClick={remove} />
        </> : (
          <ActionButton
            iconOnly icon={Plus}
            label={app.install_supported ? t("settings.cliApps.install", "Install CLI") : t("settings.cliApps.unavailable", "Unavailable")}
            busy={app.install_supported && install}
            disabled={!app.install_supported}
            onClick={() => catalog.onCliAction("install", app.name)}
          />
        )}
      </div>
      {plugin && pluginOpen && <AgentPluginDialog open plugin={plugin} {...dialogProps(catalog, plugin, setPluginOpen)} />}
    </article>
  );
}

function mcpStatus(preset: McpPresetInfo, runtime: string | undefined, t: TFunction) {
  if (preset.enabled !== undefined) {
    return preset.enabled ? t("settings.values.enabled", "Enabled") : t("settings.values.disabled", "Disabled");
  }
  if (runtime === "connected") return t("connection.open", "Connected");
  switch (preset.status) {
    case "configured": return t("settings.mcp.statusConfigured", "Configured");
    case "missing_credentials": return t("settings.mcp.statusMissingCredentials", "Needs key");
    case "missing_dependency": return t("settings.mcp.statusMissingDependency", "Needs dependency");
    case "coming_soon": return t("settings.mcp.statusComingSoon", "Coming soon");
    default: return t("settings.mcp.statusNotInstalled", "Not enabled");
  }
}

function McpRow({ catalog, t, preset, term, defer, remove, managed, onManage, oauthStatus }: RowProps & {
  preset: McpPresetInfo;
  managed: boolean;
  onManage: (name: string | null) => void;
  oauthStatus: string;
}) {
  const { name, display_name, enabled, install_supported, installed, configured: hasConfig, required_fields } = preset;
  const { mcpActionKey, onSetupOpened, onMcpAction } = catalog;
  const [tab, setTab] = useState<McpManagementTab>("overview");
  const statusId = useId();
  const setup = catalog.setupName === name;
  useEffect(() => {
    if (!setup) return;
    setTab("connection");
    onManage(name);
    onSetupOpened?.();
  }, [setup, name, onManage, onSetupOpened]);
  const changeOpen = (open: boolean) => onManage(open ? name : null);
  const manage = (next: McpManagementTab = "overview") => {
    setTab(next);
    changeOpen(true);
  };
  const plugin = preset.source === "agent-plugin";
  const badge = catalog.filter.kind !== "all" ? undefined
    : plugin ? t("settings.apps.filterPlugins", "Plugins") : t("settings.apps.mcpLabel", "MCP");
  const values = catalog.mcpFieldValues[name] ?? EMPTY_MCP_FIELDS;
  const activity = mcpActivity(mcpActionKey, name);
  const disabling = hasActionKey(mcpActionKey, `disable:${name}`);
  const busy = activity.busy || disabling;
  const otherOAuth = hasActionPrefix(mcpActionKey, "oauth:") && !activity.oauth;
  const authorizing = catalog.mcpOAuthFlow?.name === name;
  const configured = installed && hasConfig;
  const runtime = enabled === undefined ? mcpConnectionStatus(preset) : undefined;
  const connecting = authorizing || (runtime === "connecting" && configured);
  const failed = installed && runtime === "failed";
  const status = mcpStatus(preset, runtime, t);
  const connectingLabel = t("settings.mcp.connectingLabel");
  const failedLabel = t("settings.mcp.connectionFailed");
  const detail = mcpDescription(preset, t) || preset.requires;
  const enable = () => onMcpAction("enable", name, values);
  const action = () => {
    if (authorizing) return (
      <ActionButton label={t("settings.actions.cancel", "Cancel")} tone="danger" onClick={catalog.onMcpOAuthCancel} />
    );
    if (connecting && preset.proxy_apply_status !== "applying") return (
      <ActionButton label={t("settings.mcp.remove", "Remove")} iconOnly icon={Trash2} tone="danger"
        busy={activity.remove} disabled={busy} onClick={remove} />
    );
    const manageLabel = t("settings.mcp.manage", "Manage");
    if (enabled) return (
      <ActionMenu
        label={status}
        aria-label={`${display_name}: ${status}`}
        disabled={busy}
        busy={disabling}
        items={[
          { key: "manage", label: manageLabel, icon: AppActionsIcon, run: () => manage() },
          { key: "disable", label: t("settings.nanobotFeatures.disable", "Disable"), icon: PauseCircle, run: () => onMcpAction("disable", name) },
        ]}
      />
    );
    if (failed || (enabled === undefined && configured)) return (
      <ActionButton
        aria-label={t("settings.mcp.manageTitle", { name: display_name, defaultValue: "Manage {{name}}" })}
        label={failed ? t("settings.mcp.fixConnection", "Fix connection") : manageLabel}
        icon={AppActionsIcon}
        busy={!failed && activity.manage}
        disabled={failed ? otherOAuth : busy}
        tone={runtime === "connected" ? "installed" : "default"}
        onClick={() => manage(failed ? "connection" : "overview")}
      />
    );
    if (enabled === false) return (
      <ActionButton label={t("settings.nanobotFeatures.enable", "Enable")} busy={activity.enable} onClick={enable} />
    );
    const oauth = preset.auth === "oauth" && install_supported;
    const incomplete = installed && !hasConfig;
    if (!incomplete && !install_supported) return <ActionButton label={t("settings.mcp.comingSoon", "Coming soon")} disabled />;
    const configure = incomplete && !oauth;
    const hasFields = required_fields.length > 0;
    const needsInput = preset.transport !== "stdio" || (incomplete && hasFields)
      || required_fields.some(field => field.required && !field.configured);
    const enableLabel = t("settings.mcp.enable", "Enable");
    return (
      <ActionButton
        aria-label={!configure ? t("settings.mcp.connectTitle", { name: display_name, defaultValue: "Connect {{name}}" })
          : hasFields ? t("settings.mcp.configure", "Configure") : enableLabel}
        label={!configure ? t("settings.mcp.setup", "Connect") : hasFields ? t("settings.mcp.configure", "Connect") : enableLabel}
        busy={oauth ? activity.oauth : activity.enable}
        disabled={oauth && otherOAuth}
        onClick={() => {
          if (needsInput) manage("connection");
          else if (oauth) catalog.onMcpOAuthConnect(name);
          else enable();
        }}
      />
    );
  };
  return (
    <article className="min-w-0 rounded-control transition-colors settings-hover">
      <div className="group flex min-w-0 flex-wrap items-center gap-x-3 gap-y-2 px-3 py-3">
        <button
          type="button"
          aria-label={display_name}
          aria-describedby={connecting ? statusId : undefined}
          onClick={() => manage()}
          className="flex min-w-0 flex-[1_1_6rem] items-center gap-3 rounded-control text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        >
          <AppLogo app={preset} defer={defer} />
          <div className="min-w-0 flex-1">
            <AppHeading title={display_name} term={term} badge={badge} stack={plugin && badge !== undefined} />
            <p id={statusId} className={cn(
              "mt-0.5 flex min-w-0 items-center gap-1.5 text-[12.5px] leading-5 text-muted-foreground",
              !connecting && failed && "font-medium text-destructive",
            )}>
              {connecting ? <LoadingRing className="h-3.5 w-3.5 shrink-0" />
                : failed && <TriangleAlert className="h-3.5 w-3.5 shrink-0" aria-hidden />}
              <span className="truncate">
                {connecting ? connectingLabel : failed ? failedLabel : <SearchMark text={detail} query={term} />}
              </span>
            </p>
          </div>
        </button>
        <div className="ml-auto flex shrink-0 items-center gap-1">{action()}</div>
      </div>
      <OAuthPanel catalog={catalog} active={authorizing} name={name} status={oauthStatus} t={t} />
      {managed && (plugin ? (
        <AgentPluginDialog open plugin={preset} {...dialogProps(catalog, preset, changeOpen)} />
      ) : (
        <McpManagementDialog
          preset={preset}
          values={values}
          {...dialogProps(catalog, preset, changeOpen)}
          statusLabel={runtime === "connecting" ? connectingLabel : failed ? failedLabel : status}
          statusTone={runtime === "connecting" ? "neutral" : failed ? "warning" : configured ? "success" : "neutral"}
          tab={tab}
          onTabChange={setTab}
          onConfigureProxy={catalog.onConfigureProxy}
          onFieldChange={catalog.onMcpFieldChange}
          onOAuthConnect={catalog.onMcpOAuthConnect}
          onToolsChange={catalog.onMcpToolsChange}
        />
      ))}
    </article>
  );
}

function mcpOAuthStatus({ mcpOAuthFlow: flow, mcpOAuthPopupBlocked }: CatalogProps, t: TFunction) {
  if (!flow) return "";
  switch (flow.status) {
    case "starting": return t("settings.mcp.preparingSignIn", "Preparing secure sign-in...");
    case "authorization_required":
      if (flow.completion_input === "callback_url") {
        return t("settings.mcp.manualCallbackRequired", "Finish signing in, then paste the callback URL into nanobot.");
      }
      return mcpOAuthPopupBlocked
        ? t("settings.mcp.openSignInToContinue", "Open the sign-in page to continue.")
        : t("settings.mcp.finishSignInInBrowser", "Complete sign-in in the browser window.");
    case "connecting": return t("settings.mcp.finishingConnection", "Finishing connection...");
    case "authorized": return t("settings.mcp.activatingTools", "Activating tools...");
    case "connected": return t("settings.mcp.connected", "Connected.");
    case "failed": return t("settings.mcp.connectionFailed", "Connection failed");
    case "cancelled": return t("settings.mcp.connectionCancelled", "Connection cancelled.");
  }
}

function OAuthPanel({ catalog, active, name, status, t }: {
  catalog: CatalogProps;
  active: boolean;
  name: string;
  status: string;
  t: TFunction;
}) {
  const { mcpOAuthFlow: flow, mcpOAuthCallbackError: error, mcpOAuthCompleting: completing } = catalog;
  const manual = flow?.completion_input === "callback_url";
  const open = active && !!flow?.authorization_url && (manual || catalog.mcpOAuthPopupBlocked);
  const id = `mcp-oauth-callback-${name}`;
  const resume = open && (
    <Button type="button" size="sm" variant="outline" onClick={catalog.onMcpOAuthOpen}
      className={manual ? "h-9 w-full rounded-full ps-4 pe-3 text-[12px] font-semibold sm:w-auto"
        : "h-8 rounded-full ps-3.5 pe-3 text-[12px] font-semibold"}>
      {t("settings.mcp.continueSignIn", "Continue sign-in")}
      <ExternalLink className="ml-1.5 h-3.5 w-3.5" aria-hidden />
    </Button>
  );
  return (
    <AnimatedPresencePanel open={open}>
      {!open ? null : manual ? (
        <form
          className="mx-3 mb-3 min-w-0 space-y-3 rounded-control bg-background/55 p-3"
          onSubmit={event => {
            event.preventDefault();
            catalog.onMcpOAuthComplete();
          }}
        >
          <div className="flex min-w-0 items-start gap-2.5 text-[12.5px] text-muted-foreground">
            <Clipboard className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden />
            <div className="min-w-0 space-y-1">
              <p className="font-medium text-foreground">{t("settings.oauth.pasteCallbackToContinue")}</p>
              <p id={`${id}-help`} className="leading-5">
                {t("settings.mcp.manualCallbackHelp",
                  "After approving access, the localhost page will not load. Copy its full URL from the address bar and paste it here.")}
              </p>
            </div>
          </div>
          <div className="min-w-0 space-y-2">
            <label htmlFor={id} className="block text-xs font-medium text-foreground">{t("settings.oauth.callbackUrl")}</label>
            <Textarea
              id={id}
              value={catalog.mcpOAuthCallbackUrl}
              onChange={event => catalog.onMcpOAuthCallbackUrlChange(event.target.value)}
              placeholder={t("settings.oauth.callbackUrlPlaceholder")}
              autoComplete="off"
              spellCheck={false}
              required
              aria-invalid={Boolean(error)}
              aria-describedby={error ? `${id}-help ${id}-error` : `${id}-help`}
              className="min-h-[88px] w-full resize-y break-all font-mono text-[12px] leading-5"
            />
            <AnimatedPresencePanel open={Boolean(error)}>
              {error && <p id={`${id}-error`} role="alert" className="text-[12px] leading-5 text-destructive">{error}</p>}
            </AnimatedPresencePanel>
          </div>
          <div className="flex flex-col gap-2 sm:flex-row sm:justify-end">
            {resume}
            <Button type="submit" size="sm" disabled={completing}
              className="h-9 w-full rounded-full px-4 text-[12px] font-semibold sm:w-auto">
              {completing && <LoadingRing className="mr-1.5 h-3.5 w-3.5" />}
              {t("settings.oauth.finishSignIn")}
            </Button>
          </div>
        </form>
      ) : (
        <div className="mx-3 mb-3 flex flex-col gap-2.5 rounded-control bg-background/55 p-3">
          <div className="flex min-w-0 items-center gap-2.5 text-[12.5px] text-muted-foreground">
            <span>{status}</span>
          </div>
          <div className="flex shrink-0 items-center justify-end gap-2">{resume}</div>
        </div>
      )}
    </AnimatedPresencePanel>
  );
}

interface McpImportDiff {
  added: string[];
  overwritten: string[];
}

function parseImportDiff(source: string, presets: McpPresetInfo[] | undefined): McpImportDiff | null {
  try {
    const config = JSON.parse(source);
    if (!config || typeof config !== "object" || Array.isArray(config)) return null;
    const servers = (config as Record<string, unknown>).mcpServers ?? config;
    if (!servers || typeof servers !== "object" || Array.isArray(servers)) return null;
    const rawNames = Object.keys(servers as Record<string, unknown>);
    if (!rawNames.length) return null;
    const existing = new Set(
      (presets ?? [])
        .filter(preset => preset.installed && preset.source !== "agent-plugin")
        .map(preset => preset.name.trim().toLowerCase()),
    );
    const seen = new Set<string>();
    const added: string[] = [];
    const overwritten: string[] = [];
    for (const rawName of rawNames) {
      const label = rawName.trim() || rawName;
      const key = label.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      if (existing.has(key)) overwritten.push(label);
      else added.push(label);
    }
    if (!added.length && !overwritten.length) return null;
    return { added, overwritten };
  } catch { return null; }
}

function McpCustomServerPanel({
  mcpPresets, customMcpForm: form, mcpConfigImport: configImport, mcpActionKey,
  onCustomMcpFormChange, onMcpConfigImportChange, onSaveCustomMcp, onImportMcpConfig, onConfigureProxy,
}: CatalogProps) {
  const { t } = useTranslation();
  const oauthHelpId = useId();
  const headersInputId = useId();
  const headersHelpId = useId();
  const [activeMode, setActiveMode] = useState<"custom" | "import" | null>(null);
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const [importPreview, setImportPreview] = useState<McpImportDiff | null>(null);
  const importDiff = useMemo(() => parseImportDiff(configImport, mcpPresets?.presets), [configImport, mcpPresets?.presets]);
  const remote = form.transport !== "stdio";
  const busy = hasActionPrefix(mcpActionKey, "custom:");
  const importBusy = hasActionKey(mcpActionKey, "import");
  const required = !form.name.trim() ? t("common.nameRequired", "Enter a name.")
    : remote ? !form.url.trim() && t("settings.mcp.enterUrl", "Enter the server URL.")
    : !form.command.trim() && t("settings.mcp.enterCommand", "Enter the server command.");
  const update = <K extends keyof CustomMcpForm>(key: K, value: CustomMcpForm[K]) => {
    onCustomMcpFormChange(prev => ({ ...prev, [key]: value }));
  };
  const modes = [
    { mode: "custom", icon: McpIcon, label: t("settings.mcp.customAction", "Custom") },
    { mode: "import", icon: ImportIcon, label: t("settings.mcp.importAction", "Import") },
  ] as const;
  const labelClass = "mb-1.5 block text-[11.5px] font-medium text-muted-foreground";
  const advancedLabel = "mb-1 block text-[11.5px] font-medium text-muted-foreground";
  const input = (key: "name" | "url" | "command" | "toolTimeout", label: string, placeholder?: string) => (
    <label className={key === "toolTimeout" ? "min-w-0" : key === "name" ? "min-w-0 flex-1" : "block min-w-0"}>
      <span className={key === "toolTimeout" ? advancedLabel : labelClass}>{label}</span>
      <Input
        value={form[key]}
        onChange={event => update(key, event.target.value)}
        inputMode={key === "toolTimeout" ? "numeric" : undefined}
        placeholder={placeholder}
        className="h-9 rounded-full bg-background/80 text-[12.5px]"
      />
    </label>
  );
  const editor = (key: "args" | "env" | "import", title: string, placeholder: string) => (
    <label className={key === "import" ? "min-w-0 flex-1" : "min-w-0"}>
      <span className={key === "import" ? labelClass : advancedLabel}>{title}</span>
      <SettingsTextEditor
        title={title}
        value={key === "import" ? configImport : form[key]}
        onSave={key === "import" ? onMcpConfigImportChange : value => update(key, value)}
        placeholder={placeholder}
      />
    </label>
  );
  const headers = t("settings.mcp.headers", "Headers (JSON)");
  const panelClass = "border-t border-border/35 bg-muted/18 px-3 py-3";
  return (
    <section className="overflow-hidden rounded-floating bg-settings-surface">
      <div className="flex flex-col gap-3 px-3 py-3 sm:flex-row sm:items-center sm:justify-between">
        <div className="flex min-w-0 items-center gap-3">
          <span className="grid h-9 w-9 shrink-0 place-items-center rounded-control bg-muted text-muted-foreground">
            <McpIcon className="h-4 w-4" aria-hidden />
          </span>
          <div className="min-w-0">
            <h3 className="text-[13px] font-semibold leading-5 text-foreground">{t("settings.mcp.moreOptions", "Add MCP server")}</h3>
            <p className="truncate text-[12px] text-muted-foreground">
              {t("settings.mcp.moreOptionsSubtitle", "Connect a custom MCP server or import an existing configuration.")}
            </p>
          </div>
        </div>
        <div className="grid grid-cols-2 gap-2 sm:flex sm:shrink-0">
          {modes.map(({ mode, icon: Icon, label }) => (
            <Button key={mode} type="button" size="sm"
              variant={activeMode === mode ? "default" : "outline"}
              onClick={() => setActiveMode(current => current === mode ? null : mode)}
              className="h-8 rounded-full ps-3 pe-3.5 text-[12px] font-semibold">
              <Icon className="mr-1.5 h-3.5 w-3.5" aria-hidden />
              {label}
            </Button>
          ))}
        </div>
      </div>
      <AnimatedPresencePanel open={activeMode === "custom"}>
        <div className={panelClass}>
          <div className="flex flex-col gap-3 xl:flex-row xl:items-end">
            {input("name", t("settings.mcp.serverName", "Server name"), "docs")}
            <div className="min-w-[228px]">
              <span className={labelClass}>{t("settings.mcp.transport", "Transport")}</span>
              <SegmentedControl<CustomMcpForm["transport"]>
                value={form.transport}
                options={[
                  { value: "stdio", label: "stdio" },
                  { value: "streamableHttp", label: "HTTP" },
                  { value: "sse", label: "SSE" },
                ]}
                onChange={value => update("transport", value)}
              />
            </div>
            <BlurMorph contentKey={remote ? "remote" : "stdio"} variant="block" className="min-w-0 flex-[1.4]">
              {remote ? input("url", t("settings.mcp.serverUrl", "URL"), form.transport === "sse" ? "https://example.com/sse" : "https://example.com/mcp")
                : input("command", t("settings.mcp.command", "Command"), "npx")}
            </BlurMorph>
          </div>
          <AnimatedPresencePanel open={remote}>
            <div className="mt-3 grid min-w-0 gap-3 sm:grid-cols-[minmax(0,auto)_minmax(0,1fr)] sm:items-end">
              <fieldset className="min-w-0" aria-describedby={form.auth === "oauth" ? oauthHelpId : undefined}>
                <legend className={labelClass}>{t("settings.mcp.authentication", "Authentication")}</legend>
                <SegmentedControl<CustomMcpForm["auth"]>
                  value={form.auth}
                  options={[
                    { value: "none", label: t("settings.mcp.authNone", "None") },
                    { value: "oauth", label: "OAuth" },
                    { value: "headers", label: t("settings.mcp.authHeaders", "Headers") },
                  ]}
                  onChange={value => update("auth", value)}
                  className="w-full sm:w-auto"
                  itemClassName="min-w-0 flex-1 sm:flex-none"
                />
              </fieldset>
              <AnimatedPresencePanel open={form.auth === "oauth"}>
                <p id={oauthHelpId} className="pb-1 text-[12px] leading-5 text-muted-foreground">
                  {t("settings.mcp.oauthAfterSave", "Save the server, then select Connect to sign in.")}
                </p>
              </AnimatedPresencePanel>
            </div>
            <ProxySettingsControl
              className="mt-3 rounded-control bg-background/55 px-3 py-3"
              checked={form.useProxy}
              disabled={busy}
              onChange={value => update("useProxy", value)}
              onConfigure={onConfigureProxy}
            />
          </AnimatedPresencePanel>
          <AnimatedPresencePanel open={remote && form.auth === "headers"}>
            <div className="mt-3 min-w-0">
              <label htmlFor={headersInputId} className={advancedLabel}>{headers}</label>
              <SettingsTextEditor id={headersInputId} title={headers} value={form.headers}
                onSave={value => update("headers", value)} placeholder={'{"Authorization":"Bearer ..."}'} />
              <p id={headersHelpId} className="mt-1 text-[11.5px] leading-5 text-muted-foreground">
                {t("settings.mcp.headersHelp", "Add the request headers used by this server.")}
              </p>
            </div>
          </AnimatedPresencePanel>
          <Button
            type="button" size="sm" variant="ghost"
            onClick={() => setAdvancedOpen(open => !open)}
            className="mt-2 h-8 rounded-full px-3 text-[12px] font-medium text-muted-foreground hover:text-foreground"
          >
            <ChevronDown className={cn("mr-1.5 h-3.5 w-3.5 motion-safe:transition-transform", advancedOpen && "rotate-180")} aria-hidden />
            {advancedOpen ? t("settings.mcp.hideAdvanced", "Hide advanced options") : t("settings.mcp.advancedOptions", "Advanced options")}
          </Button>
          <AnimatedPresencePanel open={advancedOpen}>
            <div className={cn("mt-2 grid gap-2", remote
              ? "xl:grid-cols-[minmax(0,1fr)_180px]" : "xl:grid-cols-[minmax(0,1.2fr)_minmax(0,1fr)_180px]")}>
              {!remote && editor("args", t("settings.mcp.args", "Arguments (JSON)"), '["-y", "docs-mcp"]')}
              {editor("env", t("settings.mcp.env", "Environment variables (JSON)"), '{"API_KEY":"..."}')}
              {input("toolTimeout", t("settings.mcp.timeout", "Tool timeout (seconds)"))}
            </div>
          </AnimatedPresencePanel>
          <div className="mt-3 flex flex-wrap items-center justify-end gap-2">
            <SettingsSaveButton size="sm" onSave={onSaveCustomMcp} disabled={busy} reason={required}
              className="h-9 w-full rounded-full px-4 text-[12.5px] font-semibold sm:w-auto">
              <ActionIcon busy={busy} icon={Check} />
              {t("settings.mcp.saveCustom", "Save MCP server")}
            </SettingsSaveButton>
          </div>
        </div>
      </AnimatedPresencePanel>
      <AnimatedPresencePanel open={activeMode === "import"}>
        <div className={panelClass}>
          <div className="flex flex-col gap-2 xl:flex-row xl:items-end">
            {editor("import", t("settings.mcp.configImport", "Import mcp.json"), '{"mcpServers":{"docs":{"command":"npx","args":["-y","docs-mcp"]}}}')}
            <SettingsSaveButton
              size="sm"
              onSave={() => { if (importDiff) setImportPreview(importDiff); }}
              disabled={importBusy}
              reason={!importDiff && t("settings.mcp.enterImportConfig", "Enter a JSON configuration with at least one MCP server.")}
              className="h-9 shrink-0 rounded-full px-4 text-[12.5px] font-semibold"
            >
              <ActionIcon busy={importBusy} icon={ImportIcon} />
              {t("settings.mcp.importConfig", "Import")}
            </SettingsSaveButton>
          </div>
        </div>
      </AnimatedPresencePanel>
      <AlertDialog open={importPreview !== null} onOpenChange={open => { if (!open && !importBusy) setImportPreview(null); }}>
        <AlertDialogContent className={compactAlert.content}>
          <AlertDialogHeader className={compactAlert.header}>
            <AlertDialogTitle className={compactAlert.title}>
              {t("settings.mcp.importConfirmTitle")}
            </AlertDialogTitle>
            <AlertDialogDescription className="text-ui">
              {importPreview?.overwritten.length
                ? t("settings.mcp.importConfirmOverwriteDescription")
                : t("settings.mcp.importConfirmAddDescription")}
            </AlertDialogDescription>
          </AlertDialogHeader>
          {importPreview && (
            <div className="max-h-56 space-y-3 overflow-y-auto">
              {importPreview.overwritten.length > 0 && (
                <div className="space-y-1.5">
                  <p className="text-ui-label font-semibold text-destructive">
                    {t("settings.mcp.importOverwriteHeading", { count: importPreview.overwritten.length })}
                  </p>
                  <ul className="flex flex-wrap gap-1.5">
                    {importPreview.overwritten.map(name => (
                      <li key={name}>
                        <code className="inline-block rounded-control bg-destructive/10 px-2 py-0.5 font-mono text-ui-label text-destructive">
                          {name}
                        </code>
                      </li>
                    ))}
                  </ul>
                </div>
              )}
              {importPreview.added.length > 0 && (
                <div className="space-y-1.5">
                  <p className="text-ui-label font-semibold text-foreground">
                    {t("settings.mcp.importAddHeading", { count: importPreview.added.length })}
                  </p>
                  <ul className="flex flex-wrap gap-1.5">
                    {importPreview.added.map(name => (
                      <li key={name}>
                        <code className="inline-block rounded-control bg-muted px-2 py-0.5 font-mono text-ui-label text-foreground">
                          {name}
                        </code>
                      </li>
                    ))}
                  </ul>
                </div>
              )}
            </div>
          )}
          <AlertDialogFooter className={compactAlert.footer}>
            <AlertDialogCancel className={compactAlert.cancel} disabled={importBusy}>
              {t("settings.actions.cancel", "Cancel")}
            </AlertDialogCancel>
            <AlertDialogAction
              className={importPreview?.overwritten.length ? compactAlert.destructive : undefined}
              disabled={importBusy}
              onClick={() => {
                setImportPreview(null);
                onImportMcpConfig();
              }}
            >
              {importPreview?.overwritten.length
                ? t("settings.mcp.importConfirmOverwriteAction")
                : t("settings.mcp.importConfig", "Import")}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </section>
  );
}

function AppLogo({ app, cli, compact, defer }: {
  app: CliAppInfo | McpPresetInfo;
  cli?: boolean;
  compact?: boolean;
  defer?: boolean;
}) {
  const urls = useMemo(() => cli && isGenericRepositoryLogoUrl(app.logo_url)
    ? [] : logoFallbackUrls(app.logo_url), [cli, app.logo_url]);
  const { logoUrl, logoLoaded, onLogoError, onLogoLoad } = useLogoFallback(urls);
  const image = logoUrl ? (
    <CatalogLogoImage
      defer={defer}
      src={logoUrl}
      alt=""
      decoding="async"
      loading="lazy"
      referrerPolicy={cli ? "no-referrer" : undefined}
      draggable={cli ? false : undefined}
      className={cn("h-full w-full object-contain", cli && [
        "absolute transition-opacity duration-150 motion-reduce:transition-none",
        logoLoaded ? "opacity-100" : "opacity-0",
      ])}
      onLoad={onLogoLoad}
      onError={onLogoError}
    />
  ) : null;
  const base = cn("grid h-9 w-9 shrink-0 place-items-center", compact ? "rounded-control" : "rounded-[10px]");
  if (compact && !image && app.source !== "agent-plugin") {
    return <span className={cn(base, "bg-foreground/[0.06]")}><McpIcon className="size-6" aria-hidden /></span>;
  }
  if (!cli) return image ? <span className={cn(base, "overflow-hidden")}>{image}</span> : (
    <span className={cn(base, "font-semibold text-[12px]", app.brand_color ? "text-white" : "text-muted-foreground")}
      style={{ backgroundColor: app.brand_color || "hsl(var(--muted))" }}>
      {appInitials(app)}
    </span>
  );
  const loaded = image && logoLoaded;
  return (
    <span
      className={cn(base, "relative overflow-hidden text-[12px] font-semibold", loaded ? "bg-transparent" : "bg-muted")}
      style={{ color: app.brand_color || "hsl(var(--muted-foreground))" }}
    >
      <span aria-hidden className={cn("transition-opacity duration-150 motion-reduce:transition-none", loaded ? "opacity-0" : "opacity-100")}>
        {appInitials(app)}
      </span>
      {image}
    </span>
  );
}

function CliAppReadyPanel({ app, catalog, onDismiss }: { app: CliAppInfo; catalog: CatalogProps; onDismiss: () => void }) {
  const { t } = useTranslation();
  const { onBackToChat } = catalog;
  const prompt = t("settings.cliApps.readyPrompt", {
    name: app.name,
    defaultValue: "Use @{{name}} to inspect what this CLI can do.",
  });
  const { copied, copy: copyPrompt } = useCopyFeedback(prompt, 1400);
  return (
    <section className="rounded-control bg-settings-surface px-4 py-3">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center">
        <AppLogo cli app={app} />
        <div className="min-w-0 flex-1">
          <div className="flex min-w-0 flex-wrap items-center gap-2">
            <h3 className="truncate text-[14px] font-semibold leading-5 text-foreground">{app.display_name}</h3>
            <span className="inline-flex shrink-0 items-center gap-1 rounded-full bg-muted ps-2 pe-2.5 py-0.5 text-ui-label font-medium text-muted-foreground">
              <Check className="h-3 w-3 text-emerald-600 dark:text-emerald-300" aria-hidden />
              {t("settings.cliApps.readyStatus", "Ready")}
            </span>
          </div>
          <div className="mt-0.5 flex min-w-0 flex-wrap items-center gap-1.5 text-[12px] text-muted-foreground">
            <span className="font-mono">@{app.name}</span>
            <span className="truncate font-mono">{app.entry_point || app.name}</span>
            <span>{app.category}</span>
          </div>
        </div>
        <div className="flex shrink-0 flex-wrap items-center gap-2">
          <Button
            type="button" size="sm" variant="ghost"
            onClick={copyPrompt}
            className="h-8 gap-1.5 rounded-full px-3.5 text-[12px] font-medium text-muted-foreground settings-hover hover:text-foreground"
          >
            <MorphCopyIcon copied={copied} className="h-3.5 w-3.5" />
            <BlurMorph contentKey={copied ? "copied" : "idle"} inline>
              {copied ? t("settings.cliApps.readyCopied", "Copied")
                : t("settings.cliApps.readyTry", { name: app.name, defaultValue: "Try @{{name}}" })}
            </BlurMorph>
          </Button>
          <Button type="button" size="sm" onClick={onBackToChat}
            className="group h-8 rounded-full ps-3.5 pe-2.5 text-[12px] font-semibold">
            {t("settings.cliApps.openChat", "Open chat")}
            <ChevronRight className="ml-1.5 h-3.5 w-3.5 transition-transform duration-150 group-hover:translate-x-0.5 motion-reduce:transition-none" aria-hidden />
          </Button>
          <Button
            type="button" size="icon" variant="ghost"
            aria-label={t("common.dismiss")}
            onClick={onDismiss}
            className="h-8 w-8 shrink-0 rounded-full text-muted-foreground hover:text-foreground"
          >
            <X className="h-4 w-4" aria-hidden />
          </Button>
        </div>
      </div>
    </section>
  );
}
