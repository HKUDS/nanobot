import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { AppActionsIcon, Check, Eye, EyeOff, RotateCcw, Server, Trash2 } from "@/icons";
import { ProxySettingsControl } from "@/components/settings/shared/ProxySettingsControl";
import { SettingsSaveButton } from "@/components/settings/shared/SettingsSaveButton";
import { SkeletonStatus } from "@/components/settings/shared/SkeletonStatus";
import { Button } from "@/components/ui/button";
import { HoverHint } from "@/components/ui/hover-hint";
import { Input } from "@/components/ui/input";
import { LoadingRing } from "@/components/ui/loading-ring";
import { AnimatedPresencePanel, RollingNumber } from "@/components/ui/motion-primitives";
import type { McpPresetAction, McpPresetInfo } from "@/lib/types";
import { cn } from "@/lib/utils";
import {
  APPS_DIALOG_CARD_CLASS, APPS_DIALOG_FOOTER_CLASS, ActionIcon,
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
  const request = (action: PendingAction) => {
    if (action === "connect" && (activity.busy || !preset.install_supported || (!configured && missing.length))) return;
    if (scope.dirty && !activity.tools) setPending(action);
    else complete(action);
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
        <OverviewPanel scope={scope} description={description} statusLabel={props.statusLabel} />
      ) : tab === "tools" ? (
        <ToolsPanel scope={scope} onConnect={() => onTabChange("connection")} />
      ) : (
        <ConnectionPanel dialog={props} scope={scope} onConnect={() => request("connect")} onRemove={() => setRemoving(true)} />
      )}
    </AppsDialog>
    <AppConfirmation open={pending !== null} saving={saving} onCancel={() => setPending(null)}
      title={t("settings.mcp.unsavedToolsTitle", "Unsaved tool changes")}
      description={t("settings.mcp.unsavedToolsDescription",
        "You have unsaved changes to enabled tools. Save them before continuing or discard them?")}>
      <Button type="button" variant="outline" disabled={saving} onClick={() => {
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
  </>;
}

function formatTransport(transport: string) {
  if (transport === "streamableHttp") return "Streamable HTTP";
  if (transport === "stdio" || transport === "sse") return transport.toUpperCase();
  return transport || "MCP";
}

type ManagementScope = ReturnType<typeof useManagement>;
type SetupPanelProps = { scope: ManagementScope; onConnect: () => void };

function OverviewPanel({ description, statusLabel, scope }: { description: string; statusLabel: string; scope: ManagementScope }) {
  const { t } = useTranslation();
  const { preset, knownCount, savedCount, inventory } = scope;
  const preview = (preset.tool_names ?? []).slice(0, 4);
  const metrics: [string, ReactNode][] = [
    [t("settings.mcp.statusLabel", "Status"), statusLabel],
    [t("settings.mcp.transportLabel", "Transport"), formatTransport(preset.transport)],
  ];
  if (knownCount) metrics.push([t("settings.mcp.toolScope", "Tools"), <><RollingNumber value={savedCount} /> / {knownCount}</>]);
  return (
    <div className="space-y-4">
      <section className="rounded-floating border border-border/55 px-4 py-3.5">
        <h3 className="text-[13px] font-semibold text-foreground">{t("settings.mcp.about", "About this MCP")}</h3>
        <p className="mt-1.5 max-w-[62ch] text-[14px] leading-6 text-muted-foreground">{description}</p>
        <DocsLink url={preset.docs_url} />
      </section>
      <dl className={cn("grid grid-cols-1 gap-2.5", knownCount ? "sm:grid-cols-3" : "sm:grid-cols-2")}>
        {metrics.map(([label, value]) => (
          <div key={label} className="min-w-0 rounded-control bg-muted/45 px-3.5 py-3">
            <dt className="text-[12px] font-medium text-muted-foreground">{label}</dt>
            <dd className="mt-1 truncate text-[14px] font-semibold text-foreground">{value}</dd>
          </div>
        ))}
      </dl>
      <InventoryPreview label={t("settings.mcp.toolPreview", "Tools")} names={preview}
        count={knownCount} displayName={inventory.displayName} />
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
    <SkeletonStatus label={t("settings.mcp.loadingTools", "Loading tools…")} className="flex flex-col gap-3">
      <div className="flex shrink-0 items-center gap-2">
        <div className="h-9 min-w-0 flex-1 rounded-control bg-muted-foreground/20" />
        {configured && <div className="h-9 w-9 shrink-0 rounded-control bg-muted-foreground/20" />}
      </div>
      <div className={cn(APPS_DIALOG_CARD_CLASS, "overflow-hidden")}>
        <div className="flex items-center justify-between gap-2 border-b border-foreground/[0.06] bg-foreground/[0.02] px-3.5 py-2 dark:border-white/[0.07] dark:bg-white/[0.02]">
          <div className="relative text-[12.5px] font-medium tabular-nums">
            <span className="invisible">{t("settings.mcp.selectedCount", "{{count}} enabled").replace("{{count}}", String(count))}</span>
            <div className="absolute inset-x-0 top-1/2 h-3 -translate-y-1/2 rounded bg-muted-foreground/20" />
          </div>
          <div className="flex items-center gap-1">
            {[all, none].map(label => (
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
      className={cn(
        "h-7 rounded-full px-2.5 text-[12px] font-medium hover:bg-foreground/[0.06] hover:text-foreground disabled:opacity-35 dark:hover:bg-white/[0.08]",
        enable ? "text-foreground/80" : "text-muted-foreground",
      )}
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
            type="button" size="icon" variant="outline"
            disabled={activity.tools || activity.test}
            aria-label={reload}
            onClick={inspect}
            className="h-9 w-9 shrink-0 rounded-control border-foreground/[0.09] bg-background/85 text-muted-foreground hover:bg-background hover:text-foreground dark:border-white/[0.1] dark:bg-background/45 dark:hover:bg-background/70"
          >
            {activity.test ? <LoadingRing className="h-3.5 w-3.5" /> : <RotateCcw className="h-3.5 w-3.5" aria-hidden />}
          </Button>
        </HoverHint>
      )}
      actions={(
        <div className="flex shrink-0 items-center gap-1">
          {selectButton(true)}
          <span className="h-3 w-px bg-foreground/10 dark:bg-white/10" aria-hidden />
          {selectButton(false)}
        </div>
      )}
      toggle={(name, label) => {
        const selected = inventory.selected.has(name);
        return (
          <span className="relative inline-flex h-[18px] w-8 shrink-0 items-center">
            <input
              type="checkbox"
              aria-label={label}
              checked={selected}
              disabled={activity.tools}
              onChange={() => scope.toggle(name)}
              className="peer sr-only"
            />
            <span aria-hidden className={cn(
              "glass-tint pointer-events-none relative inline-flex h-[18px] w-8 items-center rounded-full p-0.5 peer-focus-visible:ring-2 peer-focus-visible:ring-ring transition-colors duration-200 ease-out motion-reduce:transition-none",
              selected ? "bg-foreground/85 dark:bg-foreground/90"
                : "bg-foreground/15 group-hover:bg-foreground/25 dark:bg-white/15 dark:group-hover:bg-white/25",
            )}>
              <span className={cn(
                "glass-tint h-3.5 w-3.5 rounded-full bg-background transition-transform duration-200 [transition-timing-function:cubic-bezier(0.34,1.56,0.64,1)] motion-reduce:transition-none",
                selected ? "translate-x-3.5" : "translate-x-0",
              )} />
            </span>
          </span>
        );
      }}
    />
  );
}

function ConnectionPanel({ dialog, scope, onConnect, onRemove }: SetupPanelProps & {
  dialog: McpManagementDialogProps;
  onRemove: () => void;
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
  const reconnect = (save: boolean) => configured && preset.install_supported && (
    <Button
      type="button" size="sm" variant={save ? "default" : "outline"}
      disabled={busy}
      onClick={onConnect}
      className={cn("h-8 rounded-full ps-3 pe-3.5 text-[12.5px] font-semibold", !save && "bg-background")}
    >
      <ActionIcon busy={activity.connect} icon={save ? Check : RotateCcw} />
      {save ? t("settings.mcp.saveAndReconnect", "Save & reconnect") : t("settings.mcp.reconnect", "Reconnect")}
    </Button>
  );
  return (
    <div className="space-y-5">
      <section aria-labelledby={`mcp-connection-${preset.name}`}>
        <h3 id={`mcp-connection-${preset.name}`} className="sr-only">
          {t("settings.mcp.connectionDetails", "Connection details")}
        </h3>
        <div className="rounded-floating bg-muted/40 px-4 py-3.5">
          {preset.connection_summary && (
            <div className="min-w-0">
              <p className="text-[12.5px] font-medium text-muted-foreground">
                {remote ? t("settings.mcp.endpointLabel", "Endpoint") : t("settings.mcp.command", "Command")}
              </p>
              <code className="mt-1 block break-all text-[12.5px] leading-5 text-foreground">{preset.connection_summary}</code>
            </div>
          )}
          <div className={cn(
            "flex flex-wrap items-center gap-x-2 gap-y-1 text-[12.5px] text-muted-foreground",
            preset.connection_summary && "mt-3 border-t border-border/45 pt-3",
          )}>
            <span>{formatTransport(preset.transport)}</span>
            <span>{oauth ? "OAuth" : fields.length ? credentialsLabel : t("settings.mcp.none", "None")}</span>
            <div className="ml-auto flex flex-wrap items-center justify-end gap-1.5">
              <DocsLink url={preset.docs_url} compact />
              {configured && oauth && (
                <Button type="button" size="sm" variant="ghost" disabled={busy}
                  onClick={() => onAction("sign_out", preset.name)} className="h-8 rounded-full px-3 text-[12.5px] font-semibold">
                  {t("settings.oauth.signOut", "Sign out")}
                </Button>
              )}
              {reconnect(false)}
            </div>
          </div>
        </div>
      </section>
      {preset.error && <p role="alert" className="text-[12.5px] leading-5 text-destructive">{preset.error}</p>}
      {remote && (
        <div className="flex items-center gap-3 rounded-control bg-muted/40 px-4 py-3.5">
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
        <section>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h3 className="text-[13px] font-semibold text-foreground">{credentialsLabel}</h3>
            {fields.some(field => values[field.name]?.trim()) && reconnect(true)}
          </div>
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
      {!configured && preset.install_supported && (
        <div className="flex flex-wrap items-center justify-end gap-2">
          <SettingsSaveButton
            disabled={busy}
            onSave={onConnect}
            reason={missing.length > 0 && t("common.enterField", { field: missing.join(", "), defaultValue: "Enter {{field}}." })}
            className="h-9 rounded-full ps-3.5 pe-4 text-[13px] font-semibold"
          >
            <ActionIcon busy={activity.connect} icon={Server} />
            {t("settings.mcp.setup", "Connect")}
          </SettingsSaveButton>
        </div>
      )}
      {preset.installed && preset.enabled === undefined && (
        <section className="pt-1">
          <Button
            type="button" size="sm" variant="ghost"
            disabled={busy}
            onClick={onRemove}
            className="h-9 rounded-full ps-3.5 pe-4 text-[12.5px] font-semibold text-destructive hover:bg-destructive/10 hover:text-destructive"
          >
            <ActionIcon busy={activity.remove} icon={Trash2} />
            {t("settings.mcp.dangerZone", "Remove connection")}
          </Button>
        </section>
      )}
    </div>
  );
}
