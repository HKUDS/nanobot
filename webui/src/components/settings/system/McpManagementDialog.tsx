import { IconSearchField, SearchMark, SearchSummary, useSettledSearch } from "@/components/ui/search";
import { SettingsSaveButton } from "@/components/settings/shared/SettingsSaveButton";
import {
  AppActionsIcon,
  Check,
  ExternalLink,
  Eye,
  EyeOff,
  RotateCcw,
  Search,
  Server,
  Trash2,
} from "@/icons";
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { LoadingRing } from "@/components/ui/loading-ring";
import { useTranslation } from "react-i18next";

import {
  APPS_DIALOG_CARD_CLASS,
  AppsDialogHeader,
  AppsDialogTabBadge,
} from "@/components/settings/system/apps-dialog-primitives";
import { hasActionKey } from "@/components/settings/system/useSystemSettingsState";
import { SkeletonStatus } from "@/components/settings/shared/SkeletonStatus";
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
import { Button, buttonVariants } from "@/components/ui/button";
import { Dialog, DialogContent } from "@/components/ui/dialog";
import { HoverHint } from "@/components/ui/hover-hint";
import { Input } from "@/components/ui/input";
import { AnimatedPresencePanel, RollingNumber, SlideSwap } from "@/components/ui/motion-primitives";
import { SegmentedControl } from "@/components/ui/segmented-control";
import { LocalToastViewport } from "@/components/ui/toast";
import type { McpPresetAction, McpPresetInfo } from "@/lib/types";
import { cn } from "@/lib/utils";
import { Scrollbar } from "@/components/ui/scrollbar";

export type McpManagementTab = "overview" | "tools" | "connection";

const MCP_TAB_ORDER: McpManagementTab[] = ["overview", "tools", "connection"];

interface McpManagementDialogProps {
  preset: McpPresetInfo;
  values: Record<string, string>;
  actionKey: string | null;
  statusLabel: string;
  statusTone: "success" | "warning" | "neutral";
  tab: McpManagementTab;
  icon: ReactNode;
  onTabChange: (tab: McpManagementTab) => void;
  onOpenChange: (open: boolean) => void;
  onFieldChange: (presetName: string, fieldName: string, value: string) => void;
  onAction: (action: McpPresetAction, name: string, values?: Record<string, string>) => void;
  onOAuthConnect: (name: string, reset?: boolean, values?: Record<string, string>) => void;
  onToolsChange: (name: string, enabledTools: string[]) => void | Promise<boolean | void>;
  onConfigureProxy?: () => void;
}

