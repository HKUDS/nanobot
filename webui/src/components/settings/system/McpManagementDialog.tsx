import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { AppActionsIcon, Check, Eye, EyeOff, RefreshCw, RotateCcw, Server, Trash2 } from "@/icons";
import { ProxySettingsControl } from "@/components/settings/shared/ProxySettingsControl";
import { SettingsSaveButton } from "@/components/settings/shared/SettingsSaveButton";
import { SkeletonStatus } from "@/components/settings/shared/SkeletonStatus";
import { useUnsavedDialogGuard } from "@/components/settings/shared/useUnsavedDialogGuard";
import { AlertDialogAction, compactAlert } from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import { HoverHint } from "@/components/ui/hover-hint";
import { Input } from "@/components/ui/input";
import { LoadingRing } from "@/components/ui/loading-ring";
import { AnimatedPresencePanel, RollingNumber } from "@/components/ui/motion-primitives";
import { ToggleButtonSkeleton } from "@/components/ui/toggle-button";
import type { McpPresetAction, McpPresetInfo } from "@/lib/types";
import { cn } from "@/lib/utils";
import {
  APPS_DIALOG_FOOTER_CLASS, ActionIcon,
  AppConfirmation, AppsDialog, AppsInventory, ConfirmAppRemoval, DocsLink, InventoryPreview,
} from "./apps-dialog-primitives";
import { mcpActivity, mcpDescription } from "./systemSettingsHelpers";

export type McpManagementTab = "overview" | "tools" | "connection";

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

type PendingAction = "close" | "connect";
const ALL_TOOLS = ["*"];

function normalizeTools(tools: string[]) {
  return tools.includes("*") ? ALL_TOOLS : [...tools].sort((left, right) => left.localeCompare(right));
}

function useManagement({ preset, values, onToolsChange, onAction, actionKey, tab }: McpManagementDialogProps) {
  const activity = mcpActivity(actionKey, preset.name);
  const { busy } = activity;
  // Refreshes can clear names and descriptions independently. Keep the last inventory while inspecting.
  const inventory = useRef(preset.tool_names ?? []);
  const descriptionsRef = useRef(preset.tool_descriptions ?? {});
  if (preset.tool_names?.length) inventory.current = preset.tool_names;
  if (preset.tool_descriptions && Object.keys(preset.tool_descriptions).length) {
    descriptionsRef.current = preset.tool_descriptions;
  }
  const names = inventory.current;
  const descriptions = descriptionsRef.current;
  const entries = useMemo(() => names.map(name => ({ name, description: descriptions[name] ?? "" })), [names, descriptions]);
  const saved = preset.enabled_tools ?? ALL_TOOLS;
  const [draft, setDraft] = useState(saved);
  const [query, setQuery] = useState("");
  const all = draft.includes("*");
  const selected = new Set(all ? names : draft);
  const knownCount = preset.tool_count ?? names.length;
  const toggle = (name: string) => {
    const next = new Set(selected);
    if (next.has(name)) next.delete(name);
    else next.add(name);
    setDraft(next.size === names.length ? ALL_TOOLS : Array.from(next));
  };
  const requested = useRef(false);
  const inspect = useCallback(() => {
    requested.current = true;
    onAction("test", preset.name);
  }, [onAction, preset.name]);
  const configured = preset.installed && preset.configured;
  useEffect(() => {
    if (tab === "tools" && configured && !names.length && !busy && !preset.error && !requested.current) inspect();
  }, [busy, configured, inspect, names.length, preset.error, tab]);

  const prefix = `mcp_${preset.name}_`;
  return {
    preset, configured, activity, inspect, toggle, knownCount,
    savedProxy: preset.use_proxy ?? false,
    missing: preset.required_fields.filter(field => field.required && !field.configured && !values[field.name]?.trim())
      .map(field => field.label),
    savedCount: saved.includes("*") ? knownCount : saved.length,
    inventory: {
      entries, query, onQueryChange: setQuery, selected,
      count: all ? knownCount : selected.size,
      disabled: activity.tools,
      refreshing: activity.test,
      displayName: (name: string) => name.startsWith(prefix) ? name.slice(prefix.length) : name,
    },
    dirty: normalizeTools(saved).join("\n") !== normalizeTools(draft).join("\n"),
    reset: () => setDraft(saved),
    selectAll: (enabled: boolean) => setDraft(enabled ? ALL_TOOLS : []),
    save: () => onToolsChange(preset.name, draft),
  };
}

