import { ClearSearch, SearchMark, SearchSummary, useSettledSearch } from "@/components/ui/search";
import { SettingsSaveButton } from "@/components/settings/shared/SettingsSaveButton";
import "./apps-settings.css";
import { LoadingRing } from "@/components/ui/loading-ring";

import {
  AppActionsIcon,
  Check,
  ChevronDown,
  ChevronRight,
  Clipboard,
  ExternalLink,
  ImportIcon,
  McpIcon,
  PauseCircle,
  PlayCircle,
  Plus,
  RotateCcw,
  Trash2,
  TriangleAlert,
  UpdateIcon,
  X,
} from "@/icons";
import {
  forwardRef,
  memo,
  useCallback,
  useEffect, useRef,
  useId,
  useMemo,
  useState,
  type ComponentProps,
  type ComponentPropsWithoutRef,
  type Dispatch,
  type ReactNode,
  type SetStateAction,
} from "react";
import type { TFunction } from "i18next";
import { useTranslation } from "react-i18next";

import { CatalogSkeleton } from "@/components/settings/shared/CatalogSkeleton";
import { CatalogAnimatedBody, CatalogControls, CatalogFilter, CatalogToggle, CatalogToolbar } from "@/components/settings/shared/CatalogToolbar";
import { ProxySettingsControl } from "@/components/settings/shared/ProxySettingsControl";

import {
  RestartRequiredNotice,
  SettingsSectionTitle,
} from "@/components/settings/shared/SettingsControls";
import { AgentPluginDialog } from "@/components/settings/system/AgentPluginDialog";
import { PluginJobsPanel } from "@/components/settings/system/PluginJobsPanel";
import { CatalogLogoImage } from "./CatalogLogoImage";
import {
  McpManagementDialog,
  type McpManagementTab,
} from "@/components/settings/system/McpManagementDialog";
import {
  hasActionKey,
  hasActionPrefix,
  retryActiveAppsCatalog,
} from "@/components/settings/system/systemSettingsHelpers";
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
import { Button, buttonVariants } from "@/components/ui/button";
import { AnimatedPresencePanel, BlurMorph, MorphCopyIcon, RollingNumber } from "@/components/ui/motion-primitives";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Input } from "@/components/ui/input";
import { SegmentedControl } from "@/components/ui/segmented-control";
import { Textarea } from "@/components/ui/textarea";
import { LocalToastViewport, ToastProvider, useToast } from "@/components/ui/toast";
import { SettingsTextEditor } from "@/components/settings/shared/SettingsTextEditor";
import { useLogoFallback } from "@/hooks/useLogoFallback";
import { useCopyFeedback } from "@/hooks/useCopyFeedback";
import { isGenericRepositoryLogoUrl, logoFallbackUrls } from "@/lib/provider-brand";
import {
  getAgentPluginPackageName,
  hasLegacyEnableControl,
  isAgentPluginReady,
  isRuntimeServiceActive,
  runtimeServiceStatusMeta,
} from "@/lib/plugin-status";
import type {
  CliAppInfo,
  CliAppsPayload,
  McpOAuthFlowPayload,
  McpPresetAction,
  McpPresetInfo,
  McpPresetsPayload,
} from "@/lib/types";
import { cn } from "@/lib/utils";

type AppsCatalogFilter = {
  kind: "all" | "cli" | "plugins" | "mcp";
  status: "all" | "ready";
};
type AppsCatalogItem =
  | { id: string; kind: "cli"; app: CliAppInfo }
  | { id: string; kind: "mcp"; preset: McpPresetInfo };
type CustomMcpTransport = "stdio" | "streamableHttp" | "sse";
type CustomMcpAuth = "none" | "oauth" | "headers";
const EMPTY_MCP_FIELDS: Record<string, string> = {};
const INITIAL_CATALOG_LOGOS = 32;
export const CLI_APPS_REFRESH_RETRY_MS = 2_000;
export const CLI_APPS_REFRESH_MAX_RETRIES = 30;

