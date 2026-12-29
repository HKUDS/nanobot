import { useCallback, useEffect, useMemo, useRef, useState, type ComponentProps, type ReactNode, useId } from "react";
import { ChevronLeft, FolderOpen, RefreshCw, RotateCcw } from "@/icons";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogLayoutContext, DialogTitle, DialogClose, DialogTrigger } from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { useAutomationDeletion } from "@/components/AutomationDeletion";
import { PersistentToast, ToastViewport, useToast } from "@/components/ui/toast";
import { SegmentedControl } from "@/components/ui/segmented-control";
import { Scrollbar } from "@/components/ui/scrollbar";
import { useSettledSearch } from "@/components/ui/search";
import { imageInputPresetFromFocus, isAppsSection, sectionGroup, type AppsSectionKey, type SettingsExitGuard, type SettingsFocusTarget, type SettingsSectionKey, isCapabilitySection } from "./contracts";
import { SettingsFeature } from "./shared/SettingsFeature";
import { SkillsCatalogPage, useSkillsCatalogSearch } from "./SkillsCatalogSettings";
import { CatalogSearch, CatalogSectionTransitionContext } from "./shared/CatalogToolbar";
import { ImageGenerationSettings } from "./capabilities/ImageGenerationSettings";
import { AdvancedSettings } from "./capabilities/SecuritySettings";
import { TranscriptionSettings } from "./capabilities/TranscriptionSettings";
import { WebSettings } from "./capabilities/WebSettings";
import { ModelPresetDeleteDialog, ModelsSettings } from "./models/ModelsSettings";
import { ProviderOAuthLoginDialog, ProvidersSettings, type ProviderSettingsEntry } from "./models/ProviderSettings";
import { AboutSettings, AppearanceSettings, OverviewSettings } from "./overview/OverviewSettings";
import { TokenUsageOverview } from "./TokenUsageOverview";
import { TokenUsagePage } from "./TokenUsagePage";
import { NotificationSettings } from "./notifications/NotificationSettings";
import { standaloneSectionTitle, SettingsSidebar } from "./SettingsSidebar";
import { buildSettingsSearchItems, type SettingsSearchDestination } from "./settings-search-index";
import { clearSettingsSearchHighlight, revealSettingsSearchTarget } from "./settings-search-reveal";
import { NanobotFeatureInstallDialog, SettingsGroup, SettingsRow, SettingsSectionTitle, RestartRequiredNotice, StatusPill, ReadOnlyRow } from "./shared/SettingsControls";
import { AppsCatalogPage } from "./system/AppsSettings";
import { AutomationEditDialog, AutomationsSettings } from "./system/AutomationsSettings";
import { ChannelsSettings } from "./system/ChannelsSettings";
import { type RuntimeConfigPage, RUNTIME_CONFIG_FIELDS, RUNTIME_CONFIG_GROUPS, LANGFUSE_TRACING_FIELD } from "./system/runtime-config-fields";
import { RuntimeConfigSettings } from "./system/RuntimeConfigSettings";
import type { SettingsController } from "./useSettingsController";
import i18n from "@/i18n";
import { isManagedDesktopWindow, getRuntimeHost, isNativeRuntime } from "@/lib/runtime";
import { useClient } from "@/providers/ClientProvider";
import { useMediaQuery } from "@/hooks/useMediaQuery";
import type { ThemePreference } from "@/hooks/useTheme";
import type { SessionAutomationJob, SkillSummary, SettingsPayload } from "@/lib/types";
import { cn } from "@/lib/utils";
import { useTranslation } from "react-i18next";
import { AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle, compactAlert } from "@/components/ui/alert-dialog";
import { useToastAttempt } from "@/hooks/useToastAttempt";
import { stopGatewayInstance } from "@/lib/api";
import { AboutSettingsLayout } from "./overview/AboutSettingsView";
import { bar, block, SkeletonStatus } from "./shared/SkeletonStatus";
import { TokenUsageStudioSkeletonContent } from "./TokenUsageSkeleton";
import { ToggleButtonSkeleton, ToggleButton } from "@/components/ui/toggle-button";
import { SettingsHint } from "./shared/SettingsHint";
import { SharedProxyEditor } from "./shared/SharedProxyEditor";
import { useEditor } from "./shared/useEditor";
import { DirectoryPicker } from "@/components/thread/WorkspaceControls";
import { LoadingRing } from "@/components/ui/loading-ring";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { useWorkspaceBrowser } from "@/hooks/useWorkspaceBrowser";
import { BlurMorph } from "@/components/ui/motion-primitives";
import { copyTextToClipboard } from "@/lib/clipboard";
import { SystemSettingsScope, useSettingsError } from "./system/SystemSettingsFeedback";
import { getNanobotFeatureErrorOwner } from "./system/systemSettingsHelpers";
type HostAction = "logs" | "diagnostics";
function RuntimeSettings({ controller, settings, onRestart, isRestarting, requiresRestartPending }: {
  controller: SettingsController; settings: SettingsPayload; onRestart?: () => void;
  isRestarting?: boolean; requiresRestartPending: boolean;
}) {
  const { runtimeConfigState: runtimeConfig, featureCatalog, systemState, systemActions } = controller;
  const { nanobotFeaturesLoading: capabilitiesLoading, nanobotFeatureAction: capabilityAction,
    nanobotFeaturesError: capabilityError } = systemState;
  const langfuseFeature = featureCatalog.find(f => f.name === "langfuse");
  const { t } = useTranslation();
  const showToast = useToast();
  const surface = settings.surface ?? settings.runtime_surface;
  const capabilities = settings.runtime_capabilities;
  const native = isNativeRuntime(surface);
  const host = getRuntimeHost(surface, capabilities);
  const beginHostAction = useToastAttempt(
    `${surface}:${capabilities?.can_open_logs}:${capabilities?.can_export_diagnostics}`,
  );
  const [hostBusy, setHostBusy] = useState<HostAction | null>(null);
  const engineState = isRestarting ? t("settings.values.restartingEngine", "Restarting")
    : settings.apply_state?.status === "pending"
      ? t("settings.values.pending", "Pending") : t("settings.values.ready", "Ready");
  const restartLabel = isRestarting
    ? native ? t("app.system.restartingEngine", "Restarting engine...") : t("app.system.restarting")
    : native ? t("app.system.restartEngine", "Restart engine") : t("app.system.restart");
  const installing = capabilityAction === "enable:langfuse";
  const requested = useRef(false);
  if (capabilityAction || !capabilityError) requested.current = installing;
  const install = useCallback(() => {
    requested.current = true;
    void systemActions.installCapabilities(["langfuse"]);
  }, [systemActions]);
  const owner = getNanobotFeatureErrorOwner();
  const ownsError = owner === "langfuse" || (owner === null && requested.current);
  useSettingsError("runtime:langfuse:install", ownsError ? capabilityError : null, install);
  useSettingsError("runtime:observability", runtimeConfig.errors.observability);
  const configured = settings.observability?.configured;
  const langfuse = capabilitiesLoading ? "loading"
    : langfuseFeature?.installed ? (configured ? "configured" : "needs-setup")
    : installing ? "installing" : "install";
  const copyPath = async (path: string) => {
    const copied = await copyTextToClipboard(path);
    showToast?.({
      tone: copied ? "success" : "error", dedupeKey: "settings:runtime:diagnostics:copy",
      message: copied ? t("fileActions.copied", "Copied") : t("fileActions.failed", "Could not copy. Please try again."),
      action: copied ? undefined : { label: t("common.retry"), run: () => void copyPath(path) },
    });
  };
  const runHostAction = async (target: HostAction) => {
    const attempt = beginHostAction();
    const logs = target === "logs";
    const action = logs ? host.openLogs : host.exportDiagnostics;
    const dedupeKey = `settings:runtime:${target}`;
    if (!action) {
      return attempt.show?.({
        tone: "error", dedupeKey,
        message: t("settings.status.hostApiUnavailable", "These actions are only available in the desktop app."),
      });
    }
    setHostBusy(target);
    try {
      const result = await action();
      if (!attempt.current()) return;
      const path = logs ? "" : String(result ?? "").trim();
      attempt.show?.({
        tone: "success", dedupeKey,
        message: logs ? t("settings.status.logsOpened", "Opened logs folder.")
          : t("settings.status.diagnosticsExported", { path, defaultValue: "Diagnostics exported to {{path}}." }),
        action: path ? { label: t("settings.actions.copyPath", "Copy path"), run: () => void copyPath(path) } : undefined,
      });
    } catch {
      attempt.show?.({
        tone: "error", dedupeKey,
        message: logs ? t("settings.status.logsOpenFailed", "Could not open logs folder.")
          : t("settings.status.diagnosticsExportFailed", "Could not export diagnostics."),
        action: { label: t("common.retry"), run: () => void runHostAction(target) },
      });
    } finally { setHostBusy(null); }
  };
  const sec = (title: string, children: ReactNode) => <section><SettingsSectionTitle>{title}</SettingsSectionTitle><SettingsGroup>{children}</SettingsGroup></section>;
  const hostRow = (target: HostAction, title: string, idle: string, pending: string) => <SettingsRow title={title}>
      <Button size="sm" variant="outline" className="rounded-full" disabled={hostBusy !== null}
        onClick={() => void runHostAction(target)}>
        {hostBusy === target ? pending : idle}
      </Button>
    </SettingsRow>;
  return <div className="settings-stack">
      {native && sec(t("settings.sections.nativeHost", "Native host"), <>
        <ReadOnlyRow title={t("settings.rows.engine", "Engine")} value={engineState} />
        {capabilities?.can_open_logs && hostRow("logs", t("settings.rows.logs", "Logs"),
          t("settings.actions.open", "Open"), t("settings.actions.opening", "Opening..."))}
        {capabilities?.can_export_diagnostics && hostRow("diagnostics", t("settings.rows.diagnostics", "Diagnostics"),
          t("settings.actions.export", "Export"), t("settings.actions.exporting", "Exporting..."))}
      </>)}
      {sec(t("settings.observability.title", "Observability"), (
        <SettingsRow targetId="runtime-agents.defaults.langfuse_enabled" title="Langfuse"
          description={configured ? t("settings.observability.configured")
            : t("settings.observability.environment", "Set LANGFUSE_SECRET_KEY and LANGFUSE_PUBLIC_KEY, then restart nanobot.")}>
          <BlurMorph contentKey={langfuse} inline>
            {langfuse === "loading" ? <LoadingRing className="h-4 w-4 text-muted-foreground" />
              : langfuse === "configured" || langfuse === "needs-setup" ? <StatusPill tone={configured ? "success" : "neutral"}>
                  {configured ? t("settings.values.configured") : t("settings.values.needsSetup", "Needs setup")}
                </StatusPill> : <Button size="sm" variant="outline" disabled={installing} onClick={install} className="rounded-full">
                  {installing && <LoadingRing className="mr-1.5 h-3.5 w-3.5" />}
                  {installing ? t("settings.capabilities.installing", "Installing required packages…")
                    : t("settings.observability.install")}
                </Button>}
          </BlurMorph>
          <span className="ms-3 inline-flex">
            <ToggleButton id="runtime-agents.defaults.langfuse_enabled" label={t("settings.observability.allow")}
              checked={runtimeConfig.value(LANGFUSE_TRACING_FIELD.path) === true}
              disabled={!settings.runtime_config || isRestarting || runtimeConfig.saving === LANGFUSE_TRACING_FIELD.group}
              onChange={enabled => runtimeConfig.change(LANGFUSE_TRACING_FIELD, enabled)} />
          </span>
        </SettingsRow>
      ))}
      {sec(t("settings.sections.system"), <>
        {!native && <ReadOnlyRow targetId="runtime:gateway" title={t("settings.rows.gateway", "Gateway")}
          value={`${settings.runtime.gateway_host}:${settings.runtime.gateway_port}`} />}
        <ReadOnlyRow targetId="runtime:config-path" title={t("settings.rows.configPath")}
          value={settings.runtime.config_path} />
        {!settings.runtime_config && <>
          <ReadOnlyRow title={t("settings.rows.workspacePath", "Default workspace")}
            value={settings.runtime.workspace_path} />
          <ReadOnlyRow title={t("settings.rows.timezone", "Timezone")} value={settings.agent.timezone} />
        </>}
        {onRestart && <SettingsRow title={t("settings.rows.restart")}
            description={requiresRestartPending ? t("settings.status.savedRestartApply", "Changes take effect after restart") : undefined}>
            <Button size="sm" variant="outline" onClick={onRestart} disabled={isRestarting} className="rounded-full">
              {isRestarting ? <LoadingRing className="mr-1.5 h-3.5 w-3.5" />
                : <RotateCcw className="mr-1.5 h-3.5 w-3.5" aria-hidden />}
              {restartLabel}
            </Button>
          </SettingsRow>}
      </>)}
    </div>;
}
type Profile = {
  id: string; name: string; path: string; workspace: string; other: boolean; chats: number; existing: number;
  models: boolean;
};
const parts = ["chats", "models"] as const;
type Preview = {
  profiles: Profile[]; path?: string; source?: Profile; selected: (typeof parts[number])[]; busy?: "preview" | "apply";
};
const location = (p: Profile) => [p.path, p.workspace].filter(Boolean).join(", ");
function ProfileImport({ onModelsImported }: { onModelsImported: () => void }) {
  const { client, getToken } = useClient();
  const { loadWorkspaceProjects, browseWorkspaceDirectories } = useWorkspaceBrowser(getToken);
  const { t } = useTranslation();
  const toast = useToast();
  const summaryId = useId();
  const trigger = useRef<HTMLButtonElement>(null);
  const [browsing, setBrowsing] = useState(false);
  const [preview, setPreview] = useState<Preview>();
  const { profiles = [], path, source, selected = [], busy } = preview ?? {};
  const showPreview = (list: Profile[], folder?: string, src?: Profile) =>
    setPreview({ profiles: list, path: folder, source: src, selected: src?.chats ? ["chats"] : [] });
  async function run(action: "preview" | "refresh" | "apply", folder?: string) {
    try {
      if (action !== "apply") {
        setPreview({ profiles: [], path: folder, selected: [], busy: "preview" });
        const { profiles: list } = await client.requestMutation<{ profiles: Profile[] }>(
          "profile_import.preview", { path: folder }, 30_000,
        );
        const suggestion = action === "refresh" ? list.find(p => p.id === source?.id)
          : list.find(p => !p.other || (folder && list.length === 1));
        showPreview(list, folder, suggestion);
      } else if (preview && source && selected.length) {
        setPreview({ ...preview, busy: "apply" });
        const result = await client.requestMutation<Pick<Profile, "chats" | "models">>(
          "profile_import.apply", { id: source.id, parts: selected }, 300_000,
        );
        if (result.models) onModelsImported();
        setPreview(undefined);
        toast?.({
          tone: "success",
          message: selected.includes("chats") ? t("profileImport.done", { total: result.chats }) : t("profileImport.saved"),
        });
      }
    } catch {
      showPreview([], folder);
      toast?.({ tone: "error", message: t("profileImport.failed"), dedupeKey: "profile-import" });
    }
  }
  const changeSource = (id: string) => id === ":browse" ? setBrowsing(true)
    : id === ":auto" ? void run("preview") : showPreview(profiles, path, profiles.find(p => p.id === id));
  const names = new Map<string, number>();
  for (const { name } of profiles) names.set(name, (names.get(name) ?? 0) + 1);
  const title = t("profileImport.title");
  const choose = t("profileImport.chooseSource");
  const label = t("profileImport.source");
  return <SettingsGroup>
      <SettingsRow targetId="runtime:profile-import" title={<>
        {title}
        <span id={summaryId} className="mt-1 block text-caption text-muted-foreground">{t("profileImport.summary")}</span>
      </>}>
        <Dialog open={!!preview} onOpenChange={open => { if (busy) return; if (open) void run("preview"); else setPreview(undefined); }}>
          <DialogTrigger asChild><Button variant="secondary" size="sm" aria-describedby={summaryId}>{choose}</Button></DialogTrigger>
          <DialogContent className="grid-cols-[minmax(0,1fr)]" showCloseButton={!busy}>
            <DialogHeader><DialogTitle>{title}</DialogTitle><DialogDescription>{t("profileImport.hint")}</DialogDescription></DialogHeader>
            <SettingsGroup>
              <SettingsRow title={label} description={source && location(source)}>
                <Select value={source?.id ?? ""} onValueChange={changeSource} disabled={!!busy}>
                  <SelectTrigger ref={trigger} aria-label={label} className="max-w-[min(13rem,45vw)] rounded-full">
                    <SelectValue placeholder={choose}>{source?.name}</SelectValue>
                  </SelectTrigger>
                  <SelectContent onCloseAutoFocus={event => { if (browsing) event.preventDefault(); }}>
                    <SelectItem value=":browse"><span className="flex items-center gap-2"><FolderOpen className="size-4" />{t("profileImport.browse")}</span></SelectItem>
                    {path && <SelectItem value=":auto">{t("profileImport.other")}</SelectItem>}
                    {profiles.map(p => <SelectItem key={p.id} value={p.id} textValue={p.name} className="h-auto py-2 [&>span:first-child]:w-full">
                      <span className="flex max-w-[min(18rem,60vw)] items-center gap-3">
                        <bdi className="truncate">{p.name}</bdi>
                        <span className="ms-auto text-caption text-muted-foreground">{p.chats || ""}</span>
                      </span>
                      {names.get(p.name) !== 1 && <bdi dir="ltr" className="block max-w-[min(18rem,60vw)] text-caption text-muted-foreground [overflow-wrap:anywhere]">{location(p)}</bdi>}
                    </SelectItem>)}
                  </SelectContent>
                </Select>
                <Button variant="ghost" size="icon" aria-label={t("common.refresh")} disabled={!!busy} onClick={() => void run("refresh", path)}>
                  {busy === "preview" ? <LoadingRing className="size-4" /> : <RefreshCw className="size-4" />}
                </Button>
                <DirectoryPicker open={browsing} onOpenChange={setBrowsing} onCloseAutoFocus={() => trigger.current?.focus()}
                  initialPath={path ?? source?.path ?? "~"} onChoose={folder => void run("preview", folder)}
                  onBrowseDirectories={browseWorkspaceDirectories} onLoadProjects={loadWorkspaceProjects} />
              </SettingsRow>
              {preview && source && parts.map(part => {
                if (!source[part]) return null;
                const name = t(`profileImport.${part}`, { total: source[part] });
                return <SettingsRow key={part} title={name}>
                  <ToggleButton label={name} checked={selected.includes(part)} disabled={!!busy}
                    onChange={checked => setPreview({
                      ...preview, selected: checked ? [...selected, part] : selected.filter(p => p !== part),
                    })} />
                </SettingsRow>;
              })}
            </SettingsGroup>
            {!busy && !profiles.length && <p className="text-sm text-muted-foreground">{t("profileImport.empty")}</p>}
            {!!source?.existing && <p className="text-caption text-muted-foreground">{t("profileImport.skipped", { total: source.existing })}</p>}
            <DialogFooter>
              <DialogClose asChild><Button variant="ghost" disabled={!!busy}>{t("common.cancel")}</Button></DialogClose>
              <Button disabled={!!busy || !selected.length} onClick={() => void run("apply", path)}>
                {busy === "apply" && <LoadingRing className="me-2 size-4" />}{t("profileImport.action")}
              </Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>
      </SettingsRow>
    </SettingsGroup>;
}
function SharedProxySetupDialog({ onClose, onSave, busy }: {
  busy: boolean; onClose: () => void; onSave: (address: string) => Promise<void>;
}) {
  const addressId = useId();
  const origin = useRef(document.activeElement?.closest("[data-proxy-control]") ?? null);
  const { t, input, field, content, invalid, save, alert, footer, requestClose, confirmation } = useEditor<HTMLInputElement>(
    { value: "", disabled: busy, onSave, saveUnchanged: true }, onClose, "shared-proxy-setup-error",
    (address, t) => address.trim() ? undefined : t("settings.network.addressRequired", "Enter a proxy address."),
  );
  return <>
    <Dialog open onOpenChange={open => { if (!open && !field.disabled) requestClose(); }}>
      <DialogContent className="max-w-[26rem] grid-cols-1 p-5 sm:p-6" {...content} onCloseAutoFocus={event => {
        event.preventDefault();
        const row = origin.current;
        const target = row?.querySelector<HTMLElement>('[role="switch"]') ?? row?.querySelector<HTMLElement>("button:last-child");
        target?.focus();
      }}>
        <form className="space-y-4" onSubmit={event => { event.preventDefault(); void save(); }}>
          <DialogHeader>
            <DialogTitle className="text-base tracking-tight">
              <label htmlFor={addressId}>{t("settings.runtimeConfig.fields.network_proxy.label")}</label>
            </DialogTitle>
          </DialogHeader>
          <SharedProxyEditor {...field} inputRef={input} addressProps={{ ...invalid, id: addressId }}>
            {alert}
            <DialogDescription className="px-1 text-ui">
              <SettingsHint description={t("settings.runtimeConfig.fields.network_proxy.help")}>
                {t("settings.network.sharedProxyScope")}
              </SettingsHint>
            </DialogDescription>
          </SharedProxyEditor>
          {footer(true)}
        </form>
      </DialogContent>
    </Dialog>
    {confirmation}
  </>;
}
const toggle = <ToggleButtonSkeleton />;
const input = bar("h-9 w-full rounded-full");
const fields = {
  switch: toggle, input,
  duration: <div className="w-full">{input}{bar("h-2.5 w-4/5 opacity-60", "mt-1.5 flex h-4 items-center")}</div>,
  "idle-timeout": <div className="flex items-center gap-2">{bar("h-9 w-28 rounded-full")}{bar("h-3 w-10")}</div>,
  feature: <>{bar("mr-3 h-3 w-14")}{toggle}</>, edit: bar("ml-auto h-9 w-9 rounded-full"),
  text: bar("h-[1lh] w-24 text-ui"),
};
type Control = keyof typeof fields | "segments" | "status" | "langfuse";
function SettingsSectionSkeleton({ section, showRestart, sandboxSupported }: {
  section: SettingsSectionKey; showRestart?: boolean; sandboxSupported?: boolean;
}) {
  const { t } = useTranslation();
  const titleBar = (heading?: boolean, hint?: boolean) => bar(
    "h-3 w-24", cn("settings-section-title flex h-5 items-center", heading && "!m-0 !p-0", hint && "touch-target-48"),
  );
  const fieldControl = (control: Control) => {
    if (control === "status") return <StatusPill><span className="text-transparent">{t("settings.sandbox.states.off")}</span></StatusPill>;
    if (control === "segments") return <div className={cn(block, "flex h-[34px] items-center gap-1 rounded-full p-1 text-ui-label text-transparent")}>
        <span className="px-2">{t("settings.values.defaultPermission")}</span>
        <span className="px-2">{t("settings.values.fullAccess")}</span>
      </div>;
    if (control !== "langfuse") return fields[control];
    return <>
      <Button asChild size="sm" variant="outline"
        className="pointer-events-none rounded-full border-transparent bg-muted-foreground/20 text-transparent">
        <span>{t("settings.observability.install")}</span>
      </Button>
      <span className="ms-3 inline-flex">{toggle}</span>
    </>;
  };
  const row = (control: Control, hint?: boolean, key?: number) => <div key={key} data-settings-skeleton-row className="settings-row">
      {control === "langfuse" ? <div><span className="touch-target-48 inline-flex items-center text-control-label">
          <span className={cn(block, "h-3.5 text-transparent")}>Langfuse</span>
        </span></div> : bar("h-3.5 w-32 max-w-full", cn("flex h-5 items-center", hint && "touch-target-48"))}
      <div className="settings-control">{fieldControl(control)}</div>
    </div>;
  const group = (opts: { key?: string | number; controls?: Control[]; hints?: boolean; titleHint?: boolean },
    children?: ReactNode) => <section key={opts.key}>{titleBar(false, opts.titleHint)}<SettingsGroup>
      {opts.controls?.map((c, i) => row(c, opts.hints && c !== "idle-timeout", i))}
      {children}
    </SettingsGroup></section>;
  const runtimeGroups = (page: RuntimeConfigPage) => RUNTIME_CONFIG_GROUPS.filter(g => g.page === page).map(({ id }) => {
    if (id === "chat") return group({ key: id, hints: true, controls: ["switch", "segments"] });
    if (id === "proxy") return group({ key: id, titleHint: true }, (
      <div className="px-4 py-4 sm:px-5">
        <div data-shared-proxy-skeleton className="w-full space-y-2">
          <div data-proxy-address-skeleton className={cn(block, "h-10 w-full rounded-full")} />
          <div className="flex h-10 items-center justify-between gap-3 px-1">{bar("h-3 w-40")}{bar("h-3.5 w-3.5 shrink-0")}</div>
        </div>
      </div>
    ));
    if (id === "shell" && sandboxSupported) return group({ key: id, controls: ["switch", "input", "status"] }, <>
      <div className="settings-list-inset pb-4 pt-1">
        <div className="flex items-start gap-2 text-ui leading-6">
          {bar("mt-1 h-4 w-4 shrink-0")}<p className="text-transparent">{t("settings.sandbox.help.off")}</p>
        </div>
        <p className="mt-2 text-caption leading-5 text-transparent">{t("settings.sandbox.scope")}</p>
      </div>
      {bar("h-3 w-24", "settings-list-inset flex min-h-12 items-center")}
    </>);
    const controls = RUNTIME_CONFIG_FIELDS.flatMap<Control>(({ group: g, path, when, kind }) => {
      if (g !== id || path === "tools.exec.sandbox_launcher" || (when && when.value !== true)) return [];
      if (kind === "idle-compaction") return ["switch", "idle-timeout"];
      if (kind === "toggle" || kind === "boolean") return "switch";
      return kind === "list" ? "edit" : kind === "duration" ? "duration" : "input";
    });
    return group({ key: id, hints: true, controls });
  });
  const loading = (content: ReactNode) => <SkeletonStatus label={t("settings.status.loading")} className="settings-stack">{content}</SkeletonStatus>;
  if (isCapabilitySection(section)) return loading(<>
    <div className="settings-section-heading">{titleBar(true)}</div>
    {[0, 1, 2, 3].map(i => <SettingsGroup key={i}>{row(i === 3 ? "switch" : "feature")}</SettingsGroup>)}
  </>);
  switch (section) {
    case "notifications": return loading(group({}, <>
      {row("switch")}
      <div className="settings-list-inset" aria-hidden="true"><div className="border-t border-border/40" /></div>
      {row("switch")}
    </>));
    case "usage": return loading(<TokenUsageStudioSkeletonContent />);
    case "overview": return loading(<>
      <section className="rounded-panel bg-settings-surface p-6">
        {bar("h-3.5 w-24", "flex h-5 items-center")}
        {bar("h-7 w-20", "mt-2 flex h-9 items-center")}
        {bar("h-3.5 w-3/5", "mt-5 flex h-7 items-center")}
      </section>
      {[1, 3].map(count => group({ key: count }, Array.from({ length: count }, (_, i) => <div key={i} data-overview-skeleton-row className="flex min-h-[68px] items-center gap-3 px-4 py-3.5 sm:px-5">
          {bar("h-9 w-9 shrink-0 rounded-control")}{bar("h-3.5 w-28")}{bar("ml-auto h-3 w-20")}<div className="h-4 w-4" />
        </div>)))}
    </>);
    case "models": return loading(<section>{titleBar()}<SettingsGroup>
      <div data-model-preset-skeleton
        className="settings-list-inset grid grid-cols-[auto_minmax(0,1fr)_auto_auto_auto] items-center gap-x-3 py-5 sm:py-6">
        {bar("h-[54.25px] w-[54.25px] shrink-0 rounded-control sm:h-[59.75px] sm:w-[59.75px]")}
        <div className="min-w-0">
          {bar("h-4 w-2/3 sm:h-5", "flex h-[30.25px] items-center sm:h-[35.75px]")}
          {bar("h-3 w-4/5 opacity-60", "mt-1 flex h-5 items-center")}
        </div>
        <div className="text-[13px]"><span className="invisible hidden sm:inline">{t("settings.configure")}</span><div className="h-4 w-4 sm:hidden" /></div>
        <div className="h-4 w-4" />{bar("h-5 w-[38px] shrink-0 rounded-full")}
      </div>
    </SettingsGroup><div className="settings-footer flex items-center justify-between gap-2">
      {bar("h-3 w-20", "flex h-11 items-center sm:h-9")}{bar("h-3 w-28", "flex h-11 items-center sm:h-9")}
    </div></section>);
    case "runtime": return loading(<>
      {runtimeGroups("runtime")}
      {group({ controls: ["langfuse"] })}
      {group({ controls: showRestart ? ["text", "text", "input"] : ["text", "text"] })}
    </>);
    case "advanced": return loading(<>{runtimeGroups("advanced")}</>);
    case "about": return loading(<AboutSettingsLayout starLink={null} versionCheck={
      <SettingsGroup><SettingsRow title={
        <div className="flex h-5 items-center gap-2.5">
          <span className={cn(block, "h-3.5 text-transparent")}>{t("settings.about.version")}</span>
          <span className={cn(block, "h-3 text-[13px] font-normal text-transparent opacity-70")}>nanobot</span>
        </div>
      }><div className="flex items-center gap-2">
        <div className="flex items-center gap-1 text-[13px] leading-5">
          <span className={cn(block, "h-3.5 w-3.5")} />
          <span className={cn(block, "text-transparent")}>{t("settings.about.upToDate")}</span>
        </div>
        {bar("touch-target-48 h-8 w-8 rounded-full")}
      </div></SettingsRow></SettingsGroup>
    } links={
      <SettingsGroup>{[0, 1, 2].map(i => <div key={i} className="settings-list-row flex items-center gap-3">{bar("h-4 w-4")}{bar("h-3.5 w-28")}</div>)}</SettingsGroup>
    } />);
    default: return loading(null);
  }
}
function GatewaySettingsSidebar({ requestExit, ...sidebar }: ComponentProps<typeof SettingsSidebar> & {
  requestExit: SettingsExitGuard;
}) {
  const { client, webuiCapabilities } = useClient();
  const supported = webuiCapabilities.includes("webui.gateway-stop.v1");
  const { t } = useTranslation();
  const beginAttempt = useToastAttempt(client);
  const [state, setState] = useState({ connected: false, confirming: false, stopping: false });
  const trigger = useRef<HTMLButtonElement | null>(null);
  const connection = useRef(0);
  useEffect(() => {
    if (!supported) return;
    const off = client.onStatus((status) => {
      connection.current++;
      setState({ connected: status === "open", confirming: false, stopping: false });
    });
    return () => { connection.current++; off(); };
  }, [client, supported]);
  const confirm = () => {
    const confirmedConnection = connection.current;
    const attempt = beginAttempt();
    requestExit(async () => {
      if (!attempt.current() || connection.current !== confirmedConnection || client.status !== "open") return;
      setState(s => ({ ...s, stopping: true }));
      try {
        await stopGatewayInstance(client);
        attempt.show?.({ message: t("app.system.stopAccepted"), tone: "success" });
      } catch (error) {
        if (attempt.current()) setState(s => ({ ...s, stopping: false }));
        attempt.show?.({
          message: t("app.system.stopUnconfirmed"), tone: "error",
          detail: error instanceof Error ? error.message : undefined,
        });
      }
    });
  };
  const ready = supported && state.connected;
  return <>
    <SettingsSidebar {...sidebar} stopDisabled={state.stopping || sidebar.isRestarting}
      onStopInstance={ready ? (button) => { trigger.current = button; setState(s => ({ ...s, confirming: true })); } : undefined} />
    <AlertDialog open={ready && state.confirming} onOpenChange={confirming => setState(s => ({ ...s, confirming }))}>
      <AlertDialogContent className={compactAlert.content} onCloseAutoFocus={event => {
        event.preventDefault();
        trigger.current?.focus();
      }}>
        <AlertDialogHeader className={compactAlert.header}>
          <AlertDialogTitle className={compactAlert.title}>{t("app.system.stopConfirmTitle")}</AlertDialogTitle>
          <AlertDialogDescription className="text-ui">{t("app.system.stopConfirmDescription")}</AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter className={compactAlert.footer}>
          <AlertDialogCancel className={compactAlert.cancel}>{t("settings.actions.cancel")}</AlertDialogCancel>
          <AlertDialogAction onClick={confirm} className={compactAlert.destructive}>
            {t("app.system.stopInstance")}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  </>;
}
interface SettingsPageProps extends Pick<ComponentProps<typeof AutomationsSettings>, "titleOverrides" | "sessions"> {
  registerExitGuard?: (guard: SettingsExitGuard | null) => void; focusTarget?: SettingsFocusTarget;
  controller: SettingsController; themePreference: ThemePreference; showSidebar?: boolean;
  mainNavigationExpanded?: boolean; onChangeTheme: (value: ThemePreference) => void; onBackToChat: () => void;
  skills?: SkillSummary[]; skillsLoading?: boolean; skillsError?: boolean;
  onStartAutomationChat?: ComponentProps<typeof AutomationsSettings>["onStartChat"]; onLogout?: () => void;
  isRestarting?: boolean; hostChromeInset?: boolean; hideHostSwitcher?: boolean; hideBackButton?: boolean;
}
type PendingNavigation = { leave: () => void; failed?: SettingsSectionKey; scope?: SettingsSectionKey; };
function useSettingsNavigation({ controller, registerExitGuard, onBackToChat }: SettingsPageProps) {
  const { activeSection, selectSection, edits, runtimeConfigState } = controller;
  const [pending, setPending] = useState<PendingNavigation | null>(null);
  const [saving, setSaving] = useState(false);
  const latest = useRef(controller);
  latest.current = controller;
  const navigate = useCallback((leave: () => void, scope?: SettingsSectionKey, promptRestart = false) => {
    latest.current.edits.complete(failed => {
      if (failed || (promptRestart && latest.current.runtimeConfigState.hasManualDrafts(scope))) {
        setPending({ leave, failed, scope });
      } else leave();
    }, scope);
  }, []);
  const requestExit = useCallback<SettingsExitGuard>((leave, { promptRestart = true } = {}) => {
    navigate(leave, undefined, promptRestart);
  }, [navigate]);
  useEffect(() => {
    registerExitGuard?.(requestExit);
    return () => registerExitGuard?.(null);
  }, [registerExitGuard, requestExit]);
  const select = useCallback((section: SettingsSectionKey, onSelected?: () => void) => {
    if (section === activeSection) return onSelected?.();
    navigate(() => { selectSection(section); onSelected?.(); }, sectionGroup(activeSection), true);
  }, [activeSection, navigate, selectSection]);
  const cancel = () => {
    setPending(null);
    if (!pending?.failed) return;
    if (pending.failed !== sectionGroup(activeSection)) selectSection(pending.failed);
    window.requestAnimationFrame(() => {
      const invalid = document.querySelector<HTMLElement>('[aria-invalid="true"]');
      invalid?.focus?.({ preventScroll: false });
      invalid?.scrollIntoView?.({ block: "center" });
    });
  };
  const discard = () => {
    if (pending?.failed) edits.discard(pending.scope);
    runtimeConfigState.discardManual(pending?.scope);
    setPending(null);
    pending?.leave();
  };
  const save = async () => {
    setSaving(true);
    const { ok, failedSection } = await runtimeConfigState.saveManual(pending?.scope);
    setSaving(false);
    setPending(null);
    if (ok) pending?.leave();
    else if (failedSection && failedSection !== activeSection) selectSection(failedSection);
  };
  return {
    select, requestExit, backToChat: registerExitGuard ? onBackToChat : () => requestExit(onBackToChat), pending,
    saving, cancel, discard, save, onOpenChange: (open: boolean) => { if (!open && !saving) setPending(null); },
  };
}
function useSettingsSearch({ settings, runtimeConfigState, t }: SettingsController,
  select: ReturnType<typeof useSettingsNavigation>["select"], showSidebar: boolean,
  sandboxSupported: boolean, profileImportSupported: boolean) {
  const scrollportRef = useRef<HTMLDivElement | null>(null);
  const [englishReady, setEnglishReady] = useState(0);
  const [reveal, setReveal] = useState<(SettingsSearchDestination & { nonce: number }) | null>(null);
  const nonce = useRef(0);
  const locale = i18n.resolvedLanguage ?? i18n.language ?? "en";
  const hasEnglish = i18n.hasResourceBundle("en", "common");
  const runtimeValue = runtimeConfigState.value;
  const searchItems = useMemo(() => showSidebar ? buildSettingsSearchItems({
    t, settings, runtimeValue, sandboxSupported, profileImportSupported,
    englishT: locale !== "en" && hasEnglish ? i18n.getFixedT("en", "common") : null,
  }) : undefined, [locale, runtimeValue, hasEnglish, sandboxSupported, profileImportSupported, englishReady, settings, showSidebar, t]);
  const onSelectSearchDestination = useCallback((destination: SettingsSearchDestination) => {
    select(destination.section, () => setReveal({ ...destination, nonce: ++nonce.current }));
  }, [select]);
  useEffect(() => clearSettingsSearchHighlight, []);
  useEffect(() => {
    if (!reveal) return;
    if (!reveal.targetId) {
      scrollportRef.current?.scrollTo?.({ top: 0 });
      return setReveal(null);
    }
    let attempts = 0;
    const maxAttempts = reveal.featureDialog || reveal.openAdvanced ? 12 : 6;
    const tryReveal = () => {
      const last = ++attempts >= maxAttempts;
      if (revealSettingsSearchTarget(reveal.targetId, reveal.fallbackTargetId, last) || last) setReveal(null);
      else frame = window.requestAnimationFrame(tryReveal);
    };
    let frame = window.requestAnimationFrame(tryReveal);
    return () => window.cancelAnimationFrame(frame);
  }, [reveal]);
  return {
    scrollportRef, reveal,
    sidebar: { searchItems, onSelectSearchDestination, onSearchEnglishLoaded: () => setEnglishReady(n => n + 1) },
  };
}
function useCatalogSearch({ activeSection, systemState, t }: SettingsController) {
  const searchRef = useRef<HTMLInputElement>(null);
  const [channelsQuery, setChannelsQuery] = useState("");
  const skills = useSkillsCatalogSearch();
  const installed = skills.view === "installed";
  const channelSearch = useSettledSearch(channelsQuery);
  const appsSearch = useSettledSearch(systemState.appsQuery);
  const installedSearch = useSettledSearch(installed ? skills.search.value : "");
  const clear = (reset: () => void) => () => { reset(); searchRef.current?.focus(); };
  const input = (search: typeof appsSearch, value: string, change: (query: string) => void, placeholder: string) => ({
    ...search.inputProps, value, placeholder,
    onChange: (event: React.ChangeEvent<HTMLInputElement>) => change(event.target.value),
    onClear: clear(() => change("")),
  });
  const renderSearch = () => activeSection === "skills"
    ? <CatalogSearch inputRef={searchRef} {...skills.search} {...installed && installedSearch.inputProps} onClear={clear(skills.clear)} />
    : activeSection === "channels"
      ? <CatalogSearch inputRef={searchRef} type="search" {...input(channelSearch, channelsQuery, setChannelsQuery, t("settings.channels.search"))} />
      : activeSection === "apps"
        ? <CatalogSearch inputRef={searchRef} {...input(appsSearch, systemState.appsQuery, systemState.setAppsQuery, t("settings.apps.searchPlaceholder"))} />
        : null;
  return {
    renderSearch,
    apps: { query: appsSearch.query, searchPending: appsSearch.pending, searchRef },
    channels: { query: channelSearch.query, searchPending: channelSearch.pending },
    skills: {
      searchPending: installed && installedSearch.pending,
      searchState: installed ? { ...skills, search: { ...skills.search, value: installedSearch.query } } : skills,
    },
  };
}
export function SettingsPage(props: SettingsPageProps) {
  const {
    controller, focusTarget, showSidebar = true, mainNavigationExpanded = false, hostChromeInset = false,
    hideHostSwitcher = false, hideBackButton = false, onLogout, skills = [], skillsLoading = false, skillsError = false,
  } = props;
  const {
    modelState, modelActions, systemState, systemActions, activeSection, clearError, error, featureCatalog,
    preferences, remoteBrowserAccess, restartViaSettingsSurface, retryLoadSettings, settings, t, token,
    runtimeConfigState: runtime, image, voice, web, featureErrors,
  } = controller;
  const { providerOAuthFlow, patchModel } = modelState;
  const { update, updateApps, automationPendingEdit, nanobotFeatureConfirm } = systemState;
  const { client, webuiCapabilities } = useClient();
  const sandboxSupported = webuiCapabilities.includes("webui.sandbox-settings.v1");
  const profileImportSupported = isManagedDesktopWindow() && webuiCapabilities.includes("webui.profile-import.v1");
  const navigation = useSettingsNavigation(props);
  const { select, requestExit, backToChat, pending, saving } = navigation;
  const { scrollportRef, reveal, sidebar } = useSettingsSearch(controller, select, showSidebar, sandboxSupported, profileImportSupported);
  const catalog = useCatalogSearch(controller);
  const deletion = useAutomationDeletion();
  const [dialogLayoutAnchor, setDialogLayoutAnchor] = useState<HTMLDivElement | null>(null);
  const [mcpSetupName, setMcpSetupName] = useState<string | null>(null);
  const [automationDetailReturn, setAutomationDetailReturn] = useState<SessionAutomationJob | null>(null);
  const [proxySetupOpen, setProxySetupOpen] = useState(false);
  const configureProxy = settings?.runtime_config && !String(settings.runtime_config["network.proxy"] ?? "").trim()
    ? () => setProxySetupOpen(true) : undefined;
  const presetDeletedCallback = useRef<(() => void) | null>(null);
  const [providerPanel, setProviderPanel] = useState<ProviderSettingsEntry | null>(null);
  const providerSetupOrigin = useRef<{ trigger: HTMLButtonElement | null; onAdded?: (provider: string) => void; } | null>(null);
  const nativeHost = (settings?.surface ?? settings?.runtime_surface) === "native";
  const isRestarting = props.isRestarting || controller.hostEngineApplying;
  const restart = { onRestart: restartViaSettingsSurface, isRestarting };
  const inlineRestart = { onRestart: showSidebar ? undefined : restartViaSettingsSurface, isRestarting };
  const restartReasons = settings?.restart_required_reasons ?? [];
  const sectionPending = (section: string) => !showSidebar && Boolean(settings?.restart_required_sections.includes(section));
  const restartReasonKey = settings?.requires_restart ? restartReasons.join("|") : null;
  const [dismissedRestartKey, setDismissedRestartKey] = useState<string | null>(null);
  useEffect(() => { if (!settings?.requires_restart) setDismissedRestartKey(null); }, [settings?.requires_restart]);
  const mobile = useMediaQuery("(max-width: 1023px)");
  const channelNotice = activeSection === "channels" && featureCatalog.some(feature =>
    feature.type === "channel" && feature.settings_visible !== false &&
    (restartReasons.includes(`feature:${feature.name}`) || restartReasons.includes(`channel:${feature.name}`)));
  const showRestartToast = showSidebar && !mobile && !pending && !channelNotice && settings?.requires_restart && dismissedRestartKey !== restartReasonKey;
  const appsSection = isAppsSection(activeSection);
  const breadcrumbPage = !showSidebar && (appsSection || activeSection === "automations");
  const localSection = activeSection === "appearance" || activeSection === "notifications";
  const sectionReady = localSection || settings !== null || appsSection || activeSection === "automations";
  const pageError = localSection && !settings ? null : error;
  const showToast = useToast();
  useEffect(() => {
    if (!pageError || !showToast) return;
    const toast = showToast({
      tone: "error", message: pageError, dedupeKey: "settings-page-error",
      secondaryAction: { label: t("common.dismiss"), run: clearError },
    });
    return () => toast.dismiss();
  }, [clearError, pageError, showToast, t]);
  const sectionKey = appsSection ? "apps" : activeSection;
  const initialSection = useRef(sectionKey);
  const [transition, setTransition] = useState({ section: activeSection, switched: false });
  if (transition.section !== activeSection) {
    setTransition({ section: activeSection, switched: appsSection && isAppsSection(transition.section) });
  }
  function renderSection() {
    const openProvider = (panel: ProviderSettingsEntry, trigger: HTMLButtonElement | null, onAdded?: (p: string) => void) => {
      providerSetupOrigin.current = { trigger, onAdded };
      if (panel.kind === "edit") modelActions.resetProviderDraft(panel.provider);
      setProviderPanel(panel);
    };
    switch (activeSection) {
      case "appearance":
        return <AppearanceSettings {...preferences} themePreference={props.themePreference} onChangeTheme={props.onChangeTheme} />;
      case "notifications":
        return <NotificationSettings {...preferences} />;
      case "channels":
        return <ChannelsSettings {...catalog.channels} {...restart} token={token}
            onBeforeCloseChange={controller.registerChannelCompletion}
            onConfigureMcp={name => { setMcpSetupName(name); systemState.setAppsQuery(name); select("apps"); }}
            nanobotFeatures={systemState.nanobotFeatures} loading={systemState.nanobotFeaturesLoading}
            actionKey={systemState.nanobotFeatureAction} chatAppsDocsUrl={settings?.docs?.chat_apps_url}
            error={systemState.nanobotFeaturesError} restartReasons={restartReasons}
            onAction={systemActions.handleNanobotFeatureAction} onFeaturesUpdate={systemActions.applyFeatureAction}
            onDismissStatus={() => update({ nanobotFeaturesError: null })} />;
      case "apps":
        return <AppsCatalogPage {...systemState.apps} {...catalog.apps} {...restart} onConfigureProxy={configureProxy}
            mcpFilterSignal={reveal?.section === "apps" && reveal.targetId === "apps:mcp" ? reveal.nonce : undefined}
            setupName={mcpSetupName} onSetupOpened={() => setMcpSetupName(null)} cliApps={systemState.cliApps}
            mcpPresets={systemState.mcpPresets} cliAppsLoading={systemState.cliAppsLoading}
            mcpPresetsLoading={systemState.mcpPresetsLoading} cliActionKey={systemState.cli.key}
            mcpActionKey={systemState.mcp.key} mcpFieldValues={systemState.mcpFieldValues}
            customMcpForm={systemState.customMcpForm} mcpConfigImport={systemState.mcpConfigImport}
            requiresRestartPending={!showSidebar && restartReasons.includes("mcp")}
            onQueryChange={systemState.setAppsQuery} onCliAction={systemActions.handleCliAppAction}
            onMcpAction={systemActions.handleMcpPresetAction} onMcpOAuthConnect={systemActions.handleMcpOAuthConnect}
            onMcpOAuthCancel={systemActions.handleMcpOAuthCancel} onMcpOAuthOpen={systemActions.handleMcpOAuthOpen}
            onMcpOAuthCallbackUrlChange={mcpOAuthCallbackUrl => updateApps({ mcpOAuthCallbackUrl, mcpOAuthCallbackError: null })}
            onMcpOAuthComplete={systemActions.handleMcpOAuthComplete} onBackToChat={props.onBackToChat}
            onDismissStatus={() => updateApps({ cliMessage: null, cliError: null, mcpMessage: null, mcpError: null })}
            onMcpFieldChange={(name, field, value) => systemState.setMcpFieldValues(prev => ({
              ...prev, [name]: { ...prev[name], [field]: value },
            }))}
            onCustomMcpFormChange={systemState.setCustomMcpForm} onMcpConfigImportChange={systemState.setMcpConfigImport}
            onSaveCustomMcp={systemActions.handleSaveCustomMcp} onImportMcpConfig={systemActions.handleImportMcpConfig}
            onMcpToolsChange={systemActions.handleMcpToolsChange} />;
      case "automations":
        return <div className="settings-stack">
            <AutomationsSettings token={token} payload={systemState.automations}
              titleOverrides={props.titleOverrides} sessions={props.sessions} settingsSnapshot={settings}
              onStartChat={props.onStartAutomationChat} loading={systemState.automationsLoading}
              filter={systemState.automationsFilter} actionKey={systemState.automationAction}
              error={systemState.automationsError} onFilterChange={systemState.setAutomationsFilter}
              onAction={systemActions.handleAutomationAction}
              onRequestEdit={job => {
                setAutomationDetailReturn(null);
                update({ automationDialogError: null, automationPendingEdit: job });
              }}
              onRequestDelete={job => deletion.stage(job, () => systemActions.handleAutomationAction("delete", job))}
              onChangeChat={systemActions.handleAutomationChat} onManageModels={() => select("models")}
              returnToDetailJob={automationDetailReturn}
              onReturnToDetailHandled={() => setAutomationDetailReturn(null)} />
          </div>;
      case "skills":
        return <SkillsCatalogPage {...catalog.skills} skills={skills} loading={skillsLoading} error={skillsError} />;
    }
    if (!settings) return null;
    const usage = { initialUsage: settings.usage, timeZone: settings.agent.timezone };
    const runtimeConfiguration = (page: RuntimeConfigPage) => <RuntimeConfigSettings {...inlineRestart} page={page} settings={settings} state={runtime} client={client}
        focusTarget={page === "advanced" ? focusTarget : undefined}
        advancedOpenSignal={page === "advanced" && reveal?.section === "advanced" && reveal.openAdvanced ? reveal.nonce : undefined}
        sandboxSupported={sandboxSupported} remoteBrowserAccess={remoteBrowserAccess}>
        {page === "advanced" && <AdvancedSettings {...controller.safety} {...restart} isNativeHostSurface={nativeHost}
          requiresRestartPending={!showSidebar && restartReasons.includes("tools.webui_allow_local_service_access")} />}
      </RuntimeConfigSettings>;
    switch (sectionGroup(activeSection)) {
      case "overview":
        return <OverviewSettings settings={settings} onSelectSection={select}
          usageCard={<TokenUsageOverview {...usage} onOpenUsagePage={() => select("usage")} />} />;
      case "usage": return <TokenUsagePage {...usage} />;
      case "about": return <AboutSettings settings={settings} />;
      case "models":
        return <div className="settings-stack">
            <ModelsSettings modelState={modelState} modelActions={modelActions} editCompletion={controller.modelEdits}
              token={token} imageInputPreset={imageInputPresetFromFocus(focusTarget)} error={error} settings={settings}
              dirty={controller.modelDirty}
              onAddProvider={(trigger, onAdded) => openProvider({ kind: "add" }, trigger, onAdded)}
              onConfigureProvider={(provider, trigger) => openProvider({ kind: "edit", provider }, trigger)}
              onManageProviders={trigger => openProvider({ kind: "manage" }, trigger)}
              onDeleteConfiguration={(preset, onDeleted) => {
                presetDeletedCallback.current = onDeleted;
                patchModel({ modelPresetPendingDelete: preset, modelPresetDeleteError: null });
              }} />
            {providerPanel && <ProvidersSettings {...modelActions.providerEditor} onConfigureProxy={configureProxy}
              entry={providerPanel} onClose={() => setProviderPanel(null)}
              onProviderAdded={providerSetupOrigin.current?.onAdded
                ? provider => providerSetupOrigin.current?.onAdded?.(provider) : undefined}
              onCloseAutoFocus={event => {
                if (!providerSetupOrigin.current) return;
                event.preventDefault();
                providerSetupOrigin.current.trigger?.focus({ preventScroll: true });
                providerSetupOrigin.current = null;
              }}
              settings={settings} nanobotFeatures={systemState.nanobotFeatures}
              featureAction={systemState.nanobotFeatureAction} capabilityError={systemState.nanobotFeaturesError}
              remoteBrowserAccess={remoteBrowserAccess} />}
          </div>;
      case "capabilities": {
        const showPending = activeSection === "capabilities"
          ? ["image", "browser", "voice"].some(sectionPending) : sectionPending(activeSection);
        const feature = (id: keyof typeof featureErrors, editor: typeof image | typeof voice | typeof web) => ({
          openSignal: reveal?.featureDialog === id ? reveal.nonce : undefined, initialOpen: activeSection === id,
          error: featureErrors[id], onClose: () => { void editor.editCompletion.commit(); },
        });
        const embedded = (id: keyof typeof featureErrors) => ({
          ...restart, settings, embedded: true,
          advancedOpenSignal: reveal?.featureDialog === id && reveal.openAdvanced ? reveal.nonce : undefined,
          requiresRestartPending: sectionPending(id),
        });
        const openProviders = () => controller.selectSection("models");
        const webEnabled = settings.runtime_config ? runtime.value("tools.web.enable") : settings.web.enable;
        return <section className="settings-stack">
            <div className="settings-section-heading">
              <SettingsSectionTitle>{t("settings.nav.capabilities")}</SettingsSectionTitle>
              {showPending && <RestartRequiredNotice {...restart} message={t("settings.status.savedRestartApply")} />}
            </div>
            <SettingsFeature {...feature("image", image)} targetId="capabilities:image"
              title={t("settings.rows.imageGeneration")} enabled={image.form.enabled}
              disabled={isRestarting || image.saving}
              onChange={enabled => image.onChangeForm(prev => ({ ...prev, enabled }))}>
              <div className="settings-stack">
                <ImageGenerationSettings {...image} {...embedded("image")} token={token}
                  onOpenProviders={openProviders} onSaveRequestSettings={controller.onSaveImageRequest}>
                  {image.form.enabled ? runtimeConfiguration("image") : null}
                </ImageGenerationSettings>
              </div>
            </SettingsFeature>
            <SettingsFeature {...feature("voice", voice)} targetId="capabilities:voice"
              title={t("settings.rows.transcription")} enabled={voice.form.enabled}
              disabled={isRestarting || voice.saving}
              onChange={enabled => voice.onChangeForm(prev => ({ ...prev, enabled }))}>
              <TranscriptionSettings {...voice} {...embedded("voice")} onOpenProviders={openProviders} />
            </SettingsFeature>
            <SettingsFeature {...feature("browser", web)} targetId="runtime-tools.web.enable"
              title={t("settings.runtimeConfig.groups.web.title")} enabled={webEnabled === true}
              disabled={isRestarting || runtime.saving === "web" || !settings.runtime_config}
              onChange={enabled => runtime.toggle("tools.web.enable", enabled)}>
              <div className="settings-stack">
                <WebSettings {...web} {...embedded("browser")} enabled={webEnabled !== false}
                  olostepFeature={featureCatalog.find(f => f.name === "olostep")}
                  olostepInstalling={systemState.nanobotFeatureAction === "enable:olostep"}
                  capabilityError={systemState.nanobotFeaturesError}>
                  {settings.runtime_config ? runtimeConfiguration("network") : null}
                </WebSettings>
              </div>
            </SettingsFeature>
            <SettingsFeature targetId="runtime-agents.defaults.dream.enabled"
              title={t("settings.runtimeConfig.fields.agents_defaults_dream_enabled.label")}
              enabled={runtime.value("agents.defaults.dream.enabled") === true}
              disabled={isRestarting || runtime.saving === "memory" || !settings.runtime_config}
              error={runtime.errors.memory} onChange={enabled => runtime.toggle("agents.defaults.dream.enabled", enabled)} />
            {!settings.runtime_config && <p className="settings-list-inset text-[13px] text-muted-foreground">{t("settings.runtimeConfig.unavailable")}</p>}
          </section>;
      }
      case "runtime":
        return <div className="settings-stack">
            {profileImportSupported && <section aria-label={t("profileImport.section")}>
                <SettingsSectionTitle>{t("profileImport.section")}</SettingsSectionTitle>
                <ProfileImport onModelsImported={retryLoadSettings} />
              </section>}
            {runtimeConfiguration("runtime")}
            <SystemSettingsScope scope="runtime">
              <RuntimeSettings {...inlineRestart} controller={controller} settings={settings}
                requiresRestartPending={sectionPending("runtime")} />
            </SystemSettingsScope>
          </div>;
      case "advanced": return runtimeConfiguration("advanced");
    }
  }
  return <DialogLayoutContext.Provider value={dialogLayoutAnchor}>
    <div className="zen-surface-enter flex min-h-0 flex-1 flex-col overflow-hidden bg-settings-canvas">
      {showRestartToast && <RestartRequiredNotice {...restart} message={t("settings.status.savedRestartApply")}
        onLater={() => setDismissedRestartKey(restartReasonKey)} />}
      {!showToast && pageError && <ToastViewport>
        <PersistentToast tone="error" message={pageError} secondaryAction={{ label: t("common.dismiss"), run: clearError }} />
      </ToastViewport>}
      <Dialog open={pending !== null} onOpenChange={navigation.onOpenChange}>
        <DialogContent showCloseButton={false}>
          <DialogHeader>
            <DialogTitle>{t("settings.exit.unsavedTitle")}</DialogTitle>
            <DialogDescription>
              {pending?.failed ? t("settings.exit.incompleteDescription", {
                defaultValue: "Some settings are incomplete or invalid and could not be saved. Discard those changes to continue, or stay to fix them.",
              }) : t("settings.exit.unsavedDescription")}
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant="ghost" disabled={saving} onClick={navigation.cancel}>{t("settings.actions.cancel")}</Button>
            <Button variant="outline" disabled={saving} onClick={navigation.discard}>{t("settings.runtimeConfig.discard")}</Button>
            {pending && !pending.failed && <Button disabled={saving} onClick={navigation.save}>
              {saving ? t("settings.actions.saving") : t("settings.runtimeConfig.save")}
            </Button>}
          </DialogFooter>
        </DialogContent>
      </Dialog>
      <ModelPresetDeleteDialog preset={modelState.modelPresetPendingDelete} deleting={modelState.saving}
        error={modelState.modelPresetPendingDelete ? modelState.modelPresetDeleteError : null}
        onOpenChange={open => {
          if (!open) { patchModel({ modelPresetPendingDelete: null }); presetDeletedCallback.current = null; }
        }}
        onConfirm={async () => {
          if (await modelActions.handleDeleteModelConfiguration()) {
            presetDeletedCallback.current?.();
            presetDeletedCallback.current = null;
          }
        }} />
      <ProviderOAuthLoginDialog flow={providerOAuthFlow}
        providerLabel={providerOAuthFlow
          ? settings?.providers.find(p => p.name === providerOAuthFlow.provider)?.label ?? providerOAuthFlow.provider : ""}
        authorizationResponse={modelState.providerOAuthResponse} completing={modelState.providerOAuthCompleting}
        error={modelState.providerOAuthDialogError} remoteBrowserAccess={remoteBrowserAccess}
        onAuthorizationResponseChange={providerOAuthResponse => patchModel({ providerOAuthResponse, providerOAuthDialogError: null })}
        onOpenAuthorization={() => {
          const opened = providerOAuthFlow && window.open(providerOAuthFlow.authorization_url, "_blank", "noopener,noreferrer");
          if (opened) opened.opener = null;
        }}
        onComplete={() => void modelActions.completeProviderOAuthResponse()} onClose={controller.closeProviderOAuthFlow} />
      <NanobotFeatureInstallDialog feature={nanobotFeatureConfirm?.feature ?? null}
        installOnly={nanobotFeatureConfirm?.installOnly ?? false}
        installing={systemState.nanobotFeatureAction === `${nanobotFeatureConfirm?.installOnly ? "install" : "enable"}:${nanobotFeatureConfirm?.feature.name ?? ""}`}
        onOpenChange={open => { if (!open) update({ nanobotFeatureConfirm: null }); }}
        onConfirm={f => systemActions.handleNanobotFeatureAction("enable", f.name, {
          confirmed: true, installOnly: nanobotFeatureConfirm?.installOnly,
        })} />
      <AutomationEditDialog job={automationPendingEdit}
        saving={systemState.automationAction === `update:${automationPendingEdit?.id ?? ""}`}
        error={automationPendingEdit ? systemState.automationDialogError : null}
        onOpenChange={open => { if (!open) update({ automationPendingEdit: null }); }}
        onCancel={setAutomationDetailReturn} onSave={systemActions.handleAutomationEdit} />
      <div ref={scrollportRef} data-settings-scrollport="" className="min-w-0 flex-1 overflow-y-auto bg-settings-canvas">
        <Scrollbar />
        <div className={showSidebar ? "mx-auto flex w-full max-w-[960px] flex-col lg:flex-row lg:items-start lg:gap-8 lg:px-6" : "w-full"}>
          {showSidebar && <GatewaySettingsSidebar {...sidebar} requestExit={requestExit} activeSection={activeSection}
            onSelectSection={select} onBackToChat={backToChat}
            onLogout={onLogout ? () => requestExit(() => { deletion.flush(); onLogout(); }) : undefined}
            hostChromeInset={hostChromeInset} onRestart={settings ? restartViaSettingsSurface : undefined}
            isRestarting={isRestarting} restartPending={settings?.requires_restart} isNativeHost={nativeHost}
            hideHostSwitcher={hideHostSwitcher} hideBackButton={hideBackButton} />}
          <div key={sectionKey} data-testid="settings-section-transition"
            data-animate-section={sectionKey !== initialSection.current ? "true" : undefined}
            ref={setDialogLayoutAnchor} data-settings-section={activeSection}
            data-main-navigation-expanded={mainNavigationExpanded}
            className={cn(
              "zen-settings-section-enter settings-grid w-full min-w-0 py-6",
              showSidebar ? "mx-auto flex-1 sm:py-8 lg:mx-0 lg:py-10" : "settings-feature-page mx-auto sm:py-8 lg:py-12",
              breadcrumbPage && "settings-breadcrumb-page",
              hostChromeInset && "pt-[4.25rem] sm:pt-[4.25rem] lg:pt-[4.75rem]",
            )}>
            {!showSidebar && <div className={activeSection === "automations" ? "lg:hidden" : "settings-feature-header mb-7"}>
                {!hideBackButton && <button type="button" onClick={backToChat}
                  className="touch-target mb-4 inline-flex items-center gap-1.5 rounded-full ps-2.5 pe-3.5 py-1.5 text-[12px] font-medium text-muted-foreground transition-colors settings-hover hover:text-foreground lg:hidden">
                  <ChevronLeft className="h-3.5 w-3.5" aria-hidden />{t("settings.backToChat")}
                </button>}
                {activeSection !== "automations" && (
                  <h1 className="text-[24px] font-normal leading-tight tracking-normal text-foreground sm:text-[28px]">
                    {t(`settings.nav.${sectionKey}`, { defaultValue: standaloneSectionTitle(activeSection) })}
                  </h1>
                )}
              </div>}
            {controller.loading && !sectionReady ? <SettingsSectionSkeleton section={activeSection} showRestart={!showSidebar} sandboxSupported={sandboxSupported} /> : controller.loadError && !sectionReady ? <SettingsGroup><SettingsRow title={t("settings.status.loadError")}>
                <div className="flex flex-wrap items-center gap-3">
                  <span role="alert" className="max-w-[520px] text-sm text-muted-foreground">{controller.loadError}</span>
                  <Button type="button" variant="outline" size="sm" onClick={retryLoadSettings} className="rounded-full">
                    {t("common.retry")}
                  </Button>
                </div>
              </SettingsRow></SettingsGroup> : sectionReady ? <div className={cn(appsSection ? "apps-catalog-layout" : "settings-stack", activeSection === "about" && "flex flex-1 flex-col")}>
                {appsSection && !showSidebar && (
                  <SegmentedControl<AppsSectionKey> value={activeSection} onChange={select}
                    ariaLabel={t("settings.nav.apps")} className="catalog-tabs min-h-9 shrink-0 rounded-control"
                    itemClassName="min-h-7 rounded-compact px-3 py-0" indicatorClassName="rounded-compact"
                    options={[
                      { value: "apps", label: t("settings.apps.featured") },
                      { value: "skills", label: t("settings.nav.skills") },
                      { value: "channels", label: t("settings.nav.channels") },
                    ]} />
                )}
                {catalog.renderSearch()}
                <CatalogSectionTransitionContext.Provider value={transition.switched}>
                  {renderSection()}
                </CatalogSectionTransitionContext.Provider>
              </div> : null}
          </div>
        </div>
      </div>
    </div>
    {proxySetupOpen && <SharedProxySetupDialog busy={runtime.saving !== null} onClose={() => setProxySetupOpen(false)} onSave={runtime.saveProxy} />}
    </DialogLayoutContext.Provider>;
}