export function McpManagementDialog(props: McpManagementDialogProps) {
  const { preset, values, tab, onAction, onOpenChange, onTabChange } = props;
  const { t } = useTranslation();
  const scope = useManagement(props);
  const { activity, configured, savedProxy, missing, inventory: { entries } } = scope;
  const [pending, setPending] = useState<PendingAction | null>(null);
  const [saving, setSaving] = useState(false);
  const [removing, setRemoving] = useState(false);
  const [signingOut, setSigningOut] = useState(false);
  const description = mcpDescription(preset, t);
  const saveLabel = t("settings.mcp.applyChanges", "Save changes");

  const complete = (action: PendingAction) => {
    onOpenChange(false);
    if (action === "close") return;
    const { use_proxy, ...fields } = values;
    const connectionValues = preset.transport === "stdio" ? fields : {
      ...fields, use_proxy: configured ? String(savedProxy) : use_proxy ?? String(savedProxy),
    };
    if (preset.auth === "oauth") props.onOAuthConnect(preset.name, configured, connectionValues);
    else if (configured) onAction("reconnect", preset.name, fields);
    else onAction("enable", preset.name, connectionValues);
  };
  const connectionDirty = preset.required_fields.some(field => Boolean(values[field.name]?.trim()))
    || (!configured && preset.transport !== "stdio" && values.use_proxy !== undefined && values.use_proxy !== String(savedProxy));
  const discardConnection = () => {
    for (const field of preset.required_fields) {
      if (values[field.name]) props.onFieldChange(preset.name, field.name, "");
    }
    if (!configured && preset.transport !== "stdio" && values.use_proxy !== undefined && values.use_proxy !== String(savedProxy)) {
      props.onFieldChange(preset.name, "use_proxy", String(savedProxy));
    }
    complete("close");
  };
  const connectionGuard = useUnsavedDialogGuard({
    dirty: connectionDirty && !scope.dirty,
    busy: activity.busy,
    onDiscard: discardConnection,
  });
  const request = (action: PendingAction) => {
    if (action === "close" && activity.tools) return;
    if (action === "connect" && (activity.busy || !preset.install_supported || (!configured && missing.length))) return;
    if (scope.dirty && !activity.tools) setPending(action);
    else if (action === "close" && connectionDirty) connectionGuard.requestDismiss();
    else complete(action);
  };
  const guardDismiss = (event: { preventDefault: () => void }) => {
    if (activity.tools || pending !== null || removing || signingOut) {
      event.preventDefault();
      return;
    }
    if (scope.dirty) {
      event.preventDefault();
      setPending("close");
      return;
    }
    connectionGuard.guardEvent(event);
  };
  const resume = (proceed: boolean) => {
    setPending(null);
    if (pending && proceed) complete(pending);
  };
  const saveAndContinue = async () => {
    setSaving(true);
    try {
      resume(await scope.save() !== false);
    } finally {
      setSaving(false);
    }
  };
  const footer = (
    <AnimatedPresencePanel open={scope.dirty} className="shrink-0">
      <div className={APPS_DIALOG_FOOTER_CLASS}>
        <span className="inline-flex min-w-0 items-center gap-2 text-[12.5px] font-medium text-muted-foreground">
          <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-blue-500 dark:bg-blue-400" aria-hidden />
          <span className="truncate">{t("settings.status.unsaved", "Unsaved changes.")}</span>
        </span>
        <div className="flex shrink-0 items-center gap-1.5">
          <Button
            type="button" size="sm" variant="ghost"
            disabled={activity.tools}
            onClick={scope.reset}
            className="h-8 rounded-full px-3 text-[12.5px] font-medium text-muted-foreground hover:text-foreground"
          >
            {t("settings.actions.cancel", "Cancel")}
          </Button>
          <Button
            type="button"
            disabled={activity.tools || !entries.length}
            onClick={() => void scope.save()}
            className="h-8 rounded-full ps-3 pe-3.5 text-[12.5px] font-semibold"
          >
            <ActionIcon busy={activity.tools} icon={Check} />
            {saveLabel}
          </Button>
        </div>
      </div>
    </AnimatedPresencePanel>
  );
  return <>
    <AppsDialog<McpManagementTab>
      open
      icon={props.icon}
      statusLabel={props.statusLabel}
      statusTone={props.statusTone}
      tab={tab}
      onTabChange={onTabChange}
      onOpenChange={open => open ? onOpenChange(true) : request("close")}
      onEscapeKeyDown={guardDismiss}
      onPointerDownOutside={guardDismiss}
      title={preset.display_name}
      description={description}
      tabs={[
        { value: "overview", label: t("settings.mcp.overviewTab", "Overview") },
        { value: "tools", label: t("settings.mcp.toolScope", "Tools"), count: scope.knownCount },
        { value: "connection", label: t("settings.mcp.connectionTab", "Connection") },
      ]}
      tabsLabel={t("settings.mcp.manageTabs", "MCP management sections")}
      pinned={tab === "tools" && (entries.length > 0 || activity.test)}
      footer={footer}
    >
      {tab === "overview" ? (
        <OverviewPanel scope={scope} description={description} onViewAll={() => onTabChange("tools")} />
      ) : tab === "tools" ? (
        <ToolsPanel scope={scope} onConnect={() => onTabChange("connection")} />
      ) : (
        <ConnectionPanel dialog={props} scope={scope} onConnect={() => request("connect")} onRemove={() => setRemoving(true)} onSignOut={() => setSigningOut(true)} />
      )}
    </AppsDialog>
    <AppConfirmation open={pending !== null} saving={saving} onCancel={() => setPending(null)}
      title={t("settings.mcp.unsavedToolsTitle", "Unsaved tool changes")}
      description={t("settings.mcp.unsavedToolsDescription")}>
      <Button type="button" variant="ghost" className="text-destructive hover:text-destructive" disabled={saving} onClick={() => {
        scope.reset();
        resume(true);
      }}>
        {t("settings.runtimeConfig.discard", "Discard")}
      </Button>
      <Button type="button" disabled={saving || !entries.length} onClick={saveAndContinue}>
        {saving && <LoadingRing className="mr-1.5 h-3.5 w-3.5" />}
        {saving ? t("settings.actions.saving", "Saving") : saveLabel}
      </Button>
    </AppConfirmation>
    <ConfirmAppRemoval
      open={removing}
      name={preset.display_name}
      onCancel={() => setRemoving(false)}
      onConfirm={() => {
        setRemoving(false);
        onOpenChange(false);
        onAction("remove", preset.name);
      }}
    />
    <AppConfirmation
      open={signingOut && configured}
      title={t("settings.oauth.signOutConfirmTitle", { provider: preset.display_name })}
      description={t("settings.mcp.signOutConfirmDescription", { name: preset.display_name })}
      onCancel={() => setSigningOut(false)}
    >
      <AlertDialogAction
        className={compactAlert.destructive}
        onClick={() => {
          setSigningOut(false);
          onAction("sign_out", preset.name);
        }}
      >
        {t("settings.oauth.signOut", "Sign out")}
      </AlertDialogAction>
    </AppConfirmation>
    {connectionGuard.confirmation}
  </>;
}