export function McpManagementDialog({
  preset,
  values,
  actionKey,
  statusLabel,
  statusTone,
  tab,
  icon,
  onTabChange,
  onOpenChange,
  onFieldChange,
  onAction,
  onOAuthConnect,
  onToolsChange,
  onConfigureProxy,
}: McpManagementDialogProps) {
  const { t } = useTranslation();
  const tx = (key: string, fallback: string) => t(key, { defaultValue: fallback });
  const inventoryRef = useRef(preset.tool_names ?? []);
  if (preset.tool_names?.length) inventoryRef.current = preset.tool_names;
  const toolNames = inventoryRef.current;
  const descriptionsRef = useRef<Record<string, string>>(preset.tool_descriptions ?? {});
  if (preset.tool_descriptions && Object.keys(preset.tool_descriptions).length) {
    descriptionsRef.current = preset.tool_descriptions;
  }
  const toolDescriptions = descriptionsRef.current;
  const [toolQuery, setToolQuery] = useState("");
  const [draftEnabledTools, setDraftEnabledTools] = useState<string[]>(
    preset.enabled_tools ?? ["*"],
  );
  const [pendingDiscardAction, setPendingDiscardAction] = useState<"close" | "connect" | null>(null);
  const [savingBeforeAction, setSavingBeforeAction] = useState(false);
  const [confirmRemoveOpen, setConfirmRemoveOpen] = useState(false);
  const [tabNav, setTabNav] = useState<{ tab: McpManagementTab; direction: number }>({
    tab,
    direction: 1,
  });
  if (tabNav.tab !== tab) {
    setTabNav({
      tab,
      direction: MCP_TAB_ORDER.indexOf(tab) >= MCP_TAB_ORDER.indexOf(tabNav.tab) ? 1 : -1,
    });
  }
  const testBusy = hasActionKey(actionKey, `test:${preset.name}`);
  const reconnectBusy = hasActionKey(actionKey, `reconnect:${preset.name}`);
  const removeBusy = hasActionKey(actionKey, `remove:${preset.name}`);
  const enableBusy = hasActionKey(actionKey, `enable:${preset.name}`);
  const toolsBusy = hasActionKey(actionKey, `tools:${preset.name}`);
  const oauthBusy = hasActionKey(actionKey, `oauth:${preset.name}`);
  const proxyBusy = hasActionKey(actionKey, `proxy:${preset.name}`);
  const busy = testBusy || reconnectBusy || removeBusy || enableBusy || toolsBusy || oauthBusy || proxyBusy
    || hasActionKey(actionKey, `sign_out:${preset.name}`);
  const configuredInstalled = preset.installed && preset.configured;
  const isOAuth = preset.auth === "oauth";
  const inspectionRequestedRef = useRef(false);
  const allowAllTools = draftEnabledTools.includes("*");
  const selectedTools = new Set(allowAllTools ? toolNames : draftEnabledTools);
  const knownToolCount = preset.tool_count ?? toolNames.length;
  const selectedToolCount = allowAllTools ? knownToolCount : selectedTools.size;
  const missingFields = preset.required_fields
    .filter((field) => field.required && !field.configured && !values[field.name]?.trim());
  const initialTools = normalizeTools(preset.enabled_tools ?? ["*"]);
  const persistedToolCount = initialTools.includes("*") ? knownToolCount : initialTools.length;
  const draftTools = normalizeTools(draftEnabledTools);
  const description = tx(
    `settings.mcp.presetDescriptions.${preset.name}`,
    preset.description || preset.note || preset.name,
  );
  const toolsDirty = initialTools.join("\n") !== draftTools.join("\n");
  const tabs: Array<{ value: McpManagementTab; label: ReactNode }> = [
    { value: "overview", label: tx("settings.mcp.overviewTab", "Overview") },
    {
      value: "tools",
      label: (
        <span className="inline-flex items-center justify-center gap-1.5">
          <span>{tx("settings.mcp.toolScope", "Tools")}</span>
          {knownToolCount > 0 ? (
            <AppsDialogTabBadge count={knownToolCount} active={tab === "tools"} />
          ) : null}
        </span>
      ),
    },
    { value: "connection", label: tx("settings.mcp.connectionTab", "Connection") },
  ];
  const activePanelLabel = tab === "overview"
    ? tx("settings.mcp.overviewTab", "Overview")
    : tab === "tools"
      ? tx("settings.mcp.toolScope", "Tools")
      : tx("settings.mcp.connectionTab", "Connection");

  const toggleTool = (toolName: string) => {
    const next = new Set(allowAllTools ? toolNames : draftEnabledTools);
    if (next.has(toolName)) next.delete(toolName);
    else next.add(toolName);
    setDraftEnabledTools(next.size === toolNames.length ? ["*"] : Array.from(next));
  };

  const performConnect = () => {
    const { use_proxy: draftProxy, ...fields } = values;
    const savedProxy = String(preset.use_proxy ?? false);
    const connectionValues = preset.transport === "stdio" ? fields : {
      ...fields, use_proxy: configuredInstalled ? savedProxy : draftProxy ?? savedProxy,
    };
    onOpenChange(false);
    if (isOAuth) {
      onOAuthConnect(preset.name, configuredInstalled, connectionValues);
    } else if (configuredInstalled) {
      onAction("reconnect", preset.name, fields);
    } else {
      onAction("enable", preset.name, connectionValues);
    }
  };

  const connect = () => {
    if (busy || !preset.install_supported || (!configuredInstalled && missingFields.length > 0)) return;
    if (toolsDirty && !toolsBusy) {
      setPendingDiscardAction("connect");
      return;
    }
    performConnect();
  };

  const requestClose = () => {
    if (toolsDirty && !toolsBusy) {
      setPendingDiscardAction("close");
      return;
    }
    onOpenChange(false);
  };

  const completePendingAction = (action: "close" | "connect") => {
    if (action === "connect") performConnect();
    else onOpenChange(false);
  };

  const inspectTools = () => {
    inspectionRequestedRef.current = true;
    onAction("test", preset.name);
  };

  useEffect(() => {
    if (
      tab !== "tools" ||
      !configuredInstalled ||
      toolNames.length ||
      busy ||
      preset.error ||
      inspectionRequestedRef.current
    ) {
      return;
    }
    inspectionRequestedRef.current = true;
    onAction("test", preset.name);
  }, [busy, configuredInstalled, onAction, preset.error, preset.name, tab, toolNames.length]);

  const toolsPinnedLayout = tab === "tools" && (toolNames.length > 0 || testBusy);

  return (
    <>
    <Dialog open onOpenChange={(open) => {
      if (!open) requestClose();
      else onOpenChange(true);
    }}>
      <DialogContent
        showCloseButton={false}
        className={cn(
          "flex h-[min(34rem,calc(100dvh-2rem))] w-[calc(100vw-2rem)] max-w-[42rem] flex-col gap-0 overflow-hidden p-0",
        )}
      >
        <LocalToastViewport surface="catalog" />
        <AppsDialogHeader
          icon={icon}
          title={preset.display_name}
          description={description}
          statusLabel={statusLabel}
          statusTone={statusTone}
          closeLabel={tx("common.close", "Close")}
          onClose={requestClose}
        >
          <SegmentedControl
            value={tab}
            options={tabs}
            onChange={onTabChange}
            mode="tabs"
            ariaLabel={tx("settings.mcp.manageTabs", "MCP management sections")}
            className="w-full"
            itemClassName="flex-1 py-1.5 text-[13px] font-medium"
          />
        </AppsDialogHeader>

        <div
          role="tabpanel"
          aria-label={activePanelLabel}
          className={cn(
            "min-h-0 flex-1 px-5 sm:px-6",
            toolsPinnedLayout
              ? "flex flex-col overflow-hidden py-4 [&>div]:flex [&>div]:min-h-0 [&>div]:flex-1 [&>div]:flex-col"
              : "overflow-y-auto overscroll-contain py-5",
          )}
        >
          {!toolsPinnedLayout && <Scrollbar />}
          <SlideSwap
            contentKey={tab}
            direction={tabNav.direction}
            className={cn(toolsPinnedLayout && "flex min-h-0 flex-1 flex-col")}
          >
            {tab === "overview" ? (
              <OverviewPanel
                preset={preset}
                description={description}
                statusLabel={statusLabel}
                knownToolCount={knownToolCount}
                selectedToolCount={persistedToolCount}
              />
            ) : tab === "tools" ? (
              <ToolsPanel
                preset={preset}
                toolNames={toolNames}
                toolDescriptions={toolDescriptions}
                query={toolQuery}
                selectedTools={selectedTools}
                selectedToolCount={selectedToolCount}
                toolsBusy={toolsBusy}
                testBusy={testBusy}
                configuredInstalled={configuredInstalled}
                onQueryChange={setToolQuery}
                onToggleTool={toggleTool}
                onSelectAll={() => setDraftEnabledTools(["*"])}
                onClear={() => setDraftEnabledTools([])}
                onTest={inspectTools}
                onOpenConnection={() => onTabChange("connection")}
              />
            ) : (
              <ConnectionPanel
                onConfigureProxy={onConfigureProxy}
                preset={preset}
                values={values}
                busy={busy}
                proxyBusy={proxyBusy}
                onApplyProxy={(checked) => onAction("proxy", preset.name, { use_proxy: String(checked) })}
                connectBusy={reconnectBusy || enableBusy || oauthBusy}
                removeBusy={removeBusy}
                missingFields={missingFields.map(field => field.label)}
                onFieldChange={onFieldChange}
                onConnect={connect}
                onSignOut={() => onAction("sign_out", preset.name)}
                onRemove={() => setConfirmRemoveOpen(true)}
              />
            )}
          </SlideSwap>
        </div>

        <AnimatedPresencePanel open={toolsDirty} className="shrink-0">
          <div className="flex shrink-0 items-center justify-between gap-3 border-t border-foreground/[0.07] bg-foreground/[0.025] px-5 py-3 dark:border-white/[0.08] dark:bg-white/[0.025] sm:px-6">
            <span className="inline-flex min-w-0 items-center gap-2 text-[12.5px] font-medium text-muted-foreground">
              <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-blue-500 dark:bg-blue-400" aria-hidden />
              <span className="truncate">{tx("settings.status.unsaved", "Unsaved changes.")}</span>
            </span>
            <div className="flex shrink-0 items-center gap-1.5">
              <Button
                type="button"
                size="sm"
                variant="ghost"
                disabled={toolsBusy}
                onClick={() => setDraftEnabledTools(preset.enabled_tools ?? ["*"])}
                className="h-8 rounded-full px-3 text-[12.5px] font-medium text-muted-foreground hover:text-foreground"
              >
                {tx("settings.actions.cancel", "Cancel")}
              </Button>
              <Button
                type="button"
                disabled={toolsBusy || !toolNames.length}
                onClick={() => void onToolsChange(preset.name, draftEnabledTools)}
                className="h-8 rounded-full ps-3 pe-3.5 text-[12.5px] font-semibold"
              >
                {toolsBusy ? (
                  <LoadingRing className="mr-1.5 h-3.5 w-3.5" />
                ) : (
                  <Check className="mr-1.5 h-3.5 w-3.5" aria-hidden />
                )}
                {tx("settings.mcp.applyChanges", "Save changes")}
              </Button>
            </div>
          </div>
        </AnimatedPresencePanel>
      </DialogContent>
    </Dialog>
    <AlertDialog
      open={pendingDiscardAction !== null}
      onOpenChange={(open) => {
        if (!open && !savingBeforeAction) setPendingDiscardAction(null);
      }}
    >
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>
            {tx("settings.mcp.unsavedToolsTitle", "Unsaved tool changes")}
          </AlertDialogTitle>
          <AlertDialogDescription>
            {tx(
              "settings.mcp.unsavedToolsDescription",
              "You have unsaved changes to enabled tools. Save them before continuing or discard them?",
            )}
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel disabled={savingBeforeAction}>
            {tx("settings.actions.cancel", "Cancel")}
          </AlertDialogCancel>
          <Button
            type="button"
            variant="outline"
            disabled={savingBeforeAction}
            onClick={() => {
              const action = pendingDiscardAction;
              setDraftEnabledTools(preset.enabled_tools ?? ["*"]);
              setPendingDiscardAction(null);
              if (action) completePendingAction(action);
            }}
          >
            {tx("settings.runtimeConfig.discard", "Discard")}
          </Button>
          <Button
            type="button"
            disabled={savingBeforeAction || !toolNames.length}
            onClick={async () => {
              const action = pendingDiscardAction;
              setSavingBeforeAction(true);
              try {
                const result = await onToolsChange(preset.name, draftEnabledTools);
                setPendingDiscardAction(null);
                if (result !== false && action) completePendingAction(action);
              } finally {
                setSavingBeforeAction(false);
              }
            }}
          >
            {savingBeforeAction ? <LoadingRing className="mr-1.5 h-3.5 w-3.5" /> : null}
            {savingBeforeAction
              ? tx("settings.actions.saving", "Saving")
              : tx("settings.mcp.applyChanges", "Save changes")}
          </Button>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
    <AlertDialog
      open={confirmRemoveOpen}
      onOpenChange={(open) => {
        if (!open) setConfirmRemoveOpen(false);
      }}
    >
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>
            {t("settings.mcp.removeConfirmTitle", {
              name: preset.display_name,
              defaultValue: "Remove {{name}}?",
            })}
          </AlertDialogTitle>
          <AlertDialogDescription>
            {t("settings.mcp.removeConfirmDescription", {
              name: preset.display_name,
              defaultValue: "This will disconnect {{name}} and remove its saved MCP configuration.",
            })}
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel>{tx("settings.actions.cancel", "Cancel")}</AlertDialogCancel>
          <AlertDialogAction
            className={buttonVariants({ variant: "destructive" })}
            onClick={() => {
              setConfirmRemoveOpen(false);
              onOpenChange(false);
              onAction("remove", preset.name);
            }}
          >
            {tx("settings.mcp.dangerZone", "Remove connection")}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
    </>
  );
}