export interface CustomMcpForm {
  name: string;
  transport: CustomMcpTransport;
  auth: CustomMcpAuth;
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

export function AppsCatalogPage(props: Omit<ComponentProps<typeof AppsCatalogSettings>, "filter" | "onFilterChange">) {
  const [selection, setSelection] = useState<AppsCatalogFilter | null>(() => props.setupName ? { kind: "mcp", status: "all" } : null);
  const hasReady = Boolean(
    props.cliApps?.apps.some((app) => app.installed) || props.mcpPresets?.presets.some(mcpPresetReady),
  );
  const waiting = (props.cliAppsLoading && !props.cliApps) || (props.mcpPresetsLoading && !props.mcpPresets);
  const filter: AppsCatalogFilter = selection ?? { kind: "all", status: hasReady || waiting ? "ready" : "all" };

  useEffect(() => {
    if (selection === null && (hasReady || (props.cliApps && props.mcpPresets))) {
      setSelection({ kind: "all", status: hasReady ? "ready" : "all" });
    }
  }, [selection, hasReady, props.cliApps, props.mcpPresets]);

  return <ToastProvider scopeKey="apps"><AppsCatalogSettings {...props} filter={filter} onFilterChange={setSelection} showSearch={false} /></ToastProvider>;
}

export function AppsCatalogSettings({
  setupName,
  onSetupOpened,
  onConfigureProxy,
  cliApps,
  mcpPresets,
  cliAppsLoading,
  mcpPresetsLoading,
  query,
  showSearch = true, searchPending = false, searchRef,
  filter,
  cliActionKey,
  mcpActionKey,
  mcpOAuthFlow,
  mcpOAuthPopupBlocked,
  mcpOAuthCallbackUrl,
  mcpOAuthCompleting,
  mcpOAuthCallbackError,
  cliMessage,
  cliError,
  cliFocusName,
  mcpMessage,
  mcpError,
  mcpFieldValues,
  customMcpForm,
  mcpConfigImport,
  showBrandLogos,
  requiresRestartPending,
  onQueryChange,
  onFilterChange,
  onCliAction,
  onMcpAction,
  onMcpOAuthConnect,
  onMcpOAuthCancel,
  onMcpOAuthOpen,
  onMcpOAuthCallbackUrlChange,
  onMcpOAuthComplete,
  onDismissStatus,
  onBackToChat,
  onMcpFieldChange,
  onCustomMcpFormChange,
  onMcpConfigImportChange,
  onSaveCustomMcp,
  onImportMcpConfig,
  onMcpToolsChange,
  onAuthorizePluginPages,
  onOpenPluginView,
  onRetryCatalog,
  onRestart,
  isRestarting,
}: {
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
  showBrandLogos: boolean;
  requiresRestartPending: boolean;
  onQueryChange: (value: string) => void;
  onFilterChange: (value: AppsCatalogFilter) => void;
  onCliAction: (action: "install" | "update" | "uninstall" | "test", name: string) => void;
  onMcpAction: (action: McpPresetAction, name: string, values?: Record<string, string>) => void;
  onMcpOAuthConnect: (name: string, reset?: boolean, values?: Record<string, string>) => void;
  onMcpOAuthCancel: () => void;
  onMcpOAuthOpen: () => void;
  onMcpOAuthCallbackUrlChange: (value: string) => void;
  onMcpOAuthComplete: () => void;
  onDismissStatus: () => void;
  onBackToChat: () => void;
  onMcpFieldChange: (presetName: string, fieldName: string, value: string) => void;
  onCustomMcpFormChange: Dispatch<SetStateAction<CustomMcpForm>>;
  onMcpConfigImportChange: (value: string) => void;
  onSaveCustomMcp: () => void;
  onImportMcpConfig: () => void;
  onMcpToolsChange: (name: string, enabledTools: string[]) => void | Promise<boolean | void>;
  onAuthorizePluginPages?: (
    pluginName: string,
    enabled: boolean,
    options: { fingerprint?: string; views?: string[]; displayName?: string },
  ) => void | Promise<boolean | void>;
  onOpenPluginView?: (pluginName: string, viewId: string) => void;
  onRetryCatalog?: () => void;
  onRestart?: () => void;
  isRestarting?: boolean;
}) {
  const { t } = useTranslation();
  const tx = (key: string, fallback: string) => t(key, { defaultValue: fallback });
  const [managedName, setManagedName] = useState<string | null>(null);
  const [dismissedFocusName, setDismissedFocusName] = useState<string | null>(null);
  const [pendingConfirmRemove, setPendingConfirmRemove] = useState<
    | { kind: "cli"; name: string; label: string }
    | { kind: "mcp"; name: string; label: string }
    | null
  >(null);
  const prevCliFocusRef = useRef<string | null>(cliFocusName);
  useEffect(() => {
    if (cliFocusName !== prevCliFocusRef.current) {
      prevCliFocusRef.current = cliFocusName;
      setDismissedFocusName(null);
    }
  }, [cliFocusName]);
  const kindOptions = [
    { value: "all", label: t("settings.apps.allTypes") },
    { value: "cli", label: tx("settings.apps.filterCli", "CLI Apps") },
    { value: "plugins", label: tx("settings.apps.filterPlugins", "Plugins") },
    { value: "mcp", label: tx("settings.apps.filterMcp", "MCP") },
  ] as const;
  const localSearch = useSettledSearch(showSearch ? query : "");
  const localSearchRef = useRef<HTMLInputElement>(null);
  const input = searchRef ?? localSearchRef;
  const normalizedQuery = (showSearch ? localSearch.query : query).trim().toLowerCase();
  const installedCliNames = new Set((cliApps?.apps ?? []).filter((app) => app.installed).map((app) => app.name));
  const managedPlugins = new Map(
    (mcpPresets?.presets ?? [])
      .filter((preset) => preset.source === "agent-plugin" && preset.managed_by_cli)
      .map((preset) => [preset.managed_by_cli!, preset]),
  );
  const catalogItems: AppsCatalogItem[] = [
    ...(cliApps?.apps ?? []).map((app) => ({ id: `cli:${app.name}`, kind: "cli" as const, app })),
    ...(mcpPresets?.presets ?? [])
      .filter((preset) => !preset.managed_by_cli || !installedCliNames.has(preset.managed_by_cli))
      .map((preset) => ({ id: `mcp:${preset.name}`, kind: "mcp" as const, preset })),
  ];
  const matches = catalogItems.filter((item) => {
    const matchesKind = filter.kind === "all" || (filter.kind === "cli"
      ? item.kind === "cli"
      : filter.kind === "plugins"
        ? item.kind === "mcp" && item.preset.source === "agent-plugin"
        : item.kind === "mcp" && item.preset.source !== "agent-plugin");
    return matchesKind && (!normalizedQuery || appsSearchText(item).includes(normalizedQuery));
  });
  const items = (filter.status === "ready" ? matches.filter(item => appsReady(item) || (item.kind === "mcp" && item.preset.name === managedName)) : matches).sort((left, right) => {
    const rank = Number(!appsReady(left)) - Number(!appsReady(right));
    return rank || appsTitle(left).localeCompare(appsTitle(right));
  });
  const hiddenByReadyFilter = matches.length > items.length;
  const permittedViews = useMemo(() => {
    if (filter.kind !== "all" && filter.kind !== "plugins") return [];
    const out: Array<{
      preset: McpPresetInfo;
      packageName: string;
      viewId: string;
      viewTitle: string;
    }> = [];
    for (const preset of mcpPresets?.presets ?? []) {
      if (preset.source !== "agent-plugin" || !preset.webui_views?.length) continue;
      const packageName = getAgentPluginPackageName(preset);
      for (const view of preset.webui_views) {
        if (!view.authorized) continue;
        const text = `${preset.display_name} ${packageName} ${view.title} ${view.id}`.toLowerCase();
        if (normalizedQuery && !text.includes(normalizedQuery)) continue;
        out.push({
          preset,
          packageName,
          viewId: view.id,
          viewTitle: view.title,
        });
      }
    }
    return out;
  }, [filter.kind, mcpPresets?.presets, normalizedQuery]);
  const focusedApp = cliFocusName && cliFocusName !== dismissedFocusName
    ? (cliApps?.apps ?? []).find((app) => app.name === cliFocusName && app.installed)
    : null;
  const loading = (mcpPresetsLoading && !mcpPresets)
    || (filter.kind !== "mcp" && cliAppsLoading && !cliApps);
  const catalogLoadFailed = !loading && (!mcpPresets || (filter.kind !== "mcp" && !cliApps));
  const retryCatalogLoad = useCallback(() => {
    if (onRetryCatalog) onRetryCatalog();
    else retryActiveAppsCatalog();
  }, [onRetryCatalog]);
  const emptyTitle = hiddenByReadyFilter
    ? tx("settings.apps.emptyReady", "No tools are ready yet")
    : normalizedQuery
      ? tx("settings.apps.empty", "No tools match your search")
      : filter.kind === "plugins"
        ? tx("settings.apps.emptyPlugins", "No Agent Plugins installed")
        : filter.kind === "mcp"
          ? tx("settings.apps.emptyIntegrations", "No MCP tools available")
          : tx("settings.apps.emptyApps", "No tools available");
  const statusMessage = cliMessage || mcpMessage;
  const showToast = useToast();
  const error = mcpError || cliError;
  useEffect(() => {
    if (!showToast || (!error && !statusMessage)) return;
    if (error) {
      showToast({
        tone: "error",
        message: error,
        dedupeKey: "settings:apps:error",
        ...(catalogLoadFailed
          ? { action: { label: t("common.retry"), run: retryCatalogLoad } }
          : {}),
      });
    }
    if (statusMessage) {
      showToast({
        tone: "success",
        message: statusMessage,
        dedupeKey: "settings:apps:status",
        secondaryAction: { label: t("common.dismiss") },
      });
    }
    onDismissStatus();
  }, [catalogLoadFailed, error, onDismissStatus, retryCatalogLoad, showToast, statusMessage, t]);
  const oauthStatusAnnouncement = mcpOAuthFlow
    ? mcpOAuthStatusText(
      mcpOAuthFlow.status,
      mcpOAuthPopupBlocked,
      tx,
      mcpOAuthFlow.completion_input,
    )
    : "";
  return (
    <div className="catalog-section">
      <SearchSummary query={normalizedQuery} pending={loading || searchPending || localSearch.pending} count={items.length} />
      <CatalogToolbar search={showSearch ? {
        ...localSearch.inputProps, inputRef: input,
        value: query,
        onChange: (event) => onQueryChange(event.target.value),
        onClear: () => { onQueryChange(""); input.current?.focus(); },
        placeholder: t("settings.apps.searchPlaceholder"),
      } : undefined}>
        <CatalogControls>
          <CatalogFilter label={t("settings.apps.typeFilter")} value={filter.kind} options={kindOptions}
            onChange={(kind) => onFilterChange({ ...filter, kind })} />
          <CatalogToggle label={t("settings.apps.readyOnly")} checked={filter.status === "ready"}
            onChange={(ready) => onFilterChange({ ...filter, status: ready ? "ready" : "all" })} />
        </CatalogControls>
      </CatalogToolbar>
      <LocalToastViewport surface="catalog" />
      <div role="status" aria-label={t("settings.oauth.authentication")} className="sr-only">{oauthStatusAnnouncement}</div>

      <CatalogAnimatedBody className="space-y-5">
        <AnimatedPresencePanel open={Boolean(focusedApp)}>
          {focusedApp ? (
            <CliAppReadyPanel
              app={focusedApp}
              showBrandLogos={showBrandLogos}
              onBackToChat={onBackToChat}
              onDismiss={() => setDismissedFocusName(focusedApp.name)}
            />
          ) : null}
        </AnimatedPresencePanel>

        <AnimatedPresencePanel open={requiresRestartPending}>
          <RestartRequiredNotice
            message={tx("settings.apps.restartRequired", "Restart nanobot to apply updated apps and MCP tools.")}
            onRestart={onRestart}
            isRestarting={isRestarting}
          />
        </AnimatedPresencePanel>

        <PluginJobsPanel
          visible={filter.kind === "all" || filter.kind === "plugins"}
          searchQuery={normalizedQuery}
        />

        {permittedViews.length > 0 && onOpenPluginView ? (
          <section
            data-testid="apps-permitted-pages"
            className="rounded-panel bg-settings-surface px-3 py-3 sm:px-4"
          >
            <div className="settings-section-heading border-b border-border/45 pb-2">
              <SettingsSectionTitle>
                {tx("settings.apps.pagesSection", "App pages")}
              </SettingsSectionTitle>
              <span className="text-[12px] tabular-nums text-muted-foreground">
                <RollingNumber value={permittedViews.length} />
              </span>
            </div>
            <div className="grid grid-cols-1 gap-x-10 gap-y-1 py-3 xl:grid-cols-2">
              {permittedViews.map((entry) => (
                <div
                  key={`${entry.packageName}:${entry.viewId}`}
                  className="flex min-w-0 items-center justify-between gap-3 rounded-control px-3 py-2.5 transition-colors settings-hover"
                >
                  <button
                    type="button"
                    onClick={() => onOpenPluginView(entry.packageName, entry.viewId)}
                    className="flex min-w-0 flex-1 items-center gap-3 rounded-control text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  >
                    <McpPresetLogo preset={entry.preset} showBrandLogos={showBrandLogos} />
                    <div className="min-w-0 flex-1">
                      <div className="truncate text-[14px] font-semibold leading-5 text-foreground">
                        {entry.viewTitle}
                      </div>
                      <div className="mt-0.5 truncate text-[12px] text-muted-foreground">
                        {entry.preset.display_name}
                      </div>
                    </div>
                  </button>
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    data-testid={`open-plugin-view:${entry.packageName}:${entry.viewId}`}
                    onClick={() => onOpenPluginView(entry.packageName, entry.viewId)}
                    className="h-8 shrink-0 rounded-full px-3.5 text-[12px] font-semibold"
                  >
                    {tx("settings.apps.openPage", "Open")}
                  </Button>
                </div>
              ))}
            </div>
          </section>
        ) : null}

        <section className="rounded-panel bg-settings-surface px-3 py-3 sm:px-4">
          <div className="settings-section-heading border-b border-border/45 pb-2">
            <SettingsSectionTitle>
              {filter.kind === "mcp"
                ? tx("settings.apps.mcpTools", "MCP tools")
                : filter.kind === "plugins"
                  ? tx("settings.apps.filterPlugins", "Plugins")
                  : tx("settings.apps.featured", "Tools")}
            </SettingsSectionTitle>
            <span className="text-[12px] tabular-nums text-muted-foreground">
              {loading || catalogLoadFailed ? "-" : <RollingNumber value={items.length} />}
            </span>
          </div>
          {items.length ? (
            <div className="grid grid-cols-1 gap-x-10 gap-y-1 py-3 xl:grid-cols-2">
              {items.map((item, index) =>
                item.kind === "cli" ? (
                  <CliAppsCatalogRow t={t} searchQuery={normalizedQuery}
                    key={item.id}
                    app={item.app}
                    deferLogo={index >= INITIAL_CATALOG_LOGOS}
                    plugin={item.app.installed ? managedPlugins.get(item.app.name) : undefined}
                    actionKey={cliActionKey}
                    pluginActionKey={mcpActionKey}
                    showBrandLogos={showBrandLogos}
                    onAction={onCliAction}
                    onRequestUninstall={(app) => setPendingConfirmRemove({
                      kind: "cli",
                      name: app.name,
                      label: app.display_name,
                    })}
                    onPluginAction={onMcpAction}
                    onAuthorizePluginPages={onAuthorizePluginPages}
                    onOpenPluginView={onOpenPluginView}
                  />
                ) : (
                  <McpAppsCatalogRow t={t} searchQuery={normalizedQuery}
                    key={item.id}
                    preset={item.preset}
                    deferLogo={index >= INITIAL_CATALOG_LOGOS}
                    managementOpen={managedName === item.preset.name}
                    onManage={setManagedName}
                    openConnection={setupName === item.preset.name}
                    onConnectionOpened={onSetupOpened}
                    onConfigureProxy={onConfigureProxy}
                    values={mcpFieldValues[item.preset.name] ?? EMPTY_MCP_FIELDS}
                    actionKey={mcpActionKey}
                    oauthFlow={mcpOAuthFlow?.name === item.preset.name ? mcpOAuthFlow : null}
                    oauthPopupBlocked={mcpOAuthPopupBlocked}
                    oauthCallbackUrl={mcpOAuthCallbackUrl}
                    oauthCompleting={mcpOAuthCompleting}
                    oauthCallbackError={mcpOAuthCallbackError}
                    showBrandLogos={showBrandLogos}
                    showTypeBadge={filter.kind === "all"}
                    onFieldChange={onMcpFieldChange}
                    onAction={onMcpAction}
                    onRequestRemove={(preset) => setPendingConfirmRemove({
                      kind: "mcp",
                      name: preset.name,
                      label: preset.display_name,
                    })}
                    onOAuthConnect={onMcpOAuthConnect}
                    onOAuthCancel={onMcpOAuthCancel}
                    onOAuthOpen={onMcpOAuthOpen}
                    onOAuthCallbackUrlChange={onMcpOAuthCallbackUrlChange}
                    onOAuthComplete={onMcpOAuthComplete}
                    onToolsChange={onMcpToolsChange}
                    onAuthorizePluginPages={onAuthorizePluginPages}
                    onOpenPluginView={onOpenPluginView}
                  />
                ),
              )}
            </div>
          ) : loading ? (
            <CatalogSkeleton label={tx("settings.apps.loading", "Loading apps…")} layout="apps"
              appActionLabel={filter.kind === "cli" ? undefined : tx("settings.mcp.manage", "Manage")} />
          ) : catalogLoadFailed ? (
            <div className="flex flex-col items-center gap-3 px-3 py-12 text-center text-sm text-muted-foreground">
              <p>{tx("settings.apps.loadFailed", "Could not load tools.")}</p>
              <Button
                type="button"
                size="sm"
                variant="outline"
                onClick={retryCatalogLoad}
                className="h-8 rounded-full px-3.5 text-[12.5px] font-medium"
              >
                <RotateCcw className="mr-1.5 h-3.5 w-3.5" aria-hidden />
                {t("common.retry")}
              </Button>
            </div>
          ) : mcpPresets && (filter.kind === "mcp" || cliApps) ? (
            <div className="px-3 py-12 text-center text-sm text-muted-foreground">
              <p>{emptyTitle}</p>
              {hiddenByReadyFilter ? (
                <ClearSearch label={t("common.clearFilter")} onClick={() => onFilterChange({ ...filter, status: "all" })} />
              ) : !normalizedQuery && (filter.kind === "mcp" || filter.kind === "plugins") ? (
                <p className="mx-auto mt-2 max-w-[28rem] text-[12px] leading-5">
                  {filter.kind === "mcp"
                    ? tx("settings.apps.emptyIntegrationsHint", "Add a custom MCP server below")
                    : tx("settings.apps.emptyPluginsHint", "Add a plugin to the workspace plugins directory to enable it here")}
                </p>
              ) : null}
            </div>
          ) : null}
        </section>

        <AnimatedPresencePanel open={filter.kind === "mcp"}>
          <McpCustomServerPanel
            onConfigureProxy={onConfigureProxy}
            form={customMcpForm}
            configImport={mcpConfigImport}
            actionKey={mcpActionKey}
            onFormChange={onCustomMcpFormChange}
            onConfigImportChange={onMcpConfigImportChange}
            onSave={onSaveCustomMcp}
            onImportConfig={onImportMcpConfig}
          />
        </AnimatedPresencePanel>
      </CatalogAnimatedBody>
      <AlertDialog
        open={pendingConfirmRemove !== null}
        onOpenChange={(open) => {
          if (!open) setPendingConfirmRemove(null);
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>
              {pendingConfirmRemove?.kind === "cli"
                ? t("settings.cliApps.uninstallConfirmTitle", {
                    name: pendingConfirmRemove.label,
                    defaultValue: "Uninstall {{name}}?",
                  })
                : t("settings.mcp.removeConfirmTitle", {
                    name: pendingConfirmRemove?.label ?? "",
                    defaultValue: "Remove {{name}}?",
                  })}
            </AlertDialogTitle>
            <AlertDialogDescription>
              {pendingConfirmRemove?.kind === "cli"
                ? t("settings.cliApps.uninstallConfirmDescription", {
                    name: pendingConfirmRemove.label,
                    defaultValue: "This will uninstall the {{name}} CLI app from nanobot.",
                  })
                : t("settings.mcp.removeConfirmDescription", {
                    name: pendingConfirmRemove?.label ?? "",
                    defaultValue: "This will disconnect {{name}} and remove its saved MCP configuration.",
                  })}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>{tx("settings.actions.cancel", "Cancel")}</AlertDialogCancel>
            <AlertDialogAction
              className={buttonVariants({ variant: "destructive" })}
              onClick={() => {
                const target = pendingConfirmRemove;
                setPendingConfirmRemove(null);
                if (!target) return;
                if (target.kind === "cli") onCliAction("uninstall", target.name);
                else onMcpAction("remove", target.name);
              }}
            >
              {pendingConfirmRemove?.kind === "cli"
                ? tx("settings.cliApps.uninstall", "Uninstall CLI")
                : tx("settings.mcp.remove", "Remove")}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}

function CliAppsCatalogRow({
  t,
  searchQuery,
  deferLogo,
  app,
  plugin,
  actionKey,
  pluginActionKey,
  showBrandLogos,
  onAction,
  onRequestUninstall,
  onPluginAction,
  onAuthorizePluginPages,
  onOpenPluginView,
}: {
  t: TFunction;
  searchQuery: string;
  app: CliAppInfo;
  plugin?: McpPresetInfo;
  deferLogo: boolean;
  actionKey: string | null;
  pluginActionKey: string | null;
  showBrandLogos: boolean;
  onAction: (action: "install" | "update" | "uninstall" | "test", name: string) => void;
  onRequestUninstall: (app: CliAppInfo) => void;
  onPluginAction: (action: "enable" | "disable", name: string) => void;
  onAuthorizePluginPages?: (
    pluginName: string,
    enabled: boolean,
    options: { fingerprint?: string; views?: string[]; displayName?: string },
  ) => void | Promise<boolean | void>;
  onOpenPluginView?: (pluginName: string, viewId: string) => void;
}) {
  const [pluginOpen, setPluginOpen] = useState(false);
  const tx = (key: string, fallback: string) => t(key, { defaultValue: fallback });
  const installBusy = hasActionKey(actionKey, `install:${app.name}`);
  const updateBusy = hasActionKey(actionKey, `update:${app.name}`);
  const uninstallBusy = hasActionKey(actionKey, `uninstall:${app.name}`);
  const testBusy = hasActionKey(actionKey, `test:${app.name}`);
  const busy = installBusy || updateBusy || uninstallBusy || testBusy;
  const description = app.description || app.requires || app.entry_point || app.name;

  return (
    <article className="apps-catalog-row flex min-w-0 items-center gap-3 px-3 py-3">
      <CliAppLogo app={app} showBrandLogos={showBrandLogos} defer={deferLogo} />
      <div className="min-w-0 flex-1">
        <div className="flex min-w-0 items-baseline gap-2">
          <h3 className="truncate text-[14px] font-semibold leading-5 text-foreground"><SearchMark text={app.display_name} query={searchQuery} /></h3>
          <AppsTypeBadge>{tx("settings.apps.cliLabel", "App")}</AppsTypeBadge>
        </div>
        <p className="mt-0.5 truncate text-[12.5px] leading-5 text-muted-foreground"><SearchMark text={description} query={searchQuery} /></p>
        {plugin?.enabled === false ? (
          <button type="button" onClick={() => setPluginOpen(true)} className="text-left text-[12px] font-medium text-destructive underline">
            {tx("settings.apps.pluginDisabled", "Agent Plugin disabled")}
          </button>
        ) : null}
      </div>
      <div className="flex shrink-0 items-center gap-1">
        {app.installed ? (
          <>
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <AppsActionButton
                  ariaLabel={tx("settings.cliApps.statusInstalled", "CLI installed")}
                  busy={testBusy || updateBusy}
                  disabled={busy}
                  tone="installed"
                >
                  <AppActionsIcon className="h-4 w-4" aria-hidden />
                </AppsActionButton>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end">
                {plugin ? (
                  <DropdownMenuItem disabled={busy} onClick={() => setPluginOpen(true)}>
                    <AppActionsIcon aria-hidden />
                    {tx("settings.apps.pluginDetails", "Agent Plugin")}
                  </DropdownMenuItem>
                ) : null}
                <DropdownMenuItem disabled={busy} onClick={() => onAction("test", app.name)}>
                  <PlayCircle aria-hidden />
                  {tx("settings.cliApps.test", "Test CLI")}
                </DropdownMenuItem>
                <DropdownMenuItem disabled={busy} onClick={() => onAction("update", app.name)}>
                  <UpdateIcon aria-hidden />
                  {tx("settings.cliApps.update", "Update CLI")}
                </DropdownMenuItem>
                <DropdownMenuItem
                  tone="destructive"
                  disabled={busy}
                  onClick={() => onRequestUninstall(app)}
                >
                  <Trash2 aria-hidden />
                  {tx("settings.cliApps.uninstall", "Uninstall CLI")}
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
            <AppsActionButton
              ariaLabel={tx("settings.cliApps.uninstall", "Uninstall CLI")}
              busy={uninstallBusy}
              disabled={busy && !uninstallBusy}
              tone="danger"
              onClick={() => onRequestUninstall(app)}
            >
              <Trash2 className="h-4 w-4" aria-hidden />
            </AppsActionButton>
          </>
        ) : app.install_supported ? (
          <AppsActionButton
            ariaLabel={tx("settings.cliApps.install", "Install CLI")}
            busy={installBusy}
            onClick={() => onAction("install", app.name)}
          >
            <Plus className="h-4 w-4" aria-hidden />
          </AppsActionButton>
        ) : (
          <AppsActionButton ariaLabel={tx("settings.cliApps.unavailable", "Unavailable")} disabled>
            <Plus className="h-4 w-4" aria-hidden />
          </AppsActionButton>
        )}
      </div>
      {plugin && pluginOpen ? (
        <AgentPluginDialog
          plugin={plugin}
          open={pluginOpen}
          actionKey={pluginActionKey}
          icon={<McpPresetLogo preset={plugin} showBrandLogos={showBrandLogos} compact />}
          onOpenChange={setPluginOpen}
          onAction={onPluginAction}
          onAuthorizePages={onAuthorizePluginPages}
          onOpenPage={onOpenPluginView}
        />
      ) : null}
    </article>
  );
}

const McpAppsCatalogRow = memo(function McpAppsCatalogRow({
  t,
  searchQuery,
  deferLogo,
  managementOpen,
  onManage,
  openConnection = false,
  onConnectionOpened,
  onConfigureProxy,
  preset,
  values,
  actionKey,
  oauthFlow,
  oauthPopupBlocked,
  oauthCallbackUrl,
  oauthCompleting,
  oauthCallbackError,
  showBrandLogos,
  showTypeBadge,
  onFieldChange,
  onAction,
  onRequestRemove,
  onOAuthConnect,
  onOAuthCancel,
  onOAuthOpen,
  onOAuthCallbackUrlChange,
  onOAuthComplete,
  onToolsChange,
  onAuthorizePluginPages,
  onOpenPluginView,
}: {
  t: TFunction;
  searchQuery: string;
  managementOpen: boolean;
  deferLogo: boolean;
  onManage: (name: string | null) => void;
  openConnection?: boolean;
  onConnectionOpened?: () => void;
  onConfigureProxy?: () => void;
  preset: McpPresetInfo;
  values: Record<string, string>;
  actionKey: string | null;
  oauthFlow: McpOAuthFlowPayload | null;
  oauthPopupBlocked: boolean;
  oauthCallbackUrl: string;
  oauthCompleting: boolean;
  oauthCallbackError: string | null;
  showBrandLogos: boolean;
  showTypeBadge: boolean;
  onFieldChange: (presetName: string, fieldName: string, value: string) => void;
  onAction: (action: McpPresetAction, name: string, values?: Record<string, string>) => void;
  onRequestRemove: (preset: McpPresetInfo) => void;
  onOAuthConnect: (name: string, reset?: boolean, values?: Record<string, string>) => void;
  onOAuthCancel: () => void;
  onOAuthOpen: () => void;
  onOAuthCallbackUrlChange: (value: string) => void;
  onOAuthComplete: () => void;
  onToolsChange: (name: string, enabledTools: string[]) => void | Promise<boolean | void>;
  onAuthorizePluginPages?: (
    pluginName: string,
    enabled: boolean,
    options: { fingerprint?: string; views?: string[]; displayName?: string },
  ) => void | Promise<boolean | void>;
  onOpenPluginView?: (pluginName: string, viewId: string) => void;
}) {
  const tx = (key: string, fallback: string) => t(key, { defaultValue: fallback });
  const setManagementOpen = (open: boolean) => onManage(open ? preset.name : null);
  const [managementTab, setManagementTab] = useState<McpManagementTab>("overview");
  const connectionStatusId = useId();
  useEffect(() => {
    if (!openConnection) return;
    setManagementTab("connection");
    onManage(preset.name);
    onConnectionOpened?.();
  }, [openConnection, onConnectionOpened, onManage, preset.name]);
  const enableBusy = hasActionKey(actionKey, `enable:${preset.name}`);
  const disableBusy = hasActionKey(actionKey, `disable:${preset.name}`);
  const removeBusy = hasActionKey(actionKey, `remove:${preset.name}`);
  const testBusy = hasActionKey(actionKey, `test:${preset.name}`);
  const reconnectBusy = hasActionKey(actionKey, `reconnect:${preset.name}`);
  const toolsBusy = hasActionKey(actionKey, `tools:${preset.name}`);
  const oauthBusy = hasActionKey(actionKey, `oauth:${preset.name}`);
  const anotherOAuthBusy = hasActionPrefix(actionKey, "oauth:") && !oauthBusy;
  const proxyBusy = hasActionKey(actionKey, `proxy:${preset.name}`);
  const agentPlugin = preset.source === "agent-plugin";
  const packageName = getAgentPluginPackageName(preset);
  const webuiBusy = hasActionKey(actionKey, `webui:${packageName}`);
  const busy = enableBusy || disableBusy || removeBusy || testBusy || reconnectBusy || toolsBusy || oauthBusy || proxyBusy
    || webuiBusy || hasActionKey(actionKey, `sign_out:${preset.name}`);
  const showLegacyEnable = !agentPlugin || hasLegacyEnableControl(preset);
  const runtimeOnlyOrPagesOnly = agentPlugin && !showLegacyEnable;
  const runtimeServiceRunning = isRuntimeServiceActive(preset.runtime_service);
  const firstAuthorizedView = preset.webui_views?.find((item) => item.authorized);
  const toggleable = preset.enabled !== undefined;
  const isOAuth = preset.auth === "oauth";
  const missingFields = preset.required_fields.filter((field) => field.required && !field.configured);
  const hasFields = preset.required_fields.length > 0;
  const needsSetupInput = missingFields.length > 0;
  const configuredInstalled = preset.installed && preset.configured;
  const readyInstalled = runtimeOnlyOrPagesOnly
    ? Boolean(preset.webui_authorized) || runtimeServiceRunning
    : (preset.enabled ?? configuredInstalled);
  const runtime = toggleable ? undefined : mcpConnectionStatus(preset);
  const runtimeConnecting = runtime === "connecting";
  const runtimeFailed = preset.installed && runtime === "failed";
  const connecting = Boolean(oauthFlow) || (runtimeConnecting && configuredInstalled);
  const runtimeServiceMeta = preset.runtime_service?.declared
    ? runtimeServiceStatusMeta(preset.runtime_service)
    : null;
  const statusLabel = runtimeOnlyOrPagesOnly
    ? preset.webui_authorized
      ? tx("settings.values.enabled", "Enabled")
      : runtimeServiceMeta
        ? tx(runtimeServiceMeta.labelKey, runtimeServiceMeta.fallback)
        : tx("settings.values.disabled", "Disabled")
    : toggleable
      ? preset.enabled ? tx("settings.values.enabled", "Enabled") : tx("settings.values.disabled", "Disabled")
      : runtime === "connected"
        ? tx("connection.open", "Connected")
        : mcpPresetStatusLabel(preset.status, tx);
  const failureLabel = t("settings.mcp.connectionFailed");
  const description = tx(
    `settings.mcp.presetDescriptions.${preset.name}`,
    preset.description || preset.note || preset.name,
  );
  const detail = description || preset.requires;
  const manualCallback =
    oauthFlow?.completion_input === "callback_url" && Boolean(oauthFlow.authorization_url);
  const callbackInputId = `mcp-oauth-callback-${preset.name}`;
  const callbackHelpId = `${callbackInputId}-help`;
  const callbackErrorId = `${callbackInputId}-error`;

  const enableOrOpenSetup = () => {
    if (preset.transport !== "stdio" || needsSetupInput || (preset.installed && !preset.configured && hasFields)) {
      setManagementTab("connection");
      setManagementOpen(true);
      return;
    }
    if (isOAuth) {
      onOAuthConnect(preset.name);
      return;
    }
    onAction("enable", preset.name, values);
  };
  const openManagement = (tab: McpManagementTab = "overview") => {
    setManagementTab(tab);
    setManagementOpen(true);
  };

  return (
    <article className="min-w-0 rounded-control transition-colors settings-hover">
      <div className="group flex min-w-0 flex-wrap items-center gap-x-3 gap-y-2 px-3 py-3">
        <button
          type="button"
          aria-label={preset.display_name}
          aria-describedby={connecting ? connectionStatusId : undefined}
          onClick={() => openManagement()}
          className="flex min-w-0 flex-[1_1_6rem] items-center gap-3 rounded-control text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        >
        <McpPresetLogo preset={preset} showBrandLogos={showBrandLogos} defer={deferLogo} />
        <div className="min-w-0 flex-1">
          <div
            className={cn(
              "flex min-w-0",
              agentPlugin && showTypeBadge
                ? "flex-col items-start gap-0.5 sm:flex-row sm:items-baseline sm:gap-2"
                : "items-baseline gap-2",
            )}
          >
            <h3 className={cn("truncate text-[14px] font-semibold leading-5 text-foreground", agentPlugin && showTypeBadge && "max-w-full")}><SearchMark text={preset.display_name} query={searchQuery} /></h3>
            {showTypeBadge ? (
              <AppsTypeBadge>
                {agentPlugin
                  ? tx("settings.apps.filterPlugins", "Plugins")
                  : tx("settings.apps.mcpLabel", "MCP")}
              </AppsTypeBadge>
            ) : null}
          </div>
          <p
            id={connectionStatusId}
            className={cn(
              "mt-0.5 flex min-w-0 items-center gap-1.5 text-[12.5px] leading-5 text-muted-foreground",
              !connecting && runtimeFailed && "font-medium text-destructive",
            )}
          >
            {connecting ? (
              <LoadingRing className="h-3.5 w-3.5 shrink-0" />
            ) : runtimeFailed ? (
              <TriangleAlert className="h-3.5 w-3.5 shrink-0" aria-hidden />
            ) : null}
            <span className="truncate">
              {connecting ? t("settings.mcp.connectingLabel") : runtimeFailed ? failureLabel : <SearchMark text={detail} query={searchQuery} />}
            </span>
          </p>
        </div>
        </button>
        <div className="ml-auto flex shrink-0 items-center gap-1">
          {oauthFlow ? (
            <AppsActionButton
              ariaLabel={tx("settings.actions.cancel", "Cancel")}
              visibleLabel={tx("settings.actions.cancel", "Cancel")}
              tone="danger"
              onClick={onOAuthCancel}
            />
          ) : runtimeConnecting && configuredInstalled && preset.proxy_apply_status !== "applying" ? (
            <AppsActionButton
              ariaLabel={tx("settings.mcp.remove", "Remove")}
              busy={removeBusy}
              disabled={busy && !removeBusy}
              tone="danger"
              onClick={() => onRequestRemove(preset)}
            >
              <Trash2 className="h-4 w-4" aria-hidden />
            </AppsActionButton>
          ) : runtimeFailed ? (
            <AppsActionButton
              ariaLabel={t("settings.mcp.manageTitle", {
                name: preset.display_name,
                defaultValue: "Manage {{name}}",
              })}
              visibleLabel={tx("settings.mcp.fixConnection", "Fix connection")}
              disabled={anotherOAuthBusy}
              onClick={() => openManagement("connection")}
            >
              <AppActionsIcon className="h-4 w-4" aria-hidden />
            </AppsActionButton>
          ) : runtimeOnlyOrPagesOnly ? (
            preset.webui_authorized && firstAuthorizedView && onOpenPluginView ? (
              <AppsActionButton
                ariaLabel={`${tx("settings.apps.openPage", "Open")}: ${firstAuthorizedView.title}`}
                visibleLabel={tx("settings.apps.openPage", "Open")}
                busy={webuiBusy}
                disabled={busy}
                tone="installed"
                onClick={() => onOpenPluginView(packageName, firstAuthorizedView.id)}
              />
            ) : runtimeServiceRunning ? (
              <AppsActionButton
                ariaLabel={`${preset.display_name}: ${tx("settings.apps.runtimeStatusRunning", "Running")}`}
                visibleLabel={tx("settings.apps.runtimeStatusRunning", "Running")}
                busy={webuiBusy}
                disabled={busy}
                tone="installed"
                onClick={() => openManagement()}
              />
            ) : (
              <AppsActionButton
                ariaLabel={t("settings.mcp.manageTitle", {
                  name: preset.display_name,
                  defaultValue: "Manage {{name}}",
                })}
                visibleLabel={tx("settings.mcp.manage", "Manage")}
                busy={webuiBusy}
                disabled={busy}
                onClick={() => openManagement()}
              />
            )
          ) : readyInstalled ? (
            toggleable ? (
              <DropdownMenu>
                <DropdownMenuTrigger asChild>
                  <AppsActionButton
                    ariaLabel={`${preset.display_name}: ${statusLabel}`}
                    visibleLabel={statusLabel}
                    busy={disableBusy}
                    disabled={busy}
                    tone="installed"
                  >
                    <AppActionsIcon className="h-4 w-4" aria-hidden />
                  </AppsActionButton>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="end">
                  <DropdownMenuItem
                    disabled={busy}
                    onClick={() => openManagement()}
                  >
                    <AppActionsIcon aria-hidden />
                    {tx("settings.mcp.manage", "Manage")}
                  </DropdownMenuItem>
                  <DropdownMenuItem
                    disabled={busy}
                    onClick={() => onAction("disable", preset.name)}
                  >
                    <PauseCircle aria-hidden />
                    {tx("settings.nanobotFeatures.disable", "Disable")}
                  </DropdownMenuItem>
                </DropdownMenuContent>
              </DropdownMenu>
            ) : (
              <AppsActionButton
                ariaLabel={t("settings.mcp.manageTitle", {
                  name: preset.display_name,
                  defaultValue: "Manage {{name}}",
                })}
                visibleLabel={tx("settings.mcp.manage", "Manage")}
                busy={testBusy || toolsBusy || removeBusy || reconnectBusy || proxyBusy}
                disabled={busy}
                tone={runtime === "connected" ? "installed" : "default"}
                onClick={() => openManagement("overview")}
              >
                <AppActionsIcon className="h-4 w-4" aria-hidden />
              </AppsActionButton>
            )
          ) : preset.enabled === false ? (
            <AppsActionButton
              ariaLabel={tx("settings.nanobotFeatures.enable", "Enable")}
              visibleLabel={tx("settings.nanobotFeatures.enable", "Enable")}
              busy={enableBusy}
              onClick={() => onAction("enable", preset.name, values)}
            />
          ) : isOAuth && preset.install_supported ? (
            <AppsActionButton
              ariaLabel={t("settings.mcp.connectTitle", {
                name: preset.display_name,
                defaultValue: "Connect {{name}}",
              })}
              visibleLabel={tx("settings.mcp.setup", "Connect")}
              busy={oauthBusy}
              disabled={anotherOAuthBusy}
              onClick={enableOrOpenSetup}
            />
          ) : preset.installed && !preset.configured ? (
            <AppsActionButton
              ariaLabel={hasFields ? tx("settings.mcp.configure", "Configure") : tx("settings.mcp.enable", "Enable")}
              visibleLabel={hasFields ? tx("settings.mcp.configure", "Connect") : tx("settings.mcp.enable", "Enable")}
              busy={enableBusy}
              onClick={() => {
                if (hasFields || preset.transport !== "stdio") openManagement("connection");
                else onAction("enable", preset.name, values);
              }}
            />
          ) : preset.install_supported ? (
            <AppsActionButton
              ariaLabel={t("settings.mcp.connectTitle", {
                name: preset.display_name,
                defaultValue: "Connect {{name}}",
              })}
              visibleLabel={tx("settings.mcp.setup", "Connect")}
              busy={enableBusy}
              onClick={enableOrOpenSetup}
            />
          ) : (
            <AppsActionButton
              ariaLabel={tx("settings.mcp.comingSoon", "Coming soon")}
              visibleLabel={tx("settings.mcp.comingSoon", "Coming soon")}
              disabled
            />
          )}
        </div>
      </div>

      <AnimatedPresencePanel open={Boolean(manualCallback || (oauthFlow && oauthPopupBlocked && oauthFlow.authorization_url))}>
        {manualCallback ? (
          <form
            className="mx-3 mb-3 min-w-0 space-y-3 rounded-control bg-background/55 p-3"
            onSubmit={(event) => {
              event.preventDefault();
              onOAuthComplete();
            }}
          >
            <div className="flex min-w-0 items-start gap-2.5 text-[12.5px] text-muted-foreground">
              <Clipboard className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden />
              <div className="min-w-0 space-y-1">
                <p className="font-medium text-foreground">
                  {t("settings.oauth.pasteCallbackToContinue")}
                </p>
                <p id={callbackHelpId} className="leading-5">
                  {tx(
                    "settings.mcp.manualCallbackHelp",
                    "After approving access, the localhost page will not load. Copy its full URL from the address bar and paste it here.",
                  )}
                </p>
              </div>
            </div>
            <div className="min-w-0 space-y-2">
              <label
                htmlFor={callbackInputId}
                className="block text-xs font-medium text-foreground"
              >
                {t("settings.oauth.callbackUrl")}
              </label>
              <Textarea
                id={callbackInputId}
                value={oauthCallbackUrl}
                onChange={(event) => onOAuthCallbackUrlChange(event.target.value)}
                placeholder={t("settings.oauth.callbackUrlPlaceholder")}
                autoComplete="off"
                spellCheck={false}
                required
                aria-invalid={Boolean(oauthCallbackError)}
                aria-describedby={
                  oauthCallbackError
                    ? `${callbackHelpId} ${callbackErrorId}`
                    : callbackHelpId
                }
                className="min-h-[88px] w-full resize-y break-all font-mono text-[12px] leading-5"
              />
              <AnimatedPresencePanel open={Boolean(oauthCallbackError)}>
                {oauthCallbackError ? (
                  <p
                    id={callbackErrorId}
                    role="alert"
                    className="text-[12px] leading-5 text-destructive"
                  >
                    {oauthCallbackError}
                  </p>
                ) : null}
              </AnimatedPresencePanel>
            </div>
            <div className="flex flex-col gap-2 sm:flex-row sm:justify-end">
              <Button
                type="button"
                size="sm"
                variant="outline"
                onClick={onOAuthOpen}
                className="h-9 w-full rounded-full ps-4 pe-3 text-[12px] font-semibold sm:w-auto"
              >
                {tx("settings.mcp.continueSignIn", "Continue sign-in")}
                <ExternalLink className="ml-1.5 h-3.5 w-3.5" aria-hidden />
              </Button>
              <Button
                type="submit"
                size="sm"
                disabled={oauthCompleting}
                className="h-9 w-full rounded-full px-4 text-[12px] font-semibold sm:w-auto"
              >
                {oauthCompleting ? (
                  <LoadingRing className="mr-1.5 h-3.5 w-3.5" />
                ) : null}
                {t("settings.oauth.finishSignIn")}
              </Button>
            </div>
          </form>
        ) : oauthFlow && oauthPopupBlocked && oauthFlow.authorization_url ? (
          <div className="mx-3 mb-3 flex flex-col gap-2.5 rounded-control bg-background/55 p-3">
            <div className="flex min-w-0 items-center gap-2.5 text-[12.5px] text-muted-foreground">
              <span>
                {mcpOAuthStatusText(
                  oauthFlow.status,
                  oauthPopupBlocked,
                  tx,
                  oauthFlow.completion_input,
                )}
              </span>
            </div>
            <div className="flex shrink-0 items-center justify-end gap-2">
              <Button
                type="button"
                size="sm"
                variant="outline"
                onClick={onOAuthOpen}
                className="h-8 rounded-full ps-3.5 pe-3 text-[12px] font-semibold"
              >
                {tx("settings.mcp.continueSignIn", "Continue sign-in")}
                <ExternalLink className="ml-1.5 h-3.5 w-3.5" aria-hidden />
              </Button>
            </div>
          </div>
        ) : null}
      </AnimatedPresencePanel>

      {managementOpen && agentPlugin ? (
        <AgentPluginDialog
          plugin={preset}
          open={managementOpen}
          actionKey={actionKey}
          icon={<McpPresetLogo preset={preset} showBrandLogos={showBrandLogos} compact />}
          onOpenChange={setManagementOpen}
          onAction={onAction}
          onAuthorizePages={onAuthorizePluginPages}
          onOpenPage={onOpenPluginView}
        />
      ) : managementOpen ? (
        <McpManagementDialog
          onConfigureProxy={onConfigureProxy}
          preset={preset}
          values={values}
          actionKey={actionKey}
          statusLabel={runtimeConnecting ? t("settings.mcp.connectingLabel") : runtimeFailed ? failureLabel : statusLabel}
          statusTone={runtimeConnecting ? "neutral" : runtimeFailed ? "warning" : configuredInstalled ? "success" : "neutral"}
          tab={managementTab}
          icon={<McpPresetLogo preset={preset} showBrandLogos={showBrandLogos} compact />}
          onTabChange={setManagementTab}
          onOpenChange={setManagementOpen}
          onFieldChange={onFieldChange}
          onAction={onAction}
          onOAuthConnect={onOAuthConnect}
          onToolsChange={onToolsChange}
        />
      ) : null}
    </article>
  );
});

function AppsTypeBadge({ children }: { children: ReactNode }) {
  return (
    <span className="shrink-0 rounded-full bg-muted px-2 py-0.5 text-ui-label font-medium leading-none text-muted-foreground">
      {children}
    </span>
  );
}

type AppsActionButtonProps = Omit<
  ComponentPropsWithoutRef<typeof Button>,
  "aria-label" | "children" | "disabled" | "size" | "variant"
> & {
  ariaLabel: string;
  visibleLabel?: string;
  busy?: boolean;
  disabled?: boolean;
  tone?: "default" | "installed" | "danger";
  children?: ReactNode;
};

const AppsActionButton = forwardRef<HTMLButtonElement, AppsActionButtonProps>(
  function AppsActionButton({
    ariaLabel,
    visibleLabel,
    busy,
    disabled,
    tone = "default",
    children,
    className,
    ...buttonProps
  }, ref) {
    return (
      <Button
        {...buttonProps}
        ref={ref}
        type="button"
        size={visibleLabel ? "sm" : "icon"}
        variant={visibleLabel ? "ghost" : "icon"}
        aria-label={ariaLabel}
        title={visibleLabel ? undefined : ariaLabel}
        disabled={disabled || busy}
        className={cn(
          "rounded-full text-muted-foreground transition-colors",
          visibleLabel
            ? "h-8 w-auto gap-1.5 ps-3 pe-3.5 text-[12px] font-semibold"
            : "h-9 w-9",
          tone === "installed" && "bg-transparent hover:text-foreground",
          tone === "danger" && "bg-transparent hover:text-destructive",
          tone === "default" && "bg-muted/70 hover:text-foreground",
          className,
        )}
      >
        {busy ? <LoadingRing className="h-4 w-4" /> : children}
        {visibleLabel ? <span>{visibleLabel}</span> : null}
      </Button>
    );
  },
);

function appsTitle(item: AppsCatalogItem): string {
  return item.kind === "cli" ? item.app.display_name : item.preset.display_name;
}

function mcpConnectionStatus(preset: McpPresetInfo) {
  if (preset.proxy_apply_status === "applying") return "connecting";
  if (preset.proxy_apply_status === "failed") return "failed";
  return preset.runtime_status;
}

function mcpPresetReady(preset: McpPresetInfo): boolean {
  if (preset.source === "agent-plugin") return isAgentPluginReady(preset);
  if (preset.webui_authorized) return true;
  if (preset.enabled !== undefined) return preset.enabled;
  return preset.installed && preset.configured && mcpConnectionStatus(preset) === "connected";
}

function appsReady(item: AppsCatalogItem): boolean {
  return item.kind === "cli" ? item.app.installed : mcpPresetReady(item.preset);
}

function appsSearchText(item: AppsCatalogItem): string {
  if (item.kind === "cli") {
    const app = item.app;
    return [
      app.display_name,
      app.name,
      app.category,
      app.description,
      app.requires,
      app.entry_point,
      app.source,
    ]
      .join(" ")
      .toLowerCase();
  }
  const preset = item.preset;
  return [
    preset.display_name,
    preset.name,
    preset.category,
    preset.description,
    preset.requires,
    ...(preset.permissions ?? []),
    ...(preset.plugin_skills ?? []).flatMap((skill) => [skill.name, skill.description]),
    ...(preset.plugin_servers ?? []),
    ...(preset.webui_views ?? []).flatMap((view) => [view.id, view.title]),
    preset.runtime_service?.declared ? `runtime background service ${preset.runtime_service.status}` : "",
    preset.note,
    preset.transport,
    preset.source ?? "",
  ]
    .join(" ")
      .toLowerCase();
}

function hasImportServers(source: string): boolean {
  try {
    const config = JSON.parse(source);
    const servers = config?.mcpServers ?? config;
    return Boolean(servers && typeof servers === "object" && !Array.isArray(servers) && Object.keys(servers).length);
  } catch { return false; }
}

function McpCustomServerPanel({
  onConfigureProxy,
  form,
  configImport,
  actionKey,
  onFormChange,
  onConfigImportChange,
  onSave,
  onImportConfig,
}: {
  onConfigureProxy?: () => void;
  form: CustomMcpForm;
  configImport: string;
  actionKey: string | null;
  onFormChange: Dispatch<SetStateAction<CustomMcpForm>>;
  onConfigImportChange: (value: string) => void;
  onSave: () => void;
  onImportConfig: () => void;
}) {
  const { t } = useTranslation();
  const tx = (key: string, fallback: string) => t(key, { defaultValue: fallback });
  const oauthHelpId = useId();
  const headersInputId = useId();
  const headersHelpId = useId();
  const [activeMode, setActiveMode] = useState<"custom" | "import" | null>(null);
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const customBusy = hasActionPrefix(actionKey, "custom:");
  const importBusy = hasActionKey(actionKey, "import");
  const remote = form.transport !== "stdio";
  const canSave = Boolean(form.name.trim()) && (remote ? Boolean(form.url.trim()) : Boolean(form.command.trim()));
  const update = <K extends keyof CustomMcpForm>(key: K, value: CustomMcpForm[K]) => {
    onFormChange((prev) => ({ ...prev, [key]: value }));
  };
  const transports: Array<{ value: CustomMcpTransport; label: string }> = [
    { value: "stdio", label: "stdio" },
    { value: "streamableHttp", label: "HTTP" },
    { value: "sse", label: "SSE" },
  ];
  const authenticationOptions: Array<{ value: CustomMcpAuth; label: string }> = [
    { value: "none", label: tx("settings.mcp.authNone", "None") },
    { value: "oauth", label: "OAuth" },
    { value: "headers", label: tx("settings.mcp.authHeaders", "Headers") },
  ];

  return (
    <section className="overflow-hidden rounded-floating bg-settings-surface">
      <div className="flex flex-col gap-3 px-3 py-3 sm:flex-row sm:items-center sm:justify-between">
        <div className="flex min-w-0 items-center gap-3">
          <span className="grid h-9 w-9 shrink-0 place-items-center rounded-control bg-muted text-muted-foreground">
            <McpIcon className="h-4 w-4" aria-hidden />
          </span>
          <div className="min-w-0">
            <h3 className="text-[13px] font-semibold leading-5 text-foreground">
              {tx("settings.mcp.moreOptions", "Add MCP server")}
            </h3>
            <p className="truncate text-[12px] text-muted-foreground">
              {tx(
                "settings.mcp.moreOptionsSubtitle",
                "Connect a custom MCP server or import an existing configuration.",
              )}
            </p>
          </div>
        </div>
        <div className="grid grid-cols-2 gap-2 sm:flex sm:shrink-0">
          <Button
            type="button"
            size="sm"
            variant={activeMode === "custom" ? "default" : "outline"}
            onClick={() => setActiveMode((mode) => (mode === "custom" ? null : "custom"))}
            className="h-8 rounded-full ps-3 pe-3.5 text-[12px] font-semibold"
          >
            <McpIcon className="mr-1.5 h-3.5 w-3.5" aria-hidden />
            {tx("settings.mcp.customAction", "Custom")}
          </Button>
          <Button
            type="button"
            size="sm"
            variant={activeMode === "import" ? "default" : "outline"}
            onClick={() => setActiveMode((mode) => (mode === "import" ? null : "import"))}
            className="h-8 rounded-full ps-3 pe-3.5 text-[12px] font-semibold"
          >
            <ImportIcon className="mr-1.5 h-3.5 w-3.5" aria-hidden />
            {tx("settings.mcp.importAction", "Import")}
          </Button>
        </div>
      </div>

      <AnimatedPresencePanel open={activeMode === "custom"}>
        <div className="border-t border-border/35 bg-muted/18 px-3 py-3">
          <div className="flex flex-col gap-3 xl:flex-row xl:items-end">
            <label className="min-w-0 flex-1">
              <span className="mb-1.5 block text-[11.5px] font-medium text-muted-foreground">
                {tx("settings.mcp.serverName", "Server name")}
              </span>
              <Input
                value={form.name}
                onChange={(event) => update("name", event.target.value)}
                placeholder="docs"
                className="h-9 rounded-full bg-background/80 text-[12.5px]"
              />
            </label>
            <div className="min-w-[228px]">
              <span className="mb-1.5 block text-[11.5px] font-medium text-muted-foreground">
                {tx("settings.mcp.transport", "Transport")}
              </span>
              <SegmentedControl
                value={form.transport}
                options={transports}
                onChange={(value) => update("transport", value as CustomMcpTransport)}
              />
            </div>
            <BlurMorph contentKey={remote ? "remote" : "stdio"} variant="block" className="min-w-0 flex-[1.4]">
              {remote ? (
                <label className="block min-w-0">
                  <span className="mb-1.5 block text-[11.5px] font-medium text-muted-foreground">
                    {tx("settings.mcp.serverUrl", "URL")}
                  </span>
                  <Input
                    value={form.url}
                    onChange={(event) => update("url", event.target.value)}
                    placeholder={form.transport === "sse" ? "https://example.com/sse" : "https://example.com/mcp"}
                    className="h-9 rounded-full bg-background/80 text-[12.5px]"
                  />
                </label>
              ) : (
                <label className="block min-w-0">
                  <span className="mb-1.5 block text-[11.5px] font-medium text-muted-foreground">
                    {tx("settings.mcp.command", "Command")}
                  </span>
                  <Input
                    value={form.command}
                    onChange={(event) => update("command", event.target.value)}
                    placeholder="npx"
                    className="h-9 rounded-full bg-background/80 text-[12.5px]"
                  />
                </label>
              )}
            </BlurMorph>
          </div>

          <AnimatedPresencePanel open={remote}>
            <div className="mt-3 grid min-w-0 gap-3 sm:grid-cols-[minmax(0,auto)_minmax(0,1fr)] sm:items-end">
              <fieldset
                className="min-w-0"
                aria-describedby={form.auth === "oauth" ? oauthHelpId : undefined}
              >
                <legend className="mb-1.5 block text-[11.5px] font-medium text-muted-foreground">
                  {tx("settings.mcp.authentication", "Authentication")}
                </legend>
                <SegmentedControl
                  value={form.auth}
                  options={authenticationOptions}
                  onChange={(value) => update("auth", value as CustomMcpAuth)}
                  className="w-full sm:w-auto"
                  itemClassName="min-w-0 flex-1 sm:flex-none"
                />
              </fieldset>
              <AnimatedPresencePanel open={form.auth === "oauth"}>
                <p
                  id={oauthHelpId}
                  className="pb-1 text-[12px] leading-5 text-muted-foreground"
                >
                  {tx(
                    "settings.mcp.oauthAfterSave",
                    "Save the server, then select Connect to sign in.",
                  )}
                </p>
              </AnimatedPresencePanel>
            </div>
            <ProxySettingsControl
              className="mt-3 rounded-control bg-background/55 px-3 py-3"
              checked={form.useProxy}
              disabled={customBusy}
              onChange={(useProxy) => update("useProxy", useProxy)}
              onConfigure={onConfigureProxy}
            />
          </AnimatedPresencePanel>

          <AnimatedPresencePanel open={remote && form.auth === "headers"}>
            <div className="mt-3 min-w-0">
              <label
                htmlFor={headersInputId}
                className="mb-1 block text-[11.5px] font-medium text-muted-foreground"
              >
                {tx("settings.mcp.headers", "Headers (JSON)")}
              </label>
              <SettingsTextEditor id={headersInputId} title={tx("settings.mcp.headers", "Headers (JSON)")}
                  value={form.headers} onSave={(value) => update("headers", value)}
                  placeholder={'{"Authorization":"Bearer ..."}'}
                />
              <p
                id={headersHelpId}
                className="mt-1 text-[11.5px] leading-5 text-muted-foreground"
              >
                {tx(
                  "settings.mcp.headersHelp",
                  "Add the request headers used by this server.",
                )}
              </p>
            </div>
          </AnimatedPresencePanel>

          <Button
            type="button"
            size="sm"
            variant="ghost"
            onClick={() => setAdvancedOpen((open) => !open)}
            className="mt-2 h-8 rounded-full px-3 text-[12px] font-medium text-muted-foreground hover:text-foreground"
          >
            <ChevronDown
              className={cn("mr-1.5 h-3.5 w-3.5 motion-safe:transition-transform", advancedOpen ? "rotate-180" : "")}
              aria-hidden
            />
            {advancedOpen
              ? tx("settings.mcp.hideAdvanced", "Hide advanced options")
              : tx("settings.mcp.advancedOptions", "Advanced options")}
          </Button>

          <AnimatedPresencePanel open={advancedOpen}>
            <div
              className={cn(
                "mt-2 grid gap-2",
                remote
                  ? "xl:grid-cols-[minmax(0,1fr)_180px]"
                  : "xl:grid-cols-[minmax(0,1.2fr)_minmax(0,1fr)_180px]",
              )}
            >
              {!remote ? (
                <label className="min-w-0">
                  <span className="mb-1 block text-[11.5px] font-medium text-muted-foreground">
                    {tx("settings.mcp.args", "Arguments (JSON)")}
                  </span>
                  <SettingsTextEditor title={tx("settings.mcp.args", "Arguments (JSON)")}
                  value={form.args} onSave={(value) => update("args", value)}
                  placeholder={'["-y", "docs-mcp"]'}
                />
                </label>
              ) : null}
              <label className="min-w-0">
                <span className="mb-1 block text-[11.5px] font-medium text-muted-foreground">
                  {tx("settings.mcp.env", "Environment variables (JSON)")}
                </span>
                <SettingsTextEditor title={tx("settings.mcp.env", "Environment variables (JSON)")}
                  value={form.env} onSave={(value) => update("env", value)}
                  placeholder={'{"API_KEY":"..."}'}
                />
              </label>
              <label className="min-w-0">
                <span className="mb-1 block text-[11.5px] font-medium text-muted-foreground">
                  {tx("settings.mcp.timeout", "Tool timeout (seconds)")}
                </span>
                <Input
                  value={form.toolTimeout}
                  onChange={(event) => update("toolTimeout", event.target.value)}
                  inputMode="numeric"
                  className="h-9 rounded-full bg-background/80 text-[12.5px]"
                />
              </label>
            </div>
          </AnimatedPresencePanel>

          <div className="mt-3 flex flex-wrap items-center justify-end gap-2">
            <SettingsSaveButton
              type="button"
              size="sm"
              onSave={onSave} disabled={customBusy}
              reason={!canSave && (!form.name.trim() ? t("common.nameRequired", "Enter a name.") : remote
                ? tx("settings.mcp.enterUrl", "Enter the server URL.") : tx("settings.mcp.enterCommand", "Enter the server command."))}
              className="h-9 w-full rounded-full px-4 text-[12.5px] font-semibold sm:w-auto"
            >
              {customBusy ? <LoadingRing className="mr-1.5 h-3.5 w-3.5" /> : <Check className="mr-1.5 h-3.5 w-3.5" aria-hidden />}
              {tx("settings.mcp.saveCustom", "Save MCP server")}
            </SettingsSaveButton>
          </div>
        </div>
      </AnimatedPresencePanel>

      <AnimatedPresencePanel open={activeMode === "import"}>
        <div className="border-t border-border/35 bg-muted/18 px-3 py-3">
          <div className="flex flex-col gap-2 xl:flex-row xl:items-end">
            <label className="min-w-0 flex-1">
              <span className="mb-1.5 block text-[11.5px] font-medium text-muted-foreground">
                {tx("settings.mcp.configImport", "Import mcp.json")}
              </span>
              <SettingsTextEditor title={tx("settings.mcp.configImport", "Import mcp.json")}
                value={configImport} onSave={onConfigImportChange}
                placeholder={'{"mcpServers":{"docs":{"command":"npx","args":["-y","docs-mcp"]}}}'}
              />
            </label>
            <SettingsSaveButton
              type="button"
              size="sm"
              onSave={onImportConfig} disabled={importBusy}
              reason={!hasImportServers(configImport) && tx("settings.mcp.enterImportConfig", "Enter a JSON configuration with at least one MCP server.")}
              className="h-9 shrink-0 rounded-full px-4 text-[12.5px] font-semibold"
            >
              {importBusy ? <LoadingRing className="mr-1.5 h-3.5 w-3.5" /> : <ImportIcon className="mr-1.5 h-3.5 w-3.5" aria-hidden />}
              {tx("settings.mcp.importConfig", "Import")}
            </SettingsSaveButton>
          </div>
        </div>
      </AnimatedPresencePanel>
    </section>
  );
}

function mcpOAuthStatusText(
  status: McpOAuthFlowPayload["status"],
  popupBlocked: boolean,
  tx: (key: string, fallback: string) => string,
  completionInput?: McpOAuthFlowPayload["completion_input"],
): string {
  switch (status) {
    case "starting":
      return tx("settings.mcp.preparingSignIn", "Preparing secure sign-in...");
    case "authorization_required":
      if (completionInput === "callback_url") {
        return tx(
          "settings.mcp.manualCallbackRequired",
          "Finish signing in, then paste the callback URL into nanobot.",
        );
      }
      return popupBlocked
        ? tx("settings.mcp.openSignInToContinue", "Open the sign-in page to continue.")
        : tx("settings.mcp.finishSignInInBrowser", "Complete sign-in in the browser window.");
    case "connecting":
      return tx("settings.mcp.finishingConnection", "Finishing connection...");
    case "authorized":
      return tx("settings.mcp.activatingTools", "Activating tools...");
    case "connected":
      return tx("settings.mcp.connected", "Connected.");
    case "failed":
      return tx("settings.mcp.connectionFailed", "Connection failed");
    case "cancelled":
      return tx("settings.mcp.connectionCancelled", "Connection cancelled.");
  }
}

function mcpPresetStatusLabel(
  status: string,
  tx: (key: string, fallback: string) => string,
): string {
  switch (status) {
    case "configured":
      return tx("settings.mcp.statusConfigured", "Configured");
    case "missing_credentials":
      return tx("settings.mcp.statusMissingCredentials", "Needs key");
    case "missing_dependency":
      return tx("settings.mcp.statusMissingDependency", "Needs dependency");
    case "coming_soon":
      return tx("settings.mcp.statusComingSoon", "Coming soon");
    default:
      return tx("settings.mcp.statusNotInstalled", "Not enabled");
  }
}

function McpPresetLogo({
  preset,
  showBrandLogos,
  defer,
  compact = false,
}: {
  preset: McpPresetInfo;
  showBrandLogos: boolean;
  compact?: boolean;
  defer?: boolean;
}) {
  const bg = preset.brand_color || "hsl(var(--muted))";
  const logoUrls = useMemo(() => logoFallbackUrls(preset.logo_url), [preset.logo_url]);
  const { logoUrl, onLogoError, onLogoLoad } = useLogoFallback(logoUrls);
  const packagedLogo = preset.logo_url?.startsWith("data:image/") === true;
  const initials = preset.display_name
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((part) => part[0]?.toUpperCase())
    .join("") || preset.name.slice(0, 2).toUpperCase();

  if ((showBrandLogos || packagedLogo) && logoUrl) {
    return (
      <span
        className={cn(
          "grid shrink-0 place-items-center overflow-hidden",
          compact ? "h-10 w-10 rounded-control" : "h-9 w-9 rounded-[10px]",
        )}
      >
        <CatalogLogoImage defer={defer}
          src={logoUrl}
          alt=""
          decoding="async"
          loading="lazy"
          className="h-full w-full object-contain"
          onLoad={onLogoLoad}
          onError={onLogoError}
        />
      </span>
    );
  }
  return (
    <span
      className={cn(
        "grid shrink-0 place-items-center font-semibold",
        preset.brand_color ? "text-white" : "text-muted-foreground",
        compact
          ? "h-10 w-10 rounded-control text-[12px]"
          : "h-9 w-9 rounded-[10px] text-[12px]",
      )}
      style={{ backgroundColor: bg }}
    >
      {initials}
    </span>
  );
}

function CliAppReadyPanel({
  app,
  showBrandLogos,
  onBackToChat,
  onDismiss,
}: {
  app: CliAppInfo;
  showBrandLogos: boolean;
  onBackToChat: () => void;
  onDismiss: () => void;
}) {
  const { t } = useTranslation();
  const prompt = t("settings.cliApps.readyPrompt", {
    name: app.name,
    defaultValue: "Use @{{name}} to inspect what this CLI can do.",
  });
  const { copied, copy: copyPrompt } = useCopyFeedback(prompt, 1400);

  return (
    <section className="rounded-control bg-settings-surface px-4 py-3">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center">
        <CliAppLogo app={app} showBrandLogos={showBrandLogos} />
        <div className="min-w-0 flex-1">
          <div className="flex min-w-0 flex-wrap items-center gap-2">
            <h3 className="truncate text-[14px] font-semibold leading-5 text-foreground">
              {app.display_name}
            </h3>
            <span className="inline-flex shrink-0 items-center gap-1 rounded-full bg-muted ps-2 pe-2.5 py-0.5 text-ui-label font-medium text-muted-foreground">
              <Check className="h-3 w-3 text-emerald-600 dark:text-emerald-300" aria-hidden />
              {t("settings.cliApps.readyStatus", { defaultValue: "Ready" })}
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
            type="button"
            size="sm"
            variant="ghost"
            onClick={copyPrompt}
            className="h-8 gap-1.5 rounded-full px-3.5 text-[12px] font-medium text-muted-foreground settings-hover hover:text-foreground"
          >
            <MorphCopyIcon copied={copied} className="h-3.5 w-3.5" />
            <BlurMorph contentKey={copied ? "copied" : "idle"} inline>
              {copied
                ? t("settings.cliApps.readyCopied", { defaultValue: "Copied" })
                : t("settings.cliApps.readyTry", { name: app.name, defaultValue: "Try @{{name}}" })}
            </BlurMorph>
          </Button>
          <Button
            type="button"
            size="sm"
            onClick={onBackToChat}
            className="group h-8 rounded-full ps-3.5 pe-2.5 text-[12px] font-semibold"
          >
            {t("settings.cliApps.openChat", { defaultValue: "Open chat" })}
            <ChevronRight className="ml-1.5 h-3.5 w-3.5 transition-transform duration-150 group-hover:translate-x-0.5 motion-reduce:transition-none" aria-hidden />
          </Button>
          <Button
            type="button"
            size="icon"
            variant="ghost"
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

function CliAppLogo({ app, showBrandLogos, defer }: { app: CliAppInfo; showBrandLogos: boolean; defer?: boolean }) {
  const logoUrls = useMemo(
    () => (isGenericRepositoryLogoUrl(app.logo_url) ? [] : logoFallbackUrls(app.logo_url)),
    [app.logo_url],
  );
  const { logoUrl, logoLoaded, onLogoError, onLogoLoad } = useLogoFallback(logoUrls);
  const initials = app.display_name
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((part) => part[0]?.toUpperCase())
    .join("") || app.name.slice(0, 2).toUpperCase();

  const showRemoteLogo = showBrandLogos && Boolean(logoUrl);

  return (
    <span
      className={cn(
        "relative grid h-9 w-9 shrink-0 place-items-center overflow-hidden rounded-[10px] text-[12px] font-semibold",
        showRemoteLogo && logoLoaded ? "bg-transparent" : "bg-muted",
      )}
      style={{ color: app.brand_color || "hsl(var(--muted-foreground))" }}
    >
      <span
        aria-hidden
        className={cn(
          "transition-opacity duration-150 motion-reduce:transition-none",
          showRemoteLogo && logoLoaded ? "opacity-0" : "opacity-100",
        )}
      >
        {initials}
      </span>
      {showRemoteLogo ? (
        <CatalogLogoImage defer={defer}
          src={logoUrl}
          alt=""
          decoding="async"
          loading="lazy"
          referrerPolicy="no-referrer"
          draggable={false}
          className={cn(
            "absolute h-full w-full object-contain transition-opacity duration-150 motion-reduce:transition-none",
            logoLoaded ? "opacity-100" : "opacity-0",
          )}
          onLoad={onLogoLoad}
          onError={onLogoError}
        />
      ) : null}
    </span>
  );
}