function formatTransport(transport: string) {
  if (transport === "streamableHttp") return "Streamable HTTP";
  if (transport === "stdio" || transport === "sse") return transport.toUpperCase();
  return transport || "MCP";
}

type ManagementScope = ReturnType<typeof useManagement>;
type SetupPanelProps = { scope: ManagementScope; onConnect: () => void };

function OverviewPanel({ description, onViewAll, scope }: { description: string; onViewAll: () => void; scope: ManagementScope }) {
  const { t } = useTranslation();
  const { preset, knownCount, savedCount, inventory, dirty } = scope;
  const preview = inventory.entries.slice(0, 4).map(({ name }) => name);
  const toolsLabel = (
    <span className="flex flex-wrap items-baseline gap-x-2">
      {t("settings.mcp.toolPreview", "Tools")}
      {knownCount > 0 && (savedCount !== knownCount || dirty) && (
        <RollingNumber className="text-ui-label font-normal text-muted-foreground" numericValue={savedCount}
          value={t("settings.mcp.selectedCount", { count: savedCount, defaultValue: "{{count}} enabled" })} />
      )}
    </span>
  );
  return (
    <div className="space-y-3">
      <p className="max-w-[62ch] select-text text-sm leading-relaxed [overflow-wrap:anywhere]">{description}</p>
      <div className="flex flex-wrap items-center justify-between gap-x-2 text-ui-label text-muted-foreground">
        <dl className="flex flex-wrap gap-x-2">
          <dt>{t("settings.mcp.transportLabel", "Transport")}</dt>
          <dd className="font-medium text-foreground">{formatTransport(preset.transport)}</dd>
        </dl>
        <DocsLink url={preset.docs_url} compact />
      </div>
      <InventoryPreview label={toolsLabel} names={preview} count={knownCount} toolName={inventory.displayName} onViewAll={onViewAll} />
    </div>
  );
}