function OverviewPanel({
  preset,
  description,
  statusLabel,
  knownToolCount,
  selectedToolCount,
}: {
  preset: McpPresetInfo;
  description: string;
  statusLabel: string;
  knownToolCount: number;
  selectedToolCount: number;
}) {
  const { t } = useTranslation();
  const tx = (key: string, fallback: string) => t(key, { defaultValue: fallback });
  const previewTools = (preset.tool_names ?? []).slice(0, 4);
  return (
    <div className="space-y-4">
      <section className="rounded-floating border border-border/55 px-4 py-3.5">
        <h3 className="text-[13px] font-semibold text-foreground">
          {tx("settings.mcp.about", "About this MCP")}
        </h3>
        <p className="mt-1.5 max-w-[62ch] text-[14px] leading-6 text-muted-foreground">
          {description}
        </p>
        {preset.docs_url ? (
          <a
            href={preset.docs_url}
            target="_blank"
            rel="noreferrer"
            className="mt-2 inline-flex min-h-9 items-center gap-1.5 rounded-full text-[13px] font-semibold text-foreground/75 transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          >
            {tx("settings.mcp.openDocs", "Open docs")}
            <ExternalLink className="h-3.5 w-3.5" aria-hidden />
          </a>
        ) : null}
      </section>

      <dl className={cn("grid grid-cols-1 gap-2.5", knownToolCount ? "sm:grid-cols-3" : "sm:grid-cols-2")}>
        <MetricCard label={tx("settings.mcp.statusLabel", "Status")} value={statusLabel} />
        <MetricCard label={tx("settings.mcp.transportLabel", "Transport")} value={formatTransport(preset.transport)} />
        {knownToolCount ? (
          <MetricCard
            label={tx("settings.mcp.toolScope", "Tools")}
            value={<><RollingNumber value={selectedToolCount} /> / {knownToolCount}</>}
          />
        ) : null}
      </dl>

      {previewTools.length ? (
        <section className="rounded-floating bg-muted/45 p-4">
          <h3 className="text-[13px] font-semibold text-foreground">
            {tx("settings.mcp.toolPreview", "Tools")}
          </h3>
          <div className="mt-3 flex flex-wrap gap-1.5">
            {previewTools.map((tool) => (
              <code key={tool} className="max-w-full truncate rounded-full bg-background px-3 py-1 text-[12.5px] text-foreground/75">
                {displayToolName(tool, preset.name)}
              </code>
            ))}
            {knownToolCount > previewTools.length ? (
              <span className="rounded-full bg-background px-3 py-1 text-[12.5px] text-muted-foreground">
                +{knownToolCount - previewTools.length}
              </span>
            ) : null}
          </div>
        </section>
      ) : null}
    </div>
  );
}