function ToolsPanel({ scope, onConnect }: SetupPanelProps) {
  const { t } = useTranslation();
  const { preset, configured, activity, inspect, inventory } = scope;
  const { entries, count } = inventory;
  const reload = t("settings.mcp.reloadTools", "Refresh tools");
  const all = t("settings.mcp.allTools", "Enable all");
  const none = t("settings.mcp.noTools", "Disable all");
  const empty = !entries.length && (activity.test ? (
    <SkeletonStatus label={t("settings.mcp.loadingTools", "Loading tools…")} className="flex flex-col gap-1.5">
      <div className="flex shrink-0 items-center gap-2">
        <div className="h-9 min-w-0 flex-1 rounded-full bg-muted-foreground/20" />
        {configured && <div className="size-9 [@media(pointer:coarse)]:min-w-11 shrink-0 rounded-full bg-muted-foreground/20" />}
      </div>
      <div className="overflow-hidden">
        <div className="flex h-10 items-center justify-between border-b border-border/55">
          <div className="h-3 w-16 rounded bg-muted-foreground/20" />
          <div className="h-3 w-28 rounded bg-muted-foreground/20" />
        </div>
        {Array.from({ length: 6 }, (_, index) => (
          <div key={index} className="border-b border-border/45 last:border-0">
            <div className="flex min-h-[52px] items-center justify-between gap-3">
              <div className={cn("h-3.5 max-w-[68%] rounded bg-muted-foreground/20", index % 2 ? "w-40" : "w-32")} />
              <ToggleButtonSkeleton />
            </div>
          </div>
        ))}
      </div>
    </SkeletonStatus>
  ) : (
    <div className={cn(
      "flex flex-col gap-3 rounded-floating border px-4 py-4 shadow-[0_1px_3px_hsl(var(--foreground)/0.04)] sm:flex-row sm:items-center sm:justify-between",
      preset.error ? "border-destructive/25 bg-destructive/[0.06]"
        : "border-foreground/[0.08] bg-background/85 dark:border-white/[0.09] dark:bg-card/55",
    )}>
      <div className="flex min-w-0 items-center gap-3">
        <div className="grid h-9 w-9 shrink-0 place-items-center rounded-full bg-foreground/[0.05] text-muted-foreground dark:bg-white/[0.07]">
          <AppActionsIcon className="h-4 w-4" aria-hidden />
        </div>
        <p role={preset.error ? "alert" : undefined}
          className={cn("min-w-0 text-[13.5px] font-medium", preset.error ? "text-destructive" : "text-foreground")}>
          {preset.error || t("settings.mcp.noToolsAvailable", "No tools available")}
        </p>
      </div>
      <Button type="button" size="sm" variant="outline"
        onClick={configured ? inspect : onConnect} className="h-9 shrink-0 rounded-full px-4 text-[13px] font-semibold">
        <ActionIcon busy={false} icon={configured ? RotateCcw : Server} />
        {configured ? reload : t("settings.mcp.setup", "Connect")}
      </Button>
    </div>
  ));
  const selectButton = (enable: boolean) => (
    <Button
      type="button" size="sm" variant="ghost"
      disabled={activity.tools || (enable ? count >= entries.length : count === 0)}
      onClick={() => scope.selectAll(enable)}
      className="rounded-full px-2 text-ui-label text-foreground/85 disabled:text-muted-foreground"
    >
      {enable ? all : none}
    </Button>
  );
  return (
    <AppsInventory
      kind="tools"
      {...inventory}
      empty={empty}
      refresh={configured && (
        <HoverHint content={reload}>
          <Button
            type="button" size="icon" variant="ghost"
            disabled={activity.tools || activity.test}
            aria-label={reload}
            onClick={inspect}
            className="shrink-0 rounded-full text-muted-foreground"
          >
            {activity.test ? <LoadingRing className="size-4" /> : <RefreshCw className="size-4" aria-hidden />}
          </Button>
        </HoverHint>
      )}
      actions={(
        <div className="ms-auto flex flex-wrap items-center justify-end">
          {selectButton(true)}
          {selectButton(false)}
        </div>
      )}
      toggle={scope.toggle}
    />
  );
}