function ToolsPanel({
  preset,
  toolNames,
  toolDescriptions,
  query,
  selectedTools,
  selectedToolCount,
  toolsBusy,
  testBusy,
  configuredInstalled,
  onQueryChange,
  onToggleTool,
  onSelectAll,
  onClear,
  onTest,
  onOpenConnection,
}: {
  preset: McpPresetInfo;
  toolNames: string[];
  toolDescriptions: Record<string, string>;
  query: string;
  selectedTools: Set<string>;
  selectedToolCount: number;
  toolsBusy: boolean;
  testBusy: boolean;
  configuredInstalled: boolean;
  onQueryChange: (value: string) => void;
  onToggleTool: (name: string) => void;
  onSelectAll: () => void;
  onClear: () => void;
  onTest: () => void;
  onOpenConnection: () => void;
}) {
  const { t } = useTranslation();
  const tx = (key: string, fallback: string) => t(key, { defaultValue: fallback });
  const search = useSettledSearch(query);
  const input = useRef<HTMLInputElement>(null);
  const normalizedQuery = search.query.trim().toLowerCase();
  const filteredTools = useMemo(
    () => toolNames.filter((name) => {
      if (!normalizedQuery) return true;
      const desc = toolDescriptions[name] ?? "";
      return name.toLowerCase().includes(normalizedQuery)
        || desc.toLowerCase().includes(normalizedQuery);
    }),
    [normalizedQuery, toolDescriptions, toolNames],
  );
  const allSelected = toolNames.length > 0 && selectedToolCount >= toolNames.length;
  const noneSelected = selectedToolCount === 0;

  if (!toolNames.length && testBusy) {
    return (
      <SkeletonStatus label={tx("settings.mcp.loadingTools", "Loading tools…")} className="flex flex-col gap-3">
        <div className="flex shrink-0 items-center gap-2">
          <div className="h-9 min-w-0 flex-1 rounded-control bg-muted-foreground/20" />
          {configuredInstalled ? (
            <div className="h-9 w-9 shrink-0 rounded-control bg-muted-foreground/20" />
          ) : null}
        </div>
        <div className={cn(APPS_DIALOG_CARD_CLASS, "overflow-hidden")}>
          <div className="flex items-center justify-between gap-2 border-b border-foreground/[0.06] bg-foreground/[0.02] px-3.5 py-2 dark:border-white/[0.07] dark:bg-white/[0.02]">
            <div className="relative text-[12.5px] font-medium tabular-nums">
              <span className="invisible">{tx("settings.mcp.selectedCount", "{{count}} enabled").replace("{{count}}", String(selectedToolCount))}</span>
              <div className="absolute inset-x-0 top-1/2 h-3 -translate-y-1/2 rounded bg-muted-foreground/20" />
            </div>
            <div className="flex items-center gap-1">
              {[tx("settings.mcp.allTools", "Enable all"), tx("settings.mcp.noTools", "Disable all")].map((label) => (
                <div key={label} className="relative flex h-7 items-center px-2.5 text-[12px] font-medium">
                  <span className="invisible">{label}</span>
                  <div className="absolute inset-x-2.5 top-1/2 h-3 -translate-y-1/2 rounded bg-muted-foreground/20" />
                </div>
              ))}
            </div>
          </div>
          <div>
            {Array.from({ length: 6 }, (_, index) => (
              <div key={index} className="flex min-h-11 items-center justify-between gap-3 border-b border-foreground/[0.055] px-3.5 py-2.5 last:border-b-0 dark:border-white/[0.06]">
                <div className="flex min-w-0 flex-1 items-center gap-2.5">
                  <div className="h-1.5 w-1.5 shrink-0 rounded-full bg-muted-foreground/20" />
                  <div className={cn("h-3.5 max-w-[68%] rounded bg-muted-foreground/20", index % 2 ? "w-40" : "w-52")} />
                </div>
                <div className="h-[18px] w-8 shrink-0 rounded-full bg-muted-foreground/20" />
              </div>
            ))}
          </div>
        </div>
      </SkeletonStatus>
    );
  }

  if (!toolNames.length) {
    return (
      <div
        className={cn(
          "flex flex-col gap-3 rounded-floating border px-4 py-4 shadow-[0_1px_3px_hsl(var(--foreground)/0.04)] sm:flex-row sm:items-center sm:justify-between",
          preset.error
            ? "border-destructive/25 bg-destructive/[0.06]"
            : "border-foreground/[0.08] bg-background/85 dark:border-white/[0.09] dark:bg-card/55",
        )}
      >
        <div className="flex min-w-0 items-center gap-3">
          <div className="grid h-9 w-9 shrink-0 place-items-center rounded-full bg-foreground/[0.05] text-muted-foreground dark:bg-white/[0.07]">
            <AppActionsIcon className="h-4 w-4" aria-hidden />
          </div>
          <p
            role={preset.error ? "alert" : undefined}
            className={cn("min-w-0 text-[13.5px] font-medium", preset.error ? "text-destructive" : "text-foreground")}
          >
            {preset.error || tx("settings.mcp.noToolsAvailable", "No tools available")}
          </p>
        </div>
        <Button
          type="button"
          size="sm"
          variant="outline"
          onClick={configuredInstalled ? onTest : onOpenConnection}
          className="h-9 shrink-0 rounded-full px-4 text-[13px] font-semibold"
        >
          {configuredInstalled ? (
            <RotateCcw className="mr-1.5 h-3.5 w-3.5" aria-hidden />
          ) : (
            <Server className="mr-1.5 h-3.5 w-3.5" aria-hidden />
          )}
          {configuredInstalled
            ? tx("settings.mcp.reloadTools", "Refresh tools")
            : tx("settings.mcp.setup", "Connect")}
        </Button>
      </div>
    );
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-3">
      <div className="flex shrink-0 items-center gap-2">
        <IconSearchField
          inputRef={input}
          {...search.inputProps}
          value={query}
          onChange={event => onQueryChange(event.target.value)}
          onClear={() => { onQueryChange(""); input.current?.focus(); }}
          aria-label={tx("settings.mcp.searchTools", "Search tools")}
          placeholder={tx("settings.mcp.searchToolsPlaceholder", "Search tools")}
          className="h-9 rounded-control border-foreground/[0.09] bg-background/85 text-[13px] transition-colors hover:border-foreground/15 focus-visible:border-foreground/25 dark:border-white/[0.1] dark:bg-background/45 dark:hover:border-white/[0.18]"
        />
        {configuredInstalled ? (
          <HoverHint content={tx("settings.mcp.reloadTools", "Refresh tools")}>
            <Button
              type="button"
              size="icon"
              variant="outline"
              disabled={toolsBusy || testBusy}
              aria-label={tx("settings.mcp.reloadTools", "Refresh tools")}
              onClick={onTest}
              className="h-9 w-9 shrink-0 rounded-control border-foreground/[0.09] bg-background/85 text-muted-foreground hover:bg-background hover:text-foreground dark:border-white/[0.1] dark:bg-background/45 dark:hover:bg-background/70"
            >
              {testBusy ? (
                <LoadingRing className="h-3.5 w-3.5" />
              ) : (
                <RotateCcw className="h-3.5 w-3.5" aria-hidden />
              )}
            </Button>
          </HoverHint>
        ) : null}
      </div>

      <div className={cn(APPS_DIALOG_CARD_CLASS, "flex min-h-0 flex-1 flex-col overflow-hidden")}>
        <div className="flex shrink-0 items-center justify-between gap-2 border-b border-foreground/[0.06] bg-foreground/[0.02] px-3.5 py-2 dark:border-white/[0.07] dark:bg-white/[0.02]">
          <div className="flex min-w-0 items-center gap-2">
            <span
              aria-hidden
              className={cn(
                "h-1.5 w-1.5 shrink-0 rounded-full transition-colors",
                selectedToolCount > 0 ? "bg-emerald-500 dark:bg-emerald-400" : "bg-foreground/20 dark:bg-white/20",
              )}
            />
            <span className="truncate text-[12.5px] font-medium tabular-nums text-muted-foreground">
              <RollingNumber
                value={t("settings.mcp.selectedCount", {
                  count: selectedToolCount,
                  defaultValue: "{{count}} enabled",
                })}
                numericValue={selectedToolCount}
              />
            </span>
            {normalizedQuery ? (
              <span className="shrink-0 rounded-full bg-foreground/[0.06] px-2 py-0.5 text-[11px] font-medium tabular-nums text-muted-foreground dark:bg-white/[0.08]">
                <RollingNumber
                  value={`${filteredTools.length} / ${toolNames.length}`}
                  numericValue={filteredTools.length}
                />
              </span>
            ) : null}
          </div>
          <div className="flex shrink-0 items-center gap-1">
            <Button
              type="button"
              size="sm"
              variant="ghost"
              disabled={toolsBusy || allSelected}
              onClick={onSelectAll}
              className="h-7 rounded-full px-2.5 text-[12px] font-medium text-foreground/80 hover:bg-foreground/[0.06] hover:text-foreground disabled:opacity-35 dark:hover:bg-white/[0.08]"
            >
              {tx("settings.mcp.allTools", "Enable all")}
            </Button>
            <span className="h-3 w-px bg-foreground/10 dark:bg-white/10" aria-hidden />
            <Button
              type="button"
              size="sm"
              variant="ghost"
              disabled={toolsBusy || noneSelected}
              onClick={onClear}
              className="h-7 rounded-full px-2.5 text-[12px] font-medium text-muted-foreground hover:bg-foreground/[0.06] hover:text-foreground disabled:opacity-35 dark:hover:bg-white/[0.08]"
            >
              {tx("settings.mcp.noTools", "Disable all")}
            </Button>
          </div>
        </div>

        <SearchSummary query={search.query} pending={search.pending || testBusy} count={filteredTools.length} />

        <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain">
          <Scrollbar compact />
          {filteredTools.length ? filteredTools.map((toolName) => {
            const selected = selectedTools.has(toolName);
            const displayName = displayToolName(toolName, preset.name);
            const toolDescription = toolDescriptions[toolName]?.trim() || "";
            return (
              <label
                key={toolName}
                className={cn(
                  "group flex min-h-11 cursor-pointer items-center justify-between gap-3 border-b border-foreground/[0.055] px-3.5 py-2.5 transition-colors last:border-b-0 dark:border-white/[0.06]",
                  "settings-hover has-focus-visible:ring-2 has-focus-visible:ring-inset has-focus-visible:ring-ring",
                  toolsBusy && "cursor-not-allowed opacity-70",
                )}
              >
                <span className={cn("flex min-w-0 flex-1 gap-2.5", toolDescription ? "items-start" : "items-center")}>
                  <span
                    aria-hidden
                    className={cn(
                      "h-1.5 w-1.5 shrink-0 rounded-full transition-colors",
                      toolDescription && "mt-[7px]",
                      selected ? "bg-emerald-500 dark:bg-emerald-400" : "bg-foreground/15 dark:bg-white/15",
                    )}
                  />
                  <span className="min-w-0 flex-1">
                    <code
                      title={displayName}
                      className={cn(
                        "block truncate font-mono text-[13px] leading-5 tracking-[-0.01em] transition-colors",
                        selected ? "font-medium text-foreground" : "font-normal text-muted-foreground",
                      )}
                    >
                      <SearchMark text={displayName} query={search.query} />
                    </code>
                    {toolDescription ? (
                      <span
                        title={toolDescription}
                        className={cn(
                          "mt-0.5 line-clamp-2 block text-[12px] leading-[1.4] transition-colors",
                          selected ? "text-muted-foreground" : "text-muted-foreground/70",
                        )}
                      >
                        <SearchMark text={toolDescription} query={search.query} />
                      </span>
                    ) : null}
                  </span>
                </span>
                <span className="relative inline-flex h-[18px] w-8 shrink-0 items-center">
                  <input
                    type="checkbox"
                    aria-label={displayName}
                    checked={selected}
                    disabled={toolsBusy}
                    onChange={() => onToggleTool(toolName)}
                    className="peer sr-only"
                  />
                  <span
                    aria-hidden
                    className={cn(
                      "glass-tint pointer-events-none relative inline-flex h-[18px] w-8 items-center rounded-full p-0.5 peer-focus-visible:ring-2 peer-focus-visible:ring-ring transition-colors duration-200 ease-out motion-reduce:transition-none",
                      selected
                        ? "bg-foreground/85 dark:bg-foreground/90"
                        : "bg-foreground/15 group-hover:bg-foreground/25 dark:bg-white/15 dark:group-hover:bg-white/25",
                    )}
                  >
                    <span
                      className={cn(
                        "glass-tint h-3.5 w-3.5 rounded-full bg-background transition-transform duration-200 [transition-timing-function:cubic-bezier(0.34,1.56,0.64,1)] motion-reduce:transition-none",
                        selected ? "translate-x-3.5" : "translate-x-0",
                      )}
                    />
                  </span>
                </span>
              </label>
            );
          }) : (
            <div className="flex flex-col items-center justify-center gap-2.5 px-4 py-12 text-center">
              <div className="grid h-9 w-9 place-items-center rounded-full bg-foreground/[0.05] text-muted-foreground dark:bg-white/[0.07]">
                <Search className="h-4 w-4" aria-hidden />
              </div>
              <p className="text-[13px] text-muted-foreground">
                {tx("settings.mcp.noMatchingTools", "No tools match this search")}
              </p>
              {query ? (
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  onClick={() => { onQueryChange(""); input.current?.focus(); }}
                  className="h-8 rounded-full px-3 text-[12.5px] font-medium"
                >
                  {tx("common.clearSearch", "Clear search")}
                </Button>
              ) : null}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

function ConnectionPanel({
  onConfigureProxy,
  onApplyProxy,
  proxyBusy,
  preset,
  values,
  busy,
  connectBusy,
  removeBusy,
  missingFields,
  onFieldChange,
  onConnect,
  onSignOut,
  onRemove,
}: {
  preset: McpPresetInfo;
  values: Record<string, string>;
  busy: boolean;
  connectBusy: boolean;
  removeBusy: boolean;
  missingFields: string[];
  proxyBusy: boolean;
  onApplyProxy: (checked: boolean) => void;
  onConfigureProxy?: () => void;
  onFieldChange: (presetName: string, fieldName: string, value: string) => void;
  onConnect: () => void;
  onSignOut: () => void;
  onRemove: () => void;
}) {
  const { t } = useTranslation();
  const tx = (key: string, fallback: string) => t(key, { defaultValue: fallback });
  const [visibleSecrets, setVisibleSecrets] = useState<Record<string, boolean>>({});
  const configuredInstalled = preset.installed && preset.configured;
  const hasFields = preset.required_fields.length > 0;
  const hasCredentialDraft = preset.required_fields.some((field) => Boolean(values[field.name]?.trim()));
  const authentication = preset.auth === "oauth"
    ? "OAuth"
    : hasFields
      ? tx("settings.mcp.credentials", "Credentials")
      : tx("settings.mcp.none", "None");
  const savedProxy = preset.use_proxy ?? false;
  const checkedProxy = (!configuredInstalled || proxyBusy) && values.use_proxy !== undefined
    ? values.use_proxy === "true" : savedProxy;
  const changeProxy = (checked: boolean) => {
    onFieldChange(preset.name, "use_proxy", String(checked));
    if (configuredInstalled) onApplyProxy(checked);
  };
  const connectionLabel = preset.transport === "stdio"
    ? tx("settings.mcp.command", "Command")
    : tx("settings.mcp.endpointLabel", "Endpoint");
  const connectLabel = configuredInstalled
    ? tx("settings.mcp.reconnect", "Reconnect")
    : tx("settings.mcp.setup", "Connect");
  return (
    <div className="space-y-5">
      <section aria-labelledby={`mcp-connection-${preset.name}`}>
        <h3 id={`mcp-connection-${preset.name}`} className="sr-only">
          {tx("settings.mcp.connectionDetails", "Connection details")}
        </h3>
        <div className="rounded-floating bg-muted/40 px-4 py-3.5">
          {preset.connection_summary ? (
            <div className="min-w-0">
              <p className="text-[12.5px] font-medium text-muted-foreground">{connectionLabel}</p>
              <code className="mt-1 block break-all text-[12.5px] leading-5 text-foreground">
                {preset.connection_summary}
              </code>
            </div>
          ) : null}
          <div className={cn(
            "flex flex-wrap items-center gap-x-2 gap-y-1 text-[12.5px] text-muted-foreground",
            preset.connection_summary && "mt-3 border-t border-border/45 pt-3",
          )}>
            <span>{formatTransport(preset.transport)}</span>
            <span>{authentication}</span>
            <div className="ml-auto flex flex-wrap items-center justify-end gap-1.5">
              {preset.docs_url ? (
                <a
                  href={preset.docs_url}
                  target="_blank"
                  rel="noreferrer"
                  className="inline-flex min-h-8 items-center gap-1 rounded-full ps-3 pe-2.5 font-semibold text-foreground/65 transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                >
                  {tx("settings.mcp.openDocs", "Open docs")}
                  <ExternalLink className="h-3 w-3" aria-hidden />
                </a>
              ) : null}
              {configuredInstalled && preset.auth === "oauth" ? (
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  disabled={busy}
                  onClick={onSignOut}
                  className="h-8 rounded-full px-3 text-[12.5px] font-semibold"
                >
                  {tx("settings.oauth.signOut", "Sign out")}
                </Button>
              ) : null}
              {configuredInstalled && preset.install_supported ? (
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  disabled={busy}
                  onClick={onConnect}
                  className="h-8 rounded-full bg-background ps-3 pe-3.5 text-[12.5px] font-semibold"
                >
                  {connectBusy ? (
                    <LoadingRing className="mr-1.5 h-3.5 w-3.5" />
                  ) : (
                    <RotateCcw className="mr-1.5 h-3.5 w-3.5" aria-hidden />
                  )}
                  {connectLabel}
                </Button>
              ) : null}
            </div>
          </div>
        </div>
      </section>

      {preset.error ? (
        <p role="alert" className="text-[12.5px] leading-5 text-destructive">
          {preset.error}
        </p>
      ) : null}

      {preset.transport !== "stdio" ? (
        <div className="flex items-center gap-3 rounded-control bg-muted/40 px-4 py-3.5">
          <ProxySettingsControl className="min-w-0 flex-1" checked={checkedProxy} disabled={busy}
            onChange={changeProxy} onConfigure={onConfigureProxy} />
          {configuredInstalled && preset.proxy_apply_status === "failed" && !onConfigureProxy ? (
            <Button type="button" size="sm" variant="outline" disabled={busy} onClick={() => changeProxy(savedProxy)}>
              {t("common.retry")}
            </Button>
          ) : null}
        </div>
      ) : null}

      {hasFields ? (
        <section>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h3 className="text-[13px] font-semibold text-foreground">
              {tx("settings.mcp.credentials", "Credentials")}
            </h3>
            {configuredInstalled && preset.install_supported && hasCredentialDraft ? (
              <Button
                type="button"
                size="sm"
                disabled={busy}
                onClick={onConnect}
                className="h-8 rounded-full ps-3 pe-3.5 text-[12.5px] font-semibold"
              >
                {connectBusy ? (
                  <LoadingRing className="mr-1.5 h-3.5 w-3.5" />
                ) : (
                  <Check className="mr-1.5 h-3.5 w-3.5" aria-hidden />
                )}
                {tx("settings.mcp.saveAndReconnect", "Save & reconnect")}
              </Button>
            ) : null}
          </div>
          <div className="mt-3 grid gap-3">
            {preset.required_fields.map((field) => {
              const inputId = `mcp-manage-${preset.name}-${field.name}`;
              const secretVisible = Boolean(visibleSecrets[field.name]);
              return (
                <div key={field.name} className="min-w-0">
                  <label htmlFor={inputId} className="mb-1.5 flex items-center gap-2 text-[12.5px] font-medium text-muted-foreground">
                    <span>{field.label}</span>
                    {field.configured ? (
                      <span className="font-normal text-emerald-600 dark:text-emerald-300">
                        {tx("settings.mcp.configured", "Configured")}
                      </span>
                    ) : field.required ? (
                      <span className="font-normal text-muted-foreground/80">
                        {tx("settings.values.notConfigured", "Not configured")}
                      </span>
                    ) : null}
                  </label>
                  <div className="relative">
                    <Input
                      id={inputId}
                      type={field.secret && !secretVisible ? "password" : "text"}
                      value={values[field.name] ?? ""}
                      onChange={(event) => onFieldChange(preset.name, field.name, event.target.value)}
                      placeholder={field.configured ? tx("settings.mcp.keepExisting", "Leave blank to keep the current value") : field.placeholder}
                      className={cn(
                        "h-10 rounded-full bg-muted/35 text-[12.5px]",
                        field.secret && "ps-4 pe-11",
                      )}
                    />
                    {field.secret ? (
                      <Button
                        type="button"
                        variant="ghost"
                        size="icon"
                        onClick={() => setVisibleSecrets((prev) => ({
                          ...prev,
                          [field.name]: !prev[field.name],
                        }))}
                        aria-label={t(secretVisible ? "settings.channels.hideSecret" : "settings.channels.showSecret")}
                        className="absolute end-1.5 top-1/2 h-7 w-7 -translate-y-1/2 rounded-full text-muted-foreground hover:text-foreground"
                      >
                        {secretVisible ? (
                          <EyeOff className="h-3.5 w-3.5" aria-hidden />
                        ) : (
                          <Eye className="h-3.5 w-3.5" aria-hidden />
                        )}
                      </Button>
                    ) : null}
                  </div>
                </div>
              );
            })}
          </div>
        </section>
      ) : null}

      {!configuredInstalled && preset.install_supported ? (
        <div className="flex flex-wrap items-center justify-end gap-2">
          <SettingsSaveButton
            type="button"
            disabled={busy} onSave={onConnect}
            reason={missingFields.length > 0 && t("common.enterField", {
              field: missingFields.join(", "),
              defaultValue: "Enter {{field}}.",
            })}
            className="h-9 rounded-full ps-3.5 pe-4 text-[13px] font-semibold"
          >
            {connectBusy ? (
              <LoadingRing className="mr-1.5 h-3.5 w-3.5" />
            ) : (
              <Server className="mr-1.5 h-3.5 w-3.5" aria-hidden />
            )}
            {connectLabel}
          </SettingsSaveButton>
        </div>
      ) : null}

      {preset.installed && preset.enabled === undefined ? (
        <section className="pt-1">
          <Button
            type="button"
            size="sm"
            variant="ghost"
            disabled={busy}
            onClick={onRemove}
            className="h-9 rounded-full ps-3.5 pe-4 text-[12.5px] font-semibold text-destructive hover:bg-destructive/10 hover:text-destructive"
          >
            {removeBusy ? (
              <LoadingRing className="mr-1.5 h-3.5 w-3.5" />
            ) : (
              <Trash2 className="mr-1.5 h-3.5 w-3.5" aria-hidden />
            )}
            {tx("settings.mcp.dangerZone", "Remove connection")}
          </Button>
        </section>
      ) : null}
    </div>
  );
}

function MetricCard({ label, value }: { label: string; value: ReactNode }) {
  return (
    <div className="min-w-0 rounded-control bg-muted/45 px-3.5 py-3">
      <dt className="text-[12px] font-medium text-muted-foreground">{label}</dt>
      <dd className="mt-1 truncate text-[14px] font-semibold text-foreground">{value}</dd>
    </div>
  );
}

function normalizeTools(tools: string[]): string[] {
  return tools.includes("*") ? ["*"] : [...tools].sort((left, right) => left.localeCompare(right));
}

function displayToolName(toolName: string, serverName: string): string {
  const wrappedPrefix = `mcp_${serverName}_`;
  return toolName.startsWith(wrappedPrefix) ? toolName.slice(wrappedPrefix.length) : toolName;
}

function formatTransport(transport: string): string {
  if (transport === "streamableHttp") return "Streamable HTTP";
  if (transport === "stdio") return "STDIO";
  if (transport === "sse") return "SSE";
  return transport || "MCP";
}