function ConnectionPanel({ dialog, scope, onConnect, onRemove, onSignOut }: SetupPanelProps & {
  dialog: McpManagementDialogProps;
  onRemove: () => void;
  onSignOut: () => void;
}) {
  const { t } = useTranslation();
  const { activity, configured, savedProxy, missing, preset } = scope;
  const { values, onConfigureProxy, onAction, onFieldChange } = dialog;
  const { busy } = activity;
  const [visible, setVisible] = useState<Record<string, boolean>>({});
  const fields = preset.required_fields;
  const credentialsLabel = t("settings.mcp.credentials", "Credentials");
  const oauth = preset.auth === "oauth";
  const remote = preset.transport !== "stdio";
  const checkedProxy = (!configured || activity.proxy) && values.use_proxy !== undefined
    ? values.use_proxy === "true" : savedProxy;
  const changeProxy = (checked: boolean) => {
    onFieldChange(preset.name, "use_proxy", String(checked));
    if (configured) onAction("proxy", preset.name, { use_proxy: String(checked) });
  };
  const hasEdits = fields.some(field => values[field.name]?.trim());
  const removable = preset.installed && preset.enabled === undefined;
  return (
    <div className="space-y-3">
      <section aria-labelledby={`mcp-connection-${preset.name}`}>
        <div className="flex flex-wrap items-center justify-between gap-x-2 text-ui-label">
          <h3 id={`mcp-connection-${preset.name}`} className="text-ui font-semibold">
            {t("settings.mcp.connectionDetails", "Connection details")}
          </h3>
          <DocsLink url={preset.docs_url} compact />
        </div>
        <dl className="mt-1 divide-y divide-border/45 text-ui [&>div:last-child]:pb-0">
          {preset.connection_summary && (
            <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1 py-3">
              <dt className="text-muted-foreground">
                {remote ? t("settings.mcp.endpointLabel", "Endpoint") : t("settings.mcp.command", "Command")}
              </dt>
              <dd className="min-w-0 select-text [overflow-wrap:anywhere]"><code className="font-mono">{preset.connection_summary}</code></dd>
            </div>
          )}
          <div className="flex flex-wrap items-baseline justify-between gap-x-4 py-3">
            <dt className="text-muted-foreground">{t("settings.mcp.transportLabel", "Transport")}</dt>
            <dd>{formatTransport(preset.transport)}</dd>
          </div>
          {oauth && (
            <div className="flex min-h-11 flex-wrap items-center justify-between gap-x-4 py-1.5">
              <dt className="text-muted-foreground">{t("settings.mcp.authentication", "Authentication")}</dt>
              <dd className="flex items-center gap-1.5">
                OAuth
                {configured && (
                  <Button type="button" size="sm" variant="ghost" disabled={busy}
                    onClick={onSignOut} className="h-8 rounded-full px-3 text-ui-label font-semibold">
                    {t("settings.oauth.signOut", "Sign out")}
                  </Button>
                )}
              </dd>
            </div>
          )}
        </dl>
      </section>
      {preset.error && <p role="alert" className="text-ui-label text-destructive [overflow-wrap:anywhere]">{preset.error}</p>}
      {remote && (
        <div className="flex items-center gap-3 border-t border-border/45 pt-3">
          <ProxySettingsControl className="min-w-0 flex-1" checked={checkedProxy} disabled={busy}
            onChange={changeProxy} onConfigure={onConfigureProxy} />
          {configured && preset.proxy_apply_status === "failed" && !onConfigureProxy && (
            <Button type="button" size="sm" variant="outline" disabled={busy} onClick={() => changeProxy(savedProxy)}>
              {t("common.retry")}
            </Button>
          )}
        </div>
      )}
      {fields.length > 0 && (
        <section className="border-t border-border/45 pt-3">
          <h3 className="text-ui font-semibold">{credentialsLabel}</h3>
          <div className="mt-3 grid gap-3">
            {fields.map(field => {
              const { name, secret } = field;
              const inputId = `mcp-manage-${preset.name}-${name}`;
              const VisibilityIcon = visible[name] ? EyeOff : Eye;
              return (
                <div key={name} className="min-w-0">
                  <div className="mb-1.5 flex items-center gap-2 text-[12.5px] font-medium text-muted-foreground">
                    <label htmlFor={inputId}>{field.label}</label>
                    <span className={cn("font-normal", field.configured ? "text-emerald-600 dark:text-emerald-300" : "text-muted-foreground/80")}>
                      {field.configured ? t("settings.mcp.configured", "Configured") : t("settings.values.notConfigured", "Not configured")}
                    </span>
                  </div>
                  <div className="relative">
                    <Input
                      id={inputId}
                      type={secret && !visible[name] ? "password" : "text"}
                      value={values[name] ?? ""}
                      onChange={event => onFieldChange(preset.name, name, event.target.value)}
                      placeholder={field.configured ? t("settings.mcp.keepExisting", "Leave blank to keep the current value") : field.placeholder}
                      className={cn("h-10 rounded-full bg-muted/35 text-[12.5px]", secret && "ps-4 pe-11")}
                    />
                    {secret && (
                      <Button
                        type="button" variant="ghost" size="icon"
                        onClick={() => setVisible(prev => ({ ...prev, [name]: !prev[name] }))}
                        aria-label={t(visible[name] ? "settings.channels.hideSecret" : "settings.channels.showSecret")}
                        className="absolute end-1.5 top-1/2 h-7 w-7 -translate-y-1/2 rounded-full text-muted-foreground hover:text-foreground"
                      >
                        <VisibilityIcon className="h-3.5 w-3.5" aria-hidden />
                      </Button>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        </section>
      )}
      {(removable || preset.install_supported) && (
        <div className="flex flex-wrap items-center justify-end gap-2 border-t border-border/55 pt-3">
          {removable && (
            <Button type="button" size="sm" variant="ghost" disabled={busy} onClick={onRemove}
              className="me-auto h-9 rounded-full px-2 text-ui-label font-semibold text-destructive hover:bg-destructive/10 hover:text-destructive">
              <ActionIcon busy={activity.remove} icon={Trash2} />
              {t("settings.mcp.dangerZone", "Remove connection")}
            </Button>
          )}
          {preset.install_supported && (configured ? (
            <Button type="button" size="sm" variant={hasEdits ? "default" : "outline"} disabled={busy} onClick={onConnect}
              className="h-9 rounded-full px-3 text-ui-label font-semibold">
              <ActionIcon busy={activity.connect} icon={hasEdits ? Check : RotateCcw} />
              {hasEdits ? t("settings.mcp.saveAndReconnect", "Save & reconnect") : t("settings.mcp.reconnect", "Reconnect")}
            </Button>
          ) : (
            <SettingsSaveButton
              disabled={busy}
              onSave={onConnect}
              reason={missing.length > 0 && t("common.enterField", { field: missing.join(", "), defaultValue: "Enter {{field}}." })}
              className="h-9 rounded-full ps-3.5 pe-4 text-ui font-semibold"
            >
              <ActionIcon busy={activity.connect} icon={Server} />
              {t("settings.mcp.setup", "Connect")}
            </SettingsSaveButton>
          ))}
        </div>
      )}
    </div>
  );
}
